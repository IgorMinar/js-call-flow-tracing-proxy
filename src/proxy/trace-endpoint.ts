/** Answers the requests of the runtime. They have a reserved path on every origin, so no policy or cookie rule applies. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ProxyMessage, RecorderMessage } from '../runtime/protocol.ts';
import { FrameReceiver, parseProxyMessage } from '../runtime/receive.ts';
import type { PageScripts } from './page-scripts.ts';
import type { TraceSink } from './types.ts';

/** Event batches are much smaller. This only keeps a broken page from using up the memory. */
const MAX_FRAME_SIZE = 1024 * 1024 * 1024;
/** Browsers don't send more than 64 KB in the requests of a page that goes away. */
const MAX_BODY_SIZE = 1024 * 1024;
/** How long a page may take to answer `TraceEndpoint.sync()`, in ms. It can't while it's busy. */
const MAX_SYNC_TIME = 1000;

/** Stands for a page that isn't connected yet. */
const NEXT_WINDOW = Symbol('next window');
type Window = WebSocket | typeof NEXT_WINDOW;

export type IntegrityReport = Omit<ProxyMessage & { type: 'integrity' }, 'type'>;

export interface TraceEndpointOptions {
	/** The reserved path, without a trailing slash. */
	path: string;
	pageScripts: PageScripts;
	sink: TraceSink;
	/** Called when a script of the page set an `integrity` attribute that the runtime hides from the browser. */
	onIntegrity: (report: IntegrityReport) => void;
}

/** A question to all pages, whether they have sent everything. */
interface Sync {
	ask(webSocket: WebSocket): void;
	/** The page has answered, or it's gone. */
	done(window: Window): void;
}

export class TraceEndpoint {
	readonly #path: string;
	readonly #pageScripts: PageScripts;
	readonly #sink: TraceSink;
	readonly #onIntegrity: (report: IntegrityReport) => void;
	readonly #receiver: FrameReceiver;
	/** The connections of pages, without those of workers. */
	readonly #windows: Set<WebSocket> = new Set();
	/** The ones that didn't answer in time. */
	readonly #busyWindows: WeakSet<WebSocket> = new WeakSet();
	#isExpectingWindow = false;
	readonly #syncs: Map<number, Sync> = new Map();
	#lastSync = 0;
	readonly #webSockets: WebSocketServer = new WebSocketServer({
		noServer: true,
		perMessageDeflate: false,
		maxPayload: MAX_FRAME_SIZE,
	});

	constructor({ path, pageScripts, sink, onIntegrity }: TraceEndpointOptions) {
		this.#path = path;
		this.#pageScripts = pageScripts;
		this.#sink = sink;
		this.#onIntegrity = onIntegrity;
		this.#receiver = new FrameReceiver(sink);
	}

	handles({ pathname }: URL): boolean {
		return pathname.startsWith(`${this.#path}/`);
	}

	onRequest(request: IncomingMessage, response: ServerResponse, url: URL): void {
		const headers = {
			'cache-control': 'no-store',
			// Pages with a strict Cross-Origin-Embedder-Policy, and workers with an opaque origin, need these.
			'access-control-allow-origin': '*',
			'cross-origin-resource-policy': 'cross-origin',
		};
		const receive = (use: (body: string) => void): void => {
			let body = '';
			request.setEncoding('utf8');
			request.on('data', (chunk: string) => {
				if (body.length < MAX_BODY_SIZE) body += chunk;
			});
			request.on('end', () => {
				use(body);
				response.writeHead(204, headers).end();
			});
		};

		switch (`${request.method} ${url.pathname.slice(this.#path.length)}`) {
			case 'GET /runtime.js': {
				const { serviceWorker, worker } = this.#pageScripts;
				response.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' });
				response.end(url.searchParams.has('service-worker') ? serviceWorker : worker);
				break;
			}
			case 'POST /last':
				receive((body) => this.#receiver.addLast(url.searchParams, body));
				break;
			case 'POST /warning':
				receive((body) => this.#sink.warn(body));
				break;
			case 'POST /integrity':
				receive((body) => {
					const message = parseProxyMessage(body);
					if (message?.type === 'integrity') this.#onIntegrity(message);
				});
				break;
			default:
				response.writeHead(404, headers).end();
		}
	}

	onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
		if (url.pathname !== `${this.#path}/ws`) return void socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
		this.#webSockets.handleUpgrade(request, socket, head, (webSocket) => this.#connect(webSocket, url.searchParams));
	}

	#connect(webSocket: WebSocket, parameters: URLSearchParams): void {
		const send = (message: RecorderMessage): void => {
			if (webSocket.readyState === webSocket.OPEN) webSocket.send(JSON.stringify(message));
		};
		const frames = this.#receiver.open(parameters, send, (message) => {
			if (message.type === 'integrity') return this.#onIntegrity(message);
			this.#busyWindows.delete(webSocket);
			this.#syncs.get(message.id)?.done(webSocket);
		});
		webSocket.on('message', (data: Buffer, isBinary) => frames.message(isBinary ? aligned(data) : data.toString()));
		webSocket.on('error', () => webSocket.terminate());
		if (parameters.has('window')) this.#addWindow(webSocket);
		webSocket.on('close', (code) => frames.close(code));
	}

	/** A document with the runtime was sent, which is going to connect. */
	expectWindow(): void {
		this.#isExpectingWindow = true;
	}

	#addWindow(webSocket: WebSocket): void {
		this.#isExpectingWindow = false;
		this.#windows.add(webSocket);
		webSocket.on('close', () => {
			this.#windows.delete(webSocket);
			for (const sync of this.#syncs.values()) sync.done(webSocket);
		});
		for (const sync of this.#syncs.values()) {
			sync.ask(webSocket);
			sync.done(NEXT_WINDOW);
		}
	}

	/**
	 * Waits until all pages have sent what they know at this moment, also the one that is about to connect. A page that is
	 * busy for too long isn't waited for again until it has answered.
	 */
	async sync(): Promise<void> {
		const windows = [...this.#windows].filter((webSocket) => !this.#busyWindows.has(webSocket));
		const waitingFor = new Set<Window>(this.#isExpectingWindow ? [NEXT_WINDOW, ...windows] : windows);
		if (waitingFor.size === 0) return;
		const id = ++this.#lastSync;
		await new Promise<void>((resolve) => {
			const sync: Sync = {
				ask(webSocket) {
					waitingFor.add(webSocket);
					webSocket.send(JSON.stringify({ type: 'sync', id } satisfies RecorderMessage));
				},
				done(window) {
					waitingFor.delete(window);
					if (waitingFor.size === 0) resolve();
				},
			};
			this.#syncs.set(id, sync);
			for (const webSocket of windows) sync.ask(webSocket);
			setTimeout(() => {
				for (const window of waitingFor) {
					if (window === NEXT_WINDOW) this.#isExpectingWindow = false;
					else this.#busyWindows.add(window);
				}
				resolve();
			}, MAX_SYNC_TIME).unref();
		});
		this.#syncs.delete(id);
	}

	/** Closes all connections. The sink gets everything that has arrived, and nothing afterwards. */
	close(): void {
		for (const webSocket of this.#webSockets.clients) webSocket.terminate();
		this.#receiver.close();
	}
}

/** Events are 32-bit numbers, and a typed array can only start at a multiple of its element size. */
function aligned(data: Uint8Array): Uint8Array {
	return data.byteOffset % Int32Array.BYTES_PER_ELEMENT === 0 ? data : Uint8Array.from(data);
}
