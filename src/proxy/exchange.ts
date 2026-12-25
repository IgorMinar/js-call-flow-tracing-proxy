/** Forwards one request, and instruments the response if it needs to be. */
import { createHash } from 'node:crypto';
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';
import { pipeline, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { TRUSTED_TYPES_POLICY } from '../runtime/protocol.ts';
import { canDecode, contentCodings, decodeBody, readUpTo } from './body.ts';
import { encodingFromContentType } from './charset.ts';
import {
	chooseTreatment,
	describeRequest,
	hasOtherUses,
	isScript,
	mayBeInstrumented,
	mimeType,
	type RequestContext,
	type Treatment,
} from './classify.ts';
import { relaxPolicy, splitPolicies, type Relaxation } from './csp.ts';
import { DocumentRecord, type DocumentRegistry } from './documents.ts';
import {
	headerText,
	removeBodyHeaders,
	removeLinkIntegrity,
	requestHeaders,
	responseHeaders,
	varyByUse,
	type EntityTags,
	type Headers,
} from './headers.ts';
import { rewriteHtml } from './html.ts';
import { matchesIntegrity } from './integrity.ts';
import { escapeForInlineScript, type PageScripts } from './page-scripts.ts';
import { mapRequestToTarget, mapResponseToLocal } from './reverse.ts';
import type { ScriptInstrumenter } from './scripts.ts';
import type { Route } from './server.ts';
import type { Upstream } from './upstream.ts';

/** What all exchanges of a proxy share. */
export interface ExchangeContext {
	upstream: Upstream;
	entityTags: EntityTags;
	documents: DocumentRegistry;
	scripts: ScriptInstrumenter;
	pageScripts: PageScripts;
	/** The reserved path, without a trailing slash. */
	path: string;
	/** Makes nonces impossible to guess. */
	secret: string;
	/** Reverse mode. */
	target: URL | undefined;
	isExcluded: (url: string) => boolean;
	varyLatency: boolean;
	warn: (message: string) => void;
	/** Warns about a request that failed, but only once for each URL. The reason comes after the URL. */
	warnAboutFailure: (url: string, reason: string) => void;
	/** A document with the runtime is about to be sent. */
	expectPage: () => void;
	/** Waits until the pages have said what they know about scripts that they are about to load. */
	syncPages: () => Promise<void>;
	onDocument: () => void;
	/** The browser gets an error page instead of this document. */
	onLoadFailure: (url: string, message: string) => void;
}

/** Scripts have to be complete before they can be instrumented. A larger file goes to the browser as it is. */
const MAX_SCRIPT_SIZE = 32 * 1024 * 1024;

/** In milliseconds. The difference between two servers is rarely larger. */
const MAX_ADDED_LATENCY = 300;

export class Exchange {
	readonly #context: ExchangeContext;
	readonly #request: IncomingMessage;
	readonly #response: ServerResponse;
	readonly #route: Route;
	readonly #url: string;
	readonly #referrer: string | undefined;
	readonly #requestContext: RequestContext;
	readonly #isHttp2: boolean;
	/** Aborts when the browser isn't interested in the response anymore. */
	readonly #browserLeft: AbortController = new AbortController();
	/** Created for every request that loads a document, because early hints come before the document. */
	readonly #document: DocumentRecord;

	constructor(context: ExchangeContext, request: IncomingMessage, response: ServerResponse, route: Route) {
		this.#context = context;
		this.#request = request;
		this.#response = response;
		this.#route = route;
		this.#url = route.url.href;
		this.#referrer = request.headers.referer;
		this.#isHttp2 = request.httpVersionMajor === 2;
		this.#requestContext = describeRequest(request.headers, {
			// The requests of a service worker name its script. A page that it asks for is going to be a document.
			fromServiceWorker: context.documents.isServiceWorker(this.#referrer),
			mayBeForwarded: context.documents.hasServiceWorker(URL.parse(this.#referrer ?? '')?.origin ?? route.url.origin),
		});
		this.#document = new DocumentRecord(createNonce(context.secret, this.#url));
	}

	async run(): Promise<void> {
		if (this.#requestContext.isNavigation) this.#context.onDocument();
		try {
			await this.#forward();
		} catch (error) {
			this.#fail(error as Error);
		}
	}

	async #forward(): Promise<void> {
		const { entityTags, target } = this.#context;
		const { destination, mode, isDocument } = this.#requestContext;
		const use = [destination, mode].join('-');
		const headers = requestHeaders(this.#request.headers, this.#route.origin.host);
		if (target) mapRequestToTarget(headers, this.#route.url, target);
		const onlyMarked = mayBeInstrumented(this.#requestContext);
		const hasChangedBody = entityTags.restore(headers, { use, onlyMarked });
		if (onlyMarked) {
			delete headers.range;
			delete headers['if-range'];
		}

		const pagesAreSynced = this.#isAddedScript() ? this.#context.syncPages() : undefined;
		const upstreamResponse = await this.#send(headers);
		await pagesAreSynced;
		if (this.#context.varyLatency && this.#requestContext.isData) {
			await sleep(Math.random() * MAX_ADDED_LATENCY, undefined, { signal: this.#browserLeft.signal });
		}
		const responseHeadersToSend = responseHeaders(upstreamResponse);
		if (target) {
			const userAgent = this.#request.headers['user-agent'];
			mapResponseToLocal(responseHeadersToSend, {
				local: this.#route.url,
				target,
				userAgent,
				warn: this.#context.warn,
			});
		}

		const status = upstreamResponse.statusCode ?? 502;
		if (status >= 400 && this.#isPageOrScript()) {
			this.#context.warnAboutFailure(this.#url, `has the status ${status} ${STATUS_CODES[status] ?? ''}`.trim());
		}
		const treatment = this.#chooseTreatment(status, responseHeadersToSend);
		const contentType = headerText(responseHeadersToSend, 'content-type');
		if (hasOtherUses(this.#requestContext, { status, contentType })) varyByUse(responseHeadersToSend);
		const isUnchanged = status === 304 && hasChangedBody;
		if (isUnchanged) {
			entityTags.mark(responseHeadersToSend, use);
			// The browser replaces the headers of its cached document with these.
			if (isDocument) this.#relaxPolicies(responseHeadersToSend);
		}
		if (treatment === 'none') {
			this.#rememberRedirect(status, responseHeadersToSend);
			return this.#sendBody(upstreamResponse, responseHeadersToSend, upstreamResponse);
		}

		const codings = contentCodings(headerText(responseHeadersToSend, 'content-encoding'));
		if (!canDecode(codings)) {
			this.#context.warn(`${this.#url} runs without instrumentation: unknown Content-Encoding ${codings.join(', ')}`);
			return this.#sendBody(upstreamResponse, responseHeadersToSend, upstreamResponse);
		}
		const body = decodeBody(upstreamResponse, codings);
		const sourceMapUrl =
			headerText(responseHeadersToSend, 'sourcemap') ?? headerText(responseHeadersToSend, 'x-sourcemap');
		this.#describeChangedBody(responseHeadersToSend, use);
		if (treatment === 'document' || treatment === 'fragment') {
			this.#sendHtml(upstreamResponse, responseHeadersToSend, body, treatment);
		} else {
			await this.#sendScript(upstreamResponse, responseHeadersToSend, body, treatment, sourceMapUrl);
		}
	}

	/** Applications rarely handle errors of these. For data, they can, so nothing has to be wrong. */
	#isPageOrScript(): boolean {
		const { destination, isNavigation, isData } = this.#requestContext;
		if (isNavigation || isScript(destination)) return true;
		// The browser doesn't say what it's for, but the HTML can.
		const isUnspecified = destination === undefined || (destination === 'empty' && !isData);
		return isUnspecified && this.#context.documents.hintsFor(this.#url, this.#referrer).length > 0;
	}

	/** Whether it can be from an element that a script of the page created. The HTML has no hints about those. */
	#isAddedScript(): boolean {
		const { documents } = this.#context;
		if (this.#requestContext.destination !== 'script' || documents.isScript(this.#referrer)) return false;
		return documents.hintsFor(this.#url, this.#referrer).length === 0;
	}

	#send(headers: Headers): Promise<IncomingMessage> {
		this.#response.once('close', () => {
			// `writableFinished` would be true for HTTP/2, also when the browser cancels the request.
			if (!this.#response.writableEnded) this.#browserLeft.abort();
		});
		const request = {
			method: this.#request.method ?? 'GET',
			origin: this.#route.origin,
			path: this.#route.path,
			headers,
			signal: this.#browserLeft.signal,
			onEarlyHints: (link: string) => this.#sendEarlyHints(link),
		};
		return this.#context.upstream.send(request, hasBody(this.#request) ? this.#request : undefined);
	}

	#chooseTreatment(status: number, headers: Headers): Treatment {
		const contentType = headerText(headers, 'content-type');
		const treatment = chooseTreatment(this.#requestContext, {
			status,
			contentType,
			noSniff: /^\s*nosniff/i.test(headerText(headers, 'x-content-type-options') ?? ''),
			isDownload: /^\s*attachment/i.test(headerText(headers, 'content-disposition') ?? ''),
		});
		if (this.#requestContext.isDocument && mimeType(contentType) === 'application/xhtml+xml') {
			this.#context.warn(`${this.#url} is XHTML, which isn't supported. Its scripts run without the runtime.`);
		}
		if (this.#requestContext.destination?.endsWith('worklet')) {
			this.#context.warn(`${this.#url} isn't recorded, because a worklet can't send its calls to the recorder.`);
		}
		const isExcludedScript =
			treatment !== 'document' && treatment !== 'fragment' && this.#context.isExcluded(this.#url);
		return isExcludedScript ? 'none' : treatment;
	}

	/** Changes the headers that would be wrong for any changed body. */
	#describeChangedBody(headers: Headers, use: string): void {
		removeBodyHeaders(headers);
		this.#context.entityTags.mark(headers, use);
		// In reverse mode, the browser can be the user's own, which keeps its cache. It must ask again after this run.
		const isCacheable = !/no-store/i.test(headerText(headers, 'cache-control') ?? '');
		if (this.#context.target && isCacheable) headers['cache-control'] = 'no-cache';
	}

	#sendHtml(
		upstreamResponse: IncomingMessage,
		headers: Headers,
		body: AsyncGenerator<Buffer>,
		type: 'document' | 'fragment',
	): void {
		const { documents, pageScripts, scripts, isExcluded, warn } = this.#context;
		// The scripts of a fragment run in the page that asked for it.
		const document = (type === 'fragment' && documents.getDocument(this.#referrer)) || this.#document;
		if (type === 'document') {
			document.policies.push(...splitPolicies(headers['content-security-policy']));
			documents.addDocument(this.#url, document);
			this.#context.expectPage();
		}
		const reportOnlyPolicies = splitPolicies(headers['content-security-policy-report-only']);
		if (type === 'document') {
			this.#relaxPolicies(headers);
			this.#removeIntegrity(headers);
		}

		const rewritten = rewriteHtml(body, {
			url: this.#url,
			type,
			encoding: encodingFromContentType(headerText(headers, 'content-type')),
			document,
			detachedScripts: documents.detachedScripts,
			reportOnlyPolicies,
			relaxation: this.#relaxation(`'nonce-${document.nonce}'`),
			runtime: escapeForInlineScript(pageScripts.document),
			guard: pageScripts.guard,
			instrument: async (script) => (isExcluded(this.#url) ? undefined : scripts.instrumentInline(script)),
			isExcluded,
			warn,
		});
		this.#sendBody(upstreamResponse, headers, rewritten);
	}

	async #sendScript(
		upstreamResponse: IncomingMessage,
		headers: Headers,
		body: AsyncGenerator<Buffer>,
		treatment: 'script' | 'worker' | 'service-worker',
		sourceMapUrl: string | undefined,
	): Promise<void> {
		const { documents, scripts, warn } = this.#context;
		if (treatment !== 'script') this.#relaxPolicies(headers, 'worker');
		if (this.#request.method === 'HEAD') return this.#sendBody(upstreamResponse, headers, upstreamResponse);
		const read = await readUpTo(MAX_SCRIPT_SIZE, body);
		if (!read.complete) {
			warn(`${this.#url} runs without instrumentation: it's larger than ${MAX_SCRIPT_SIZE / 1024 / 1024} MB.`);
			return this.#sendBody(upstreamResponse, headers, read.rest);
		}
		const { bytes } = read;
		const hints = documents.hintsFor(this.#url, this.#referrer);
		this.#checkIntegrity(
			bytes,
			hints.map(({ integrity }) => integrity).filter((integrity) => integrity !== undefined),
		);

		documents.markSent(this.#url);

		const { destination, mode } = this.#requestContext;
		// Without a destination, it can also be a worker that calls `fetch()`.
		const isImported = mode === 'cors' && destination !== 'empty' && documents.isScript(this.#referrer);
		const kinds = new Set(hints.map(({ kind }) => kind).filter((kind) => kind !== undefined));
		const [hintedKind] = kinds.size === 1 ? kinds : [];
		documents.addScript(this.#url, { isServiceWorker: treatment === 'service-worker' });
		const instrumented = await scripts.instrumentFile({
			url: this.#url,
			bytes,
			contentType: headerText(headers, 'content-type'),
			treatment,
			kind: isImported ? 'module' : hintedKind,
			mode,
			fallbackEncoding:
				hints.find(({ charset }) => charset)?.charset ?? documents.getDocument(this.#referrer)?.encoding,
			sourceMapUrl,
		});
		const result = instrumented ?? bytes;
		headers['content-length'] = String(result.length);
		this.#sendBody(upstreamResponse, headers, Readable.from([result]));
	}

	/** The page doesn't have the hashes anymore, so the proxy has to block what the browser would have blocked. */
	#checkIntegrity(bytes: Buffer, integrities: string[]): void {
		if (integrities.length === 0) return;
		// Without CORS, browsers can't check scripts of other origins, and block them.
		const isOpaque =
			this.#requestContext.mode === 'no-cors' &&
			/^(cross-site|same-site)$/.test(String(this.#request.headers['sec-fetch-site']));
		if (isOpaque || !integrities.some((integrity) => matchesIntegrity(bytes, integrity))) {
			throw new Error(`the script doesn't match its integrity attribute`);
		}
	}

	#relaxation(scriptSource: string): Relaxation {
		const { origin, protocol, host, hostname } = this.#route.url;
		const { path } = this.#context;
		const webSocketProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
		return {
			scriptSource,
			// Policies have no syntax for IPv6 addresses.
			connectSources: hostname.startsWith('[')
				? ["'self'", 'blob:']
				: [`${origin}${path}/`, `${webSocketProtocol}//${host}${path}/`, 'blob:'],
			trustedTypesPolicy: TRUSTED_TYPES_POLICY,
		};
	}

	#relaxPolicies(headers: Headers, type: 'document' | 'worker' = 'document'): void {
		// Scripts in a worker have no nonces, so allow the address that it imports the runtime from.
		const { origin } = this.#route.url;
		const scriptSource = type === 'worker' ? `${origin}${this.#context.path}/` : `'nonce-${this.#document.nonce}'`;
		const relaxation = this.#relaxation(scriptSource);
		for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
			const policies = splitPolicies(headers[name]);
			if (policies.length === 0) continue;
			headers[name] = policies.map((policy) => relaxPolicy(policy, relaxation)).join(', ');
		}
	}

	#removeIntegrity(headers: Headers): void {
		for (const name of ['integrity-policy', 'integrity-policy-report-only']) {
			if (headers[name] === undefined) continue;
			delete headers[name];
			if (name === 'integrity-policy') {
				this.#context.warn(`${this.#url} has an Integrity-Policy. Scripts that it would block now run.`);
			}
		}
		const link = headerText(headers, 'link');
		if (link !== undefined) headers.link = this.#removeLinkIntegrity(link);
	}

	#removeLinkIntegrity(link: string): string {
		return removeLinkIntegrity(link, ({ target, parameters }) => {
			const url = URL.parse(target, this.#url)?.href;
			const integrity = parameters.get('integrity');
			if (url && integrity) this.#document.scripts.addPreload(url, { integrity });
		});
	}

	#sendEarlyHints(link: string): void {
		if (!this.#requestContext.isDocument || this.#response.headersSent) return;
		try {
			this.#response.writeEarlyHints({ link: this.#removeLinkIntegrity(link).split(/,\s*(?=<)/) });
		} catch {
			// Node.js only accepts some links. Early hints are optional, and the same links come again with the response.
		}
	}

	#rememberRedirect(status: number, headers: Headers): void {
		const location = headerText(headers, 'location');
		if (status < 300 || status >= 400 || location === undefined) return;
		const destination = URL.parse(location, this.#url);
		if (destination) this.#context.documents.followRedirect(this.#url, destination.href, this.#referrer);
	}

	/** Sends the headers right away, and then the body as it comes. */
	#sendBody(upstreamResponse: IncomingMessage, headers: Headers, body: AsyncIterable<Buffer> | Readable): void {
		const response = this.#response;
		// HTTP/2 has no status text, and no codes above 599.
		const status = upstreamResponse.statusCode ?? 502;
		if (this.#isHttp2) response.writeHead(Math.min(status, 599), headers);
		else response.writeHead(status, upstreamResponse.statusMessage, headers);
		if (this.#request.method === 'HEAD') {
			upstreamResponse.resume();
			response.end();
			return;
		}
		response.flushHeaders();
		const stream = body instanceof Readable ? body : Readable.from(body);
		// When the server or the instrumentation fails halfway, this also ends the response with an error. When the browser
		// leaves, it ends the upstream response.
		pipeline(stream, response, (error) => {
			if (!error) return;
			upstreamResponse.destroy();
			// The response can already be closed before it emits the event.
			const hasBrowserLeft = this.#browserLeft.signal.aborted || error.code === 'ERR_STREAM_PREMATURE_CLOSE';
			if (!hasBrowserLeft) this.#context.warn(`${this.#url} is incomplete: ${error.message}`);
		});
	}

	/** Makes the request fail for the application in the same way as without the proxy. */
	#fail(error: Error): void {
		const response = this.#response;
		if (this.#browserLeft.signal.aborted) return;
		const message = describeFailure(error, this.#route.origin);
		this.#context.warnAboutFailure(this.#url, `failed: ${message}`);
		// Service workers have the destination "empty". They handle failures themselves, for example for offline pages.
		const { isNavigation, destination } = this.#requestContext;
		if (isNavigation && destination !== 'empty' && !response.headersSent) {
			response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
			response.end(`The tracing proxy can't load ${this.#url}.\n\n${message}\n`);
			this.#context.onLoadFailure(this.#url, message);
		} else {
			// Applications handle a failed fetch() differently from an error response, so don't send one.
			response.destroy(error);
		}
	}
}

/** The nonce depends on the URL only, because a document in the browser's cache has to match newer headers. */
function createNonce(secret: string, url: string): string {
	return createHash('sha256').update(secret).update(url).digest('base64').slice(0, 22);
}

function hasBody(request: IncomingMessage): boolean {
	const { stream } = request as unknown as Partial<Http2ServerRequest>;
	if (stream) return !(stream as { endAfterHeaders?: boolean }).endAfterHeaders;
	return request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length'] ?? 0) > 0;
}

function describeFailure({ code = '', message }: NodeJS.ErrnoException, { host }: URL): string {
	if (code === 'ECONNREFUSED') return `Nothing answers at ${host} (${code}). Is the server running?`;
	if (/wrong version number|packet length too long/.test(message)) {
		return `${host} doesn't answer with HTTPS (${code}). Does its address start with http://?`;
	}
	if (/CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET_ISSUER)/.test(code)) {
		// After a semicolon, some versions of Node.js explain an option of `node`, which nobody starts here.
		const [reason] = message.split(';', 1);
		return [`The certificate of ${host} isn't valid: ${reason}.`, certificateAdvice(code)].filter(Boolean).join(' ');
	}
	return message || code;
}

/** Nothing can be done here about a certificate that has expired, or that is for another host. */
function certificateAdvice(code: string): string | undefined {
	if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
		return 'If you trust it, set the environment variable NODE_EXTRA_CA_CERTS to the path of its file.';
	}
	if (/^(SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)?)$/.test(code)) {
		return "If you trust its issuer, set the environment variable NODE_EXTRA_CA_CERTS to the path of the issuer's certificate.";
	}
	return undefined;
}
