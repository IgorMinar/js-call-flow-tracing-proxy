/** The proxy's connections to the servers. */
import dns from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import type { Headers } from './headers.ts';

/** Settings that only tests change. */
export interface UpstreamSettings {
	/** Resolves host names. */
	lookup?: LookupFunction;
	/** `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` name a proxy to go through, for example in a company network. */
	env?: Record<string, string | undefined>;
}

export interface UpstreamRequest {
	method: string;
	/** Scheme, host and port. */
	origin: URL;
	/** Path and query, exactly as the browser sent them. */
	path: string;
	headers: Headers;
	/** Stops the request when the browser isn't interested anymore. */
	signal: AbortSignal;
	/** Called with the `Link` header of a 103 response, which comes before the actual response. */
	onEarlyHints?: (link: string) => void;
}

const MAX_HEADER_SIZE = 256 * 1024;

export class Upstream {
	readonly #insecureHosts: Set<string>;
	readonly #lookup: LookupFunction;
	readonly #agents = new Map<string, http.Agent>();
	readonly #env: Record<string, string | undefined>;

	constructor(insecureHosts: string[], { lookup = lookupHost, env = process.env }: UpstreamSettings = {}) {
		this.#insecureHosts = new Set(insecureHosts);
		this.#lookup = lookup;
		this.#env = env;
	}

	/** Sends a request, and returns the response as soon as its headers are there. */
	async send(request: UpstreamRequest, body: Readable | undefined): Promise<IncomingMessage> {
		// Servers close idle connections at any time. A request that is on its way at that moment fails, and has to be sent
		// again. That isn't possible with a body, or if it would do something twice. Those get a new connection instead.
		const isRepeatable = body === undefined && /^(GET|HEAD|OPTIONS)$/.test(request.method);
		const clientRequest = this.#createRequest(request, { keepAlive: isRepeatable });
		clientRequest.on('information', ({ statusCode, headers }) => {
			if (statusCode === 103 && headers.link) request.onEarlyHints?.(headers.link.toString());
		});
		if (body) body.pipe(clientRequest);
		else clientRequest.end();
		try {
			return await responseOf(clientRequest);
		} catch (error) {
			const isStale = clientRequest.reusedSocket && !request.signal.aborted;
			if (!isStale) throw error;
			const secondRequest = this.#createRequest(request, { keepAlive: false });
			secondRequest.end();
			return responseOf(secondRequest);
		}
	}

	/** Asks the server to switch to another protocol, which is WebSocket in practice. */
	async upgrade(
		request: UpstreamRequest,
	): Promise<{ response: IncomingMessage; connection?: { socket: Duplex; head: Buffer } }> {
		const clientRequest = this.#createRequest(request, { keepAlive: false });
		clientRequest.end();
		return new Promise((resolve, reject) => {
			clientRequest.once('upgrade', (response, socket, head) => resolve({ response, connection: { socket, head } }));
			clientRequest.once('response', (response) => resolve({ response }));
			clientRequest.once('error', reject);
		});
	}

	close(): void {
		for (const agent of this.#agents.values()) agent.destroy();
	}

	#createRequest(
		{ method, origin, path, headers, signal }: UpstreamRequest,
		{ keepAlive }: { keepAlive: boolean },
	): http.ClientRequest {
		const host = hostWithoutBrackets(origin);
		const isSecure = origin.protocol === 'https:';
		const options: https.RequestOptions = {
			method,
			host,
			port: origin.port || (isSecure ? 443 : 80),
			path,
			headers,
			signal,
			agent: this.#agentFor(isSecure, host, keepAlive),
			lookup: this.#lookup,
			maxHeaderSize: MAX_HEADER_SIZE,
		};
		if (!isSecure) return http.request(options);
		return https.request({
			...options,
			// IP addresses aren't allowed in SNI.
			servername: isIP(host) ? '' : host,
			rejectUnauthorized: !isLoopback(host) && !this.#insecureHosts.has(host),
		});
	}

	#agentFor(isSecure: boolean, host: string, keepAlive: boolean): http.Agent {
		// Browsers never use a proxy for these, either.
		const isDirect = isLoopback(host);
		const key = [isSecure, isDirect, keepAlive].join();
		let agent = this.#agents.get(key);
		if (!agent) {
			// The types for Node.js 22 don't know `proxyEnv`, which is there since 22.21.
			const options = { keepAlive, ...(isDirect ? {} : { proxyEnv: this.#env }) } as https.AgentOptions;
			agent = isSecure ? new https.Agent(options) : new http.Agent(options);
			this.#agents.set(key, agent);
		}
		return agent;
	}
}

function responseOf(request: http.ClientRequest): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		request.once('response', resolve);
		// Stays after the response is there: errors then reach whoever reads the body, and must not crash the process.
		request.on('error', reject);
	});
}

/** `URL.hostname` has brackets around IPv6 addresses. */
export function hostWithoutBrackets(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, '');
}

export function isLoopback(host: string): boolean {
	return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Browsers send `*.localhost` to the loopback address themselves. The system's resolver often doesn't know it. */
export const lookupHost: LookupFunction = (hostname, options, callback) => {
	dns.lookup(hostname.endsWith('.localhost') ? 'localhost' : hostname, options, callback);
};
