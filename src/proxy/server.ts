/** The browser's side of the proxy: tunnels, TLS, HTTP/2 and HTTP/1.1. */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import http2 from 'node:http2';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { TOOL_NAME } from '../tool.ts';
import type { CertificateAuthority } from './certificates.ts';
import { listenOnLocalhost } from './localhost.ts';
import type { ProxyCredentials } from './types.ts';
import { hostWithoutBrackets, isLoopback } from './upstream.ts';

/** Where a request goes. */
export interface Route {
	/** The URL that the browser asked for. */
	url: URL;
	/** The server that has it. It only differs from `url` in reverse mode. */
	origin: URL;
	/** Path and query, exactly as the browser sent them. */
	path: string;
}

export interface BrowserServerOptions {
	port: number;
	authority: CertificateAuthority;
	/** Reverse mode: where requests for the proxy's own address go. */
	target: URL | undefined;
	/** What browsers need to know to use the proxy. */
	credentials: ProxyCredentials | undefined;
	/** Handles HTTP/2 requests, too. Node.js gives them the same interface. */
	onRequest: (request: IncomingMessage, response: ServerResponse, route: Route) => void;
	onUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer, route: Route) => void;
	warn: (message: string) => void;
}

export interface BrowserServer {
	port: number;
	close(): Promise<void>;
}

const MAX_HEADER_SIZE = 256 * 1024;
const TLS_HANDSHAKE = 0x16;

/** The request can't be forwarded. */
class RouteError extends Error {
	readonly status: number;

	constructor(message: string, status: number = 400) {
		super(message);
		this.status = status;
	}

	get headers(): Record<string, string> {
		// The browser asks again with the password on a new connection.
		return { connection: 'close', ...(this.status === 407 && { 'proxy-authenticate': `Basic realm="${TOOL_NAME}"` }) };
	}
}

export async function startBrowserServer(options: BrowserServerOptions): Promise<BrowserServer> {
	const { authority, target, credentials, warn } = options;
	const authorization =
		credentials && `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
	const sockets = new Set<Socket>();
	/** What tunnels lead to, by the browser's end of the connection. That's the same for everything on top of it. */
	const tunnels = new Map<string, URL>();
	const secureServers = new Map<string, http2.Http2SecureServer>();

	const server = http.createServer({ maxHeaderSize: MAX_HEADER_SIZE });
	setUp(server);
	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	});
	server.on('connect', (request, socket: Socket, head) => {
		socket.on('error', () => socket.destroy());
		try {
			checkAuthorization(request);
			openTunnel(request.url ?? '', socket, head);
		} catch (error) {
			refuse(socket, error);
		}
	});

	const port = await listenOnLocalhost(server, options.port);

	function setUp(target: http.Server | http2.Http2SecureServer): void {
		const { onRequest, onUpgrade } = options;
		target.on('request', (request: IncomingMessage, response: ServerResponse) => {
			try {
				onRequest(request, response, routeOf(request));
			} catch (error) {
				if (!(error instanceof RouteError)) throw error;
				const isHttp2 = request.httpVersionMajor === 2;
				response.writeHead(error.status, {
					'content-type': 'text/plain; charset=utf-8',
					...(!isHttp2 && error.headers),
				});
				response.end(`${error.message}\n`);
			}
		});
		target.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
			socket.on('error', () => socket.destroy());
			try {
				onUpgrade(request, socket, head, routeOf(request));
			} catch (error) {
				refuse(socket, error);
			}
		});
		// Applications have long requests and idle connections, and only the browser knows when to give up on them.
		Object.assign(target, { timeout: 0, requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0 });
	}

	/** Other programs on this computer, and other users of it, must not reach its network through the proxy. */
	function checkAuthorization({ headers }: IncomingMessage): void {
		if (authorization === undefined || headers['proxy-authorization'] === authorization) return;
		throw new RouteError('This proxy needs a password.', 407);
	}

	/** Answers a request that doesn't have a response object. */
	function refuse(socket: Duplex, error: unknown): void {
		if (!(error instanceof RouteError)) throw error;
		const headers = Object.entries({ ...error.headers, 'content-length': '0' });
		const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`).join('');
		socket.end(`HTTP/1.1 ${error.status} ${http.STATUS_CODES[error.status]}\r\n${lines}\r\n`);
	}

	function openTunnel(authorityForm: string, socket: Socket, head: Buffer): void {
		if (!URL.canParse(`http://${authorityForm}`)) throw new RouteError(`${authorityForm} is not a host.`);
		socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

		// The first byte tells whether this is TLS, or an unencrypted WebSocket.
		const start = (firstBytes: Buffer): void => {
			socket.unshift(firstBytes);
			const isTls = firstBytes[0] === TLS_HANDSHAKE;
			// HTTP servers allow it, and the TLS socket copies the setting. HTTP/2 would then never see that the browser left.
			if (isTls) socket.allowHalfOpen = false;
			const origin = new URL(`${isTls ? 'https' : 'http'}://${authorityForm}`);
			const browserEnd = remoteEnd(socket);
			if (browserEnd === undefined) return void socket.destroy();
			tunnels.set(browserEnd, origin);
			socket.once('close', () => {
				if (tunnels.get(browserEnd) === origin) tunnels.delete(browserEnd);
			});
			(isTls ? secureServerFor(hostWithoutBrackets(origin)) : server).emit('connection', socket);
		};
		const read = (): void => {
			const firstBytes = socket.read() as Buffer | null;
			if (firstBytes) start(firstBytes);
			else if (!socket.readableEnded) socket.once('readable', read);
		};
		if (head.length > 0) start(head);
		else read();
	}

	/** Each host has its own server with its own certificate. SNI wouldn't be enough: it doesn't exist for IP addresses. */
	function secureServerFor(host: string): http2.Http2SecureServer {
		const existing = secureServers.get(host);
		if (existing) return existing;
		const secureServer = http2.createSecureServer({
			...authority.certificateFor(host),
			allowHTTP1: true,
			maxHeaderSize: MAX_HEADER_SIZE,
			maxHeaderListPairs: 2000,
			maxSendHeaderBlockLength: MAX_HEADER_SIZE,
			maxSessionMemory: 1000,
			settings: { maxHeaderListSize: MAX_HEADER_SIZE },
		} as http2.SecureServerOptions);
		setUp(secureServer);
		secureServer.on('sessionError', () => {});
		secureServer.on('tlsClientError', (error: NodeJS.ErrnoException) => {
			if (!/ALERT.*(CERTIFICATE|UNKNOWN_CA)/.test(error.code ?? '')) return;
			warn(`The browser refused the proxy's certificate for ${host}.`);
		});
		secureServers.set(host, secureServer);
		return secureServer;
	}

	function routeOf(request: IncomingMessage): Route {
		const target = request.url ?? '/';
		const browserEnd = remoteEnd(request.socket);
		if (browserEnd === undefined) throw new RouteError('The connection is closed.');
		const tunnel = tunnels.get(browserEnd);
		// Paths can start with `//`, so don't resolve them like a relative URL.
		if (tunnel) return createRoute(tunnel, target);

		const absoluteForm = /^(http:\/\/[^/?#]+)(.*)$/i.exec(target);
		if (absoluteForm) {
			checkAuthorization(request);
			const [, origin = '', path = ''] = absoluteForm;
			const url = URL.parse(origin);
			if (!url) throw new RouteError(`${target} is not a valid URL.`);
			return isOwnAddress(url.host) ? localRoute(url.host, path) : createRoute(url, path);
		}
		return localRoute(request.headers.host ?? '', target);
	}

	function localRoute(host: string, path: string): Route {
		if (!target) {
			throw new RouteError(
				`This is a proxy. Set it as the HTTP and HTTPS proxy of a browser, or start it with a target to open it directly.`,
			);
		}
		// A website could give its own name our address, and then read the application's responses.
		if (!isOwnAddress(host)) throw new RouteError(`Open http://localhost:${port} instead of ${host}.`);
		const { url } = createRoute(new URL(`http://${host}`), path);
		return { ...createRoute(target, path), url };
	}

	function createRoute(origin: URL, requestedPath: string): Route {
		const path = requestedPath.startsWith('/') ? requestedPath : `/${requestedPath}`;
		const url = URL.parse(origin.origin + path);
		if (!url) throw new RouteError(`${path} is not a valid path.`);
		return { url, origin, path };
	}

	function isOwnAddress(host: string): boolean {
		const url = URL.parse(`http://${host}`);
		return url !== null && isLoopback(hostWithoutBrackets(url)) && Number(url.port || 80) === port;
	}

	return {
		port,
		async close() {
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			for (const socket of sockets) socket.destroy();
			await closed;
		},
	};
}

/** Two connections can have the same port, one from 127.0.0.1 and one from ::1. Undefined if it's closed. */
function remoteEnd({ remoteAddress, remotePort }: Socket): string | undefined {
	return remotePort === undefined ? undefined : `${remoteAddress} ${remotePort}`;
}
