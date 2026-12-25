/** Changes to headers on their way through the proxy. */
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from 'node:http';

export type Headers = Record<string, string | string[]>;

/** Headers that only concern one connection. */
const CONNECTION_HEADERS = new Set([
	'connection',
	'http2-settings',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'proxy-connection',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
]);

/** Headers that would make the browser go around the proxy, or ask for bodies that it can't decode. */
const NEVER_FORWARDED_TO_BROWSER = new Set(['alt-svc', 'use-as-dictionary']);

/** Headers that describe the original body. */
const BODY_HEADERS = [
	'accept-ranges',
	'content-digest',
	'content-encoding',
	'content-length',
	'content-md5',
	'digest',
	'repr-digest', // cspell:ignore repr
	'signature',
	'signature-input',
	'sourcemap',
	'unencoded-digest',
	'x-sourcemap',
];

/** Content codings that the proxy can decode. */
const SUPPORTED_ENCODINGS = /^\s*(gzip|x-gzip|deflate|br|zstd|identity|\*)\s*(;|$)/i;

/** Copies the browser's request headers, without the ones that only concern its connection to the proxy. */
export function requestHeaders(headers: IncomingHttpHeaders, host: string): Headers {
	const connectionSpecific = new Set(
		String(headers.connection ?? '')
			.toLowerCase()
			.split(/\s*,\s*/),
	);
	const result: Headers = { host };
	for (const [name, value] of Object.entries(headers)) {
		const isPseudoHeader = name.startsWith(':');
		if (value === undefined || isPseudoHeader || CONNECTION_HEADERS.has(name) || connectionSpecific.has(name)) continue;
		if (name === 'available-dictionary' || name === 'dictionary-id' || name === 'host') continue;
		// HTTP/2 can split cookies into several headers, HTTP/1.1 can't.
		result[name] = name === 'cookie' && Array.isArray(value) ? value.join('; ') : value;
	}
	if (typeof result['accept-encoding'] === 'string') {
		// Only remove codings. A response that isn't changed reaches the browser as it is, so the browser must support it.
		const supported = result['accept-encoding'].split(',').filter((coding) => SUPPORTED_ENCODINGS.test(coding));
		result['accept-encoding'] = supported.map((coding) => coding.trim()).join(', ') || 'identity';
	}
	return result;
}

/** Copies the response headers, without the ones that only concern the proxy's connection to the server. */
export function responseHeaders(response: IncomingMessage): Headers {
	const connectionSpecific = new Set((response.headers.connection ?? '').toLowerCase().split(/\s*,\s*/));
	const result: Headers = {};
	const { rawHeaders } = response;
	for (let index = 0; index < rawHeaders.length; index += 2) {
		const name = rawHeaders[index]?.toLowerCase() ?? '';
		const value = rawHeaders[index + 1] ?? '';
		if (CONNECTION_HEADERS.has(name) || connectionSpecific.has(name) || NEVER_FORWARDED_TO_BROWSER.has(name)) continue;
		const existing = result[name];
		result[name] = existing === undefined ? value : [existing, value].flat();
	}
	return result;
}

/** Removes what isn't true anymore after the body changed. */
export function removeBodyHeaders(headers: Headers): void {
	for (const name of BODY_HEADERS) delete headers[name];
}

export function headerText(headers: Headers | OutgoingHttpHeaders, name: string): string | undefined {
	const value = headers[name];
	return value === undefined ? undefined : [value].flat().join(', ');
}

/**
 * Tells the browser's cache that this response is only for one use of its URL. The proxy sends the original to `fetch()`,
 * and different code to workers than to pages.
 */
export function varyByUse(headers: Headers): void {
	const vary = headerText(headers, 'vary');
	headers.vary = `${vary ? `${vary}, ` : ''}Sec-Fetch-Dest, Sec-Fetch-Mode`;
}

/**
 * Entity tags of changed bodies. They get a suffix that is different in each run, so that a browser never keeps using a
 * script that another run instrumented. It also says what the browser uses the body for, because a browser can offer a
 * body that it got for something else.
 */
export class EntityTags {
	readonly #runId: string;

	constructor(runId: string) {
		this.#runId = runId;
	}

	/** Marks the tag of a response that the proxy changed. */
	mark(headers: Headers, use: string): void {
		if (typeof headers.etag === 'string') headers.etag = headers.etag.replace(/"$/, this.#end(use));
	}

	/**
	 * Turns the browser's validators back into the server's. Returns true when the browser has a changed body.
	 * `onlyMarked` drops the validators of bodies that weren't changed, to get a body that can be instrumented.
	 */
	restore(headers: Headers, { use, onlyMarked }: { use: string; onlyMarked: boolean }): boolean {
		const end = this.#end(use);
		const tags = headerText(headers, 'if-none-match')?.match(/(?:W\/)?"[^"]*"|\*/g) ?? [];
		const marked = tags.filter((tag) => tag.endsWith(end));
		if (marked.length > 0) {
			headers['if-none-match'] = marked.map((tag) => tag.replace(end, '"')).join(', ');
		} else if (onlyMarked) {
			delete headers['if-none-match'];
		}
		if (onlyMarked) delete headers['if-modified-since'];
		return marked.length > 0;
	}

	#end(use: string): string {
		return `-ft${this.#runId}-${use}"`;
	}
}

/** One entry of a `Link` header, for example `</app.js>; rel=preload; as=script; integrity="sha256-…"`. */
export interface LinkValue {
	target: string;
	parameters: Map<string, string>;
}

/**
 * Removes `integrity` from the preloaded scripts in a `Link` header, because the proxy checks it instead of the browser.
 * Calls `onIntegrity` with each one.
 */
export function removeLinkIntegrity(value: string, onIntegrity: (link: LinkValue) => void): string {
	// A quote without an end goes on until the end of the header. Otherwise, looking for the end of many takes too long.
	const links = value.match(/<[^<>]*>(?:"(?:[^"\\]|\\.)*(?:"|\\?$)|[^",])*/g);
	if (!links) return value;
	return links
		.map((text) => {
			const parameters = new Map<string, string>();
			for (const [, name = '', quoted, token] of text.matchAll(/;\s*([^\s=;]+)\s*(?:=\s*(?:"([^"]*)"|([^\s;]*)))?/g)) {
				parameters.set(name.toLowerCase(), quoted ?? token ?? '');
			}
			if (!parameters.has('integrity') || !preloadsScript(parameters.get('rel'), parameters.get('as'))) return text;
			onIntegrity({ target: text.slice(1, text.indexOf('>')), parameters });
			return text.replace(/;\s*integrity\s*=\s*(?:"[^"]*"|[^\s;]*)/i, '');
		})
		.map((text) => text.trim())
		.join(', ');
}

/** True for links that load a script early. Web Fragments puts `inert-` in front of the links of a fragment. */
export function preloadsScript(rel: string | undefined, as: string | undefined): boolean {
	const types = (rel ?? '').toLowerCase().split(/\s+/);
	return types.some((type) => {
		const linkType = type.replace(/^inert-/, '');
		return linkType === 'modulepreload' || (/^(preload|prefetch)$/.test(linkType) && as?.toLowerCase() === 'script');
	});
}
