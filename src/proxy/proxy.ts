import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createCertificateAuthority } from './certificates.ts';
import { DocumentRegistry } from './documents.ts';
import { Exchange, type ExchangeContext } from './exchange.ts';
import { EntityTags, requestHeaders, responseHeaders } from './headers.ts';
import { createPageScripts } from './page-scripts.ts';
import { mapRequestToTarget } from './reverse.ts';
import { ScriptInstrumenter } from './scripts.ts';
import { startBrowserServer, type Route } from './server.ts';
import { TraceEndpoint } from './trace-endpoint.ts';
import type { NetworkActivity, ProxyHandle, ProxyOptions, TraceSink } from './types.ts';
import { Upstream, type UpstreamSettings } from './upstream.ts';

/**
 * Starts a proxy that instruments the JavaScript of the pages that a browser loads through it.
 *
 * ```js
 * const proxy = await startProxy({ instrumenter, sink, runtime: { code } });
 * const browser = await chromium.launch({
 * 	proxy: { server: proxy.url },
 * 	args: [`--ignore-certificate-errors-spki-list=${proxy.caSpkiHash}`],
 * });
 * ```
 *
 * In reverse mode, any browser can open the application at `http://localhost:<port>`, without a proxy setting:
 *
 * ```js
 * const proxy = await startProxy({ target: 'http://localhost:3000', instrumenter, sink, runtime: { code } });
 * ```
 *
 * It only listens on the loopback interface. Its certificate authority is new in each run, and never written to a file.
 */
export async function startProxy(options: ProxyOptions, upstreamSettings?: UpstreamSettings): Promise<ProxyHandle> {
	const { sink, runtime, credentials } = options;
	const target = options.target === undefined ? undefined : parseTarget(options.target);
	const runId = randomBytes(8).toString('hex');
	const path = `/__ft_${runId}`;
	const warn = createWarn(sink);
	const authority = createCertificateAuthority();
	const upstream = new Upstream(options.insecureUpstreams ?? [], upstreamSettings);
	const { code: runtimeCode, ...runtimeConfig } = runtime;
	const pageScripts = createPageScripts({
		runtimeCode,
		config: { virtualClock: true, values: false, ...runtimeConfig, path },
	});
	const context: ExchangeContext = {
		upstream,
		entityTags: new EntityTags(runId),
		documents: new DocumentRegistry(),
		scripts: new ScriptInstrumenter({
			service: options.instrumenter,
			pageScripts,
			runtimePath: `${path}/runtime.js`,
			warn,
		}),
		pageScripts,
		path,
		secret: randomBytes(16).toString('hex'),
		target,
		isExcluded: options.exclude ?? (() => false),
		varyLatency: options.varyLatency ?? false,
		warn,
		warnAboutFailure(url, reason) {
			if (failedUrls.has(url)) return;
			failedUrls.add(url);
			warn(`${url} ${reason}`);
		},
		expectPage: () => traceEndpoint.expectWindow(),
		syncPages: () => traceEndpoint.sync(),
		onDocument: () => (sawDocument = true),
		onLoadFailure: (url, message) => void loadFailures.set(url, message),
	};
	let sawDocument = false;
	const loadFailures = new Map<string, string>();
	const failedUrls = new Set<string>();
	const network = new OpenResponses();
	const traceEndpoint = new TraceEndpoint({
		path,
		pageScripts,
		sink: { connect: (send) => sink.connect(send), warn },
		onIntegrity({ document, url, integrity }) {
			if (context.documents.addIntegrity(document, url, integrity)) return;
			warn(`${url} runs, although it wasn't compared with the integrity attribute that a script gave it.`);
		},
	});

	function onRequest(request: IncomingMessage, response: ServerResponse, route: Route): void {
		if (traceEndpoint.handles(route.url)) return traceEndpoint.onRequest(request, response, route.url);
		network.add(response);
		void new Exchange(context, request, response, route).run();
	}

	function onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, route: Route): void {
		if (traceEndpoint.handles(route.url)) return traceEndpoint.onUpgrade(request, socket, head, route.url);
		forwardUpgrade(request, socket, head, route).catch((error: Error) => {
			if (error.name !== 'AbortError') warn(`${route.url.href} failed: ${error.message}`);
			socket.destroy();
		});
	}

	async function forwardUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, route: Route): Promise<void> {
		const headers = requestHeaders(request.headers, route.origin.host);
		if (target) mapRequestToTarget(headers, route.url, target);
		headers.connection = 'Upgrade';
		headers.upgrade = request.headers.upgrade ?? 'websocket';
		const abortController = new AbortController();
		socket.once('close', () => abortController.abort());
		const { response, connection } = await upstream.upgrade({
			method: request.method ?? 'GET',
			origin: route.origin,
			path: route.path,
			headers,
			signal: abortController.signal,
		});

		// The messages aren't changed, so neither are the headers that say how they're compressed.
		const { statusCode, statusMessage, rawHeaders } = response;
		const headerLines = connection
			? rawHeaders.map((text, index) => (index % 2 === 0 ? `${text}: ` : `${text}\r\n`))
			: Object.entries({ ...responseHeaders(response), connection: 'close' }).flatMap(([name, values]) =>
					[values].flat().map((value) => `${name}: ${value}\r\n`),
				);
		socket.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\n${headerLines.join('')}\r\n`, 'latin1');
		// The server refused, for example with an error page.
		if (!connection) return void response.pipe(socket);

		connection.socket.on('error', () => socket.destroy());
		connection.socket.once('close', () => socket.destroy());
		if (connection.head.length > 0) socket.write(connection.head);
		if (head.length > 0) connection.socket.write(head);
		connection.socket.pipe(socket).pipe(connection.socket);
	}

	const server = await startBrowserServer({
		port: options.port ?? 0,
		authority,
		target,
		credentials,
		onRequest,
		onUpgrade,
		warn,
	});
	return {
		port: server.port,
		url: `http://127.0.0.1:${server.port}`,
		caSpkiHash: authority.spkiHash,
		caCertificate: authority.certificate,
		credentials,
		sawDocument: () => sawDocument,
		loadFailure: (url) => loadFailures.get(url),
		network,
		async close() {
			upstream.close();
			await server.close();
			traceEndpoint.close();
		},
	};
}

function parseTarget(target: string): URL {
	const url = URL.parse(target);
	if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`The target must be an http or https URL: ${target}`);
	if (url.pathname !== '/' || url.search) throw new Error(`The target must be an origin, without a path: ${target}`);
	return url;
}

class OpenResponses implements NetworkActivity {
	readonly #startTimes = new Map<ServerResponse, number>();
	#lastEnd = performance.now();

	get openSince(): Iterable<number> {
		return this.#startTimes.values();
	}

	get lastEnd(): number {
		return this.#lastEnd;
	}

	add(response: ServerResponse): void {
		this.#startTimes.set(response, performance.now());
		response.once('close', () => {
			this.#startTimes.delete(response);
			this.#lastEnd = performance.now();
		});
	}
}

/** The same problem often happens many times, for example once per script. */
function createWarn(sink: TraceSink): (message: string) => void {
	const seen = new Set<string>();
	return (message) => {
		if (seen.has(message)) return;
		seen.add(message);
		sink.warn(message);
	};
}
