/** A minimal browser for tests: sends requests through a proxy. */
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import http2 from 'node:http2';
import net, { type Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import tls from 'node:tls';
import type { ProxyHandle } from '../types.ts';

export interface ClientOptions {
	/** `h2` by default for HTTPS, like browsers. */
	protocol?: 'h2' | 'http/1.1';
	method?: string;
	headers?: OutgoingHttpHeaders;
	body?: string | Buffer | Readable;
	/** Closes the connection, at any time. */
	signal?: AbortSignal;
}

export interface ClientResponse {
	status: number;
	headers: IncomingHttpHeaders;
	body: Readable;
	bytes(): Promise<Buffer>;
	text(): Promise<string>;
	/** Stops only this request, like a page that calls `AbortController.abort()`. */
	abort(): void;
}

/** Headers that browsers send for each kind of request. */
export const DOCUMENT: OutgoingHttpHeaders = {
	'sec-fetch-dest': 'document',
	'sec-fetch-mode': 'navigate',
	'upgrade-insecure-requests': '1',
};
export const SCRIPT: OutgoingHttpHeaders = { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' };
export const MODULE: OutgoingHttpHeaders = { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' };
export const FETCH: OutgoingHttpHeaders = { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' };

/** Asks the proxy for a tunnel. */
export async function openTunnel(proxyPort: number, authority: string): Promise<Socket> {
	const socket = net.connect(proxyPort, '127.0.0.1');
	socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
	const [answer] = (await once(socket, 'data')) as [Buffer];
	if (!answer.toString().startsWith('HTTP/1.1 200')) throw new Error(`No tunnel: ${answer.toString()}`);
	return socket;
}

export async function openSecureTunnel(proxy: ProxyHandle, url: URL, protocol: string): Promise<tls.TLSSocket> {
	const host = url.hostname.replace(/^\[|\]$/g, '');
	const socket = tls.connect({
		socket: await openTunnel(proxy.port, `${url.hostname}:${url.port || 443}`),
		ca: proxy.caCertificate,
		ALPNProtocols: [protocol],
		...(net.isIP(host) ? { host } : { servername: host }),
	});
	await once(socket, 'secureConnect');
	return socket;
}

export async function send(proxy: ProxyHandle, target: string, options: ClientOptions = {}): Promise<ClientResponse> {
	const url = new URL(target);
	const { method = 'GET', headers = {}, body, signal } = options;
	const isSecure = url.protocol === 'https:';
	const protocol = options.protocol ?? (isSecure ? 'h2' : 'http/1.1');
	const path = url.pathname + url.search;

	if (protocol === 'h2') {
		const tunnel = await openSecureTunnel(proxy, url, 'h2');
		destroyOnAbort(tunnel, signal);
		const session = http2.connect(url.origin, { createConnection: () => tunnel });
		session.on('error', () => {});
		const stream = session.request(
			{ ...(headers as http2.OutgoingHttpHeaders), ':method': method, ':path': path },
			{ endStream: body === undefined },
		);
		stream.on('close', () => session.close());
		sendBody(stream, body);
		const [responseHeaders] = (await once(stream, 'response')) as [http2.IncomingHttpHeaders];
		return createResponse(Number(responseHeaders[':status']), responseHeaders, stream, () =>
			stream.close(http2.constants.NGHTTP2_CANCEL),
		);
	}

	const socket = isSecure ? await openSecureTunnel(proxy, url, protocol) : net.connect(proxy.port, '127.0.0.1');
	destroyOnAbort(socket, signal);
	const clientRequest = http.request({
		createConnection: () => socket,
		method,
		path: isSecure ? path : target,
		headers: { host: url.host, ...headers },
	});
	sendBody(clientRequest, body);
	const [response] = (await once(clientRequest, 'response')) as [http.IncomingMessage];
	return createResponse(response.statusCode ?? 0, response.headers, response, () => clientRequest.destroy());
}

function destroyOnAbort(socket: Socket, signal: AbortSignal | undefined): void {
	if (signal?.aborted) socket.destroy();
	else signal?.addEventListener('abort', () => socket.destroy());
}

function sendBody(request: NodeJS.WritableStream, body: ClientOptions['body']): void {
	if (body === undefined) request.end();
	else if (typeof body === 'string' || Buffer.isBuffer(body)) request.end(body);
	else body.pipe(request);
}

function createResponse(
	status: number,
	headers: IncomingHttpHeaders,
	body: Readable,
	abort: () => void,
): ClientResponse {
	body.on('error', () => {});
	return {
		status,
		headers,
		body,
		bytes: () => buffer(body),
		text: async () => (await buffer(body)).toString(),
		abort,
	};
}

/** Waits for an event, and fails when the connection ends first. */
function once(emitter: NodeJS.EventEmitter, event: string): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		emitter.once(event, (...args) => resolve(args));
		emitter.once('error', reject);
		emitter.once('close', () => reject(new Error(`The connection closed before "${event}"`)));
	});
}
