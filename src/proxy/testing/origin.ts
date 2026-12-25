/** A website for tests. */
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Server, Socket } from 'node:net';
import tls from 'node:tls';
import { WebSocketServer } from 'ws';
import { createCertificateAuthority } from '../certificates.ts';

export interface Resource {
	status?: number;
	/** Defaults to JavaScript or HTML, depending on the path. */
	type?: string;
	headers?: OutgoingHttpHeaders;
	body: string | Buffer;
}

export type Handler = (request: IncomingMessage, response: ServerResponse) => unknown;

/** By path, without the query. */
export type Website = Record<string, Resource | Handler>;

export interface Origin {
	/** Serves the website with HTTPS, for the hosts `app.test` and `cdn.test`. */
	securePort: number;
	/** Serves the website without TLS. */
	port: number;
	/** For Chromium's `--ignore-certificate-errors-spki-list`. */
	caSpkiHash: string;
	requests: IncomingMessage[];
	/** The last request for a path. */
	requestFor(path: string): IncomingMessage | undefined;
	close(): Promise<void>;
}

export async function startOrigin(website: Website): Promise<Origin> {
	const authority = createCertificateAuthority();
	const requests: IncomingMessage[] = [];
	const sockets = new Set<Socket>();
	const webSockets = new WebSocketServer({ noServer: true });
	webSockets.on('connection', (webSocket) => {
		webSocket.on('message', (data: Buffer, isBinary) => webSocket.send(isBinary ? data : `echo:${data.toString()}`));
	});

	const onRequest: Handler = (request, response) => {
		requests.push(request);
		const { url = '/' } = request;
		// Clients that use it as a proxy send the whole URL.
		const { pathname } = new URL(url.startsWith('/') ? `http://host${url}` : url);
		const resource = website[pathname];
		if (typeof resource === 'function') return resource(request, response);
		if (!resource) return response.writeHead(404).end();
		const { status = 200, type, headers, body } = resource;
		const defaultType = pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html';
		response.writeHead(status, {
			'content-type': type ?? defaultType,
			'access-control-allow-origin': '*',
			// Would make browsers try to go around a proxy.
			'alt-svc': 'h3=":443"; ma=86400',
			...headers,
		});
		response.end(body);
	};

	const plainServer = http.createServer(onRequest);
	const secureServer = http2.createSecureServer(
		{
			allowHTTP1: true,
			...authority.certificateFor('app.test'),
			SNICallback: (host, callback) => callback(null, tls.createSecureContext(authority.certificateFor(host))),
		},
		onRequest as (request: unknown, response: unknown) => void,
	);
	const listen = async (server: Server): Promise<number> => {
		server.on('connection', (socket) => {
			sockets.add(socket);
			socket.on('error', () => {});
			socket.on('close', () => sockets.delete(socket));
		});
		server.on('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
			requests.push(request);
			if (request.url === '/ws')
				webSockets.handleUpgrade(request, socket, head, (ws) => webSockets.emit('connection', ws));
			else socket.end('HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nno\r\n0\r\n\r\n');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		return (server.address() as AddressInfo).port;
	};

	return {
		port: await listen(plainServer),
		securePort: await listen(secureServer),
		caSpkiHash: authority.spkiHash,
		requests,
		requestFor: (path) => requests.findLast(({ url }) => url === path),
		async close() {
			const closed = [plainServer, secureServer].map((server) => new Promise((resolve) => server.close(resolve)));
			for (const socket of sockets) socket.destroy();
			await Promise.all(closed);
		},
	};
}
