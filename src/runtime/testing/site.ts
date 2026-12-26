import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { instrument } from '../../instrument/instrument.ts';
import { parseWithMeriyah } from '../../instrument/parse-meriyah.ts';
import {
	createPageScripts,
	escapeForInlineScript,
	prependToScript,
	type PageScripts,
} from '../../proxy/page-scripts.ts';
import type { TraceConnection } from '../../proxy/types.ts';
import type { FunctionRecord, ScriptKind, TraceEvent } from '../../trace/types.ts';
import { TraceDecoder, type SeenEvent } from '../decode.ts';
import { DYNAMIC_BASE, MARKER_ATTRIBUTE, type ControlMessage, type RecorderMessage } from '../protocol.ts';
import { FrameReceiver } from '../receive.ts';

const RESERVED_PATH = '/__ft_test';

/** What the site serves, and how the runtime is configured. */
export interface SiteOptions {
	/** Files by path. The site instruments the scripts, also the ones in `<script>` elements. */
	files: Record<string, string>;
	virtualClock?: boolean;
	values?: boolean;
	/** Added to the runtime's configuration. */
	config?: Record<string, unknown>;
	/** How long the server waits before it answers, in ms. Paths that start with `/slow` always take 100 ms. */
	delay?: number;
	/** Headers for every document. */
	headers?: Record<string, string>;
	/** Code that runs before the runtime in every document. */
	prelude?: string;
	/** Requests to paths that start with `/plain/` get the files without any change. */
	runtimeCode: string;
	/** Called for each new connection, before anything else. */
	onConnection?(socket: WebSocket): void;
}

/** What one connection sent. */
export interface RecordedAgent {
	messages: ControlMessage[];
	events: (TraceEvent | SeenEvent)[];
	/** Number of binary frames. */
	batches: number;
	isClosed: boolean;
	/** Asks the runtime for everything that it recorded so far. */
	flush(): Promise<void>;
	/** The message of a kind. Fails if there isn't exactly one. */
	only<Type extends ControlMessage['type']>(type: Type): ControlMessage & { type: Type };
	all<Type extends ControlMessage['type']>(type: Type): (ControlMessage & { type: Type })[];
	/** Draws the events as a tree, see `drawEvents()`. */
	draw(): string;
}

/** A small stand-in for the proxy and the recorder. */
export interface Site {
	url: string;
	agents: RecordedAgent[];
	/** Waits until a condition about the agents is true. */
	until(condition: () => boolean, description: string): Promise<void>;
	close(): Promise<void>;
}

/** Instruments scripts and remembers their functions, by id. */
class FunctionTable {
	readonly #functions = new Map<number, FunctionRecord>();
	readonly #code = new Map<string, string>();
	readonly #values: boolean;
	#nextId = 0;

	constructor(values: boolean) {
		this.#values = values;
	}

	instrument(source: string, kind: ScriptKind): string {
		const key = `${kind} ${source}`;
		let code = this.#code.get(key);
		if (code === undefined) {
			const result = this.#add(source, kind, this.#nextId);
			this.#nextId += result.functions.length;
			this.#code.set(key, (code = result.code));
		}
		return code;
	}

	/** The functions of one agent's dynamic code, which has ids of its own. */
	forDynamicCode(messages: ControlMessage[]): (id: number) => FunctionRecord {
		const functions = new Map<number, FunctionRecord>();
		for (const message of messages) {
			if (message.type !== 'dynamic' || message.skipped) continue;
			const { source, kind, baseId } = message;
			const program = parseWithMeriyah(source, kind);
			for (const record of instrument(source, program, { kind, baseId, values: this.#values }).functions) {
				functions.set(baseId + record.index, record);
			}
		}
		return (id) => {
			const record = (id >= DYNAMIC_BASE ? functions : this.#functions).get(id);
			if (!record) throw new Error(`Unknown function ${id}`);
			return record;
		};
	}

	#add(source: string, kind: ScriptKind, baseId: number): { code: string; functions: FunctionRecord[] } {
		const result = instrument(source, parseWithMeriyah(source, kind), { kind, baseId, values: this.#values });
		for (const record of result.functions) this.#functions.set(baseId + record.index, record);
		return result;
	}
}

/** Starts a site on a free port. */
export async function startSite(options: SiteOptions): Promise<Site> {
	const { files, virtualClock = false, values = false, runtimeCode, config = {}, headers = {}, delay = 0 } = options;
	const { prelude = '' } = options;
	const table = new FunctionTable(values);
	const scripts = createPageScripts({ runtimeCode, config: { path: RESERVED_PATH, virtualClock, values, ...config } });

	function respond(request: IncomingMessage, response: ServerResponse): void {
		const { pathname } = new URL(request.url!, 'http://localhost');
		const isPlain = pathname.startsWith('/plain/');
		const file = files[isPlain ? pathname.slice('/plain'.length) : pathname];
		if (pathname === `${RESERVED_PATH}/runtime.js`) {
			response.setHeader('content-type', 'text/javascript').end(scripts.worker);
		} else if (pathname === `${RESERVED_PATH}/last`) {
			let body = '';
			request.on('data', (chunk) => (body += String(chunk)));
			request.on('end', () => {
				receiver.addLast(parametersOf(request), body);
				response.writeHead(204).end();
			});
		} else if (file === undefined) {
			response.writeHead(404).end();
		} else if (pathname.endsWith('.js')) {
			const isWorker = /worker/.test(request.headers['sec-fetch-dest'] ?? pathname);
			response.setHeader('content-type', 'text/javascript');
			response.end(isPlain ? file : prepareScript(file, isWorker, table, scripts));
		} else {
			response.writeHead(200, { 'content-type': 'text/html;charset=utf-8', ...headers });
			response.end(isPlain ? file : prepareDocument(file, table, scripts, prelude));
		}
	}

	const server = createServer((request, response) => {
		setTimeout(respond, request.url!.startsWith('/slow') ? 100 : delay, request, response);
	});
	const agents: RecordedAgent[] = [];
	const observers = new Set<() => void>();
	const notify = (): void => {
		for (const observer of observers) observer();
	};
	const receiver = new FrameReceiver({
		connect(send) {
			const { agent, connection } = createAgent(table, send, notify);
			agents.push(agent);
			notify();
			return connection;
		},
	});
	const sockets = new WebSocketServer({ server, path: `${RESERVED_PATH}/ws` });
	sockets.on('connection', (webSocket, request) => {
		options.onConnection?.(webSocket);
		const socket = receiver.open(parametersOf(request), (message) => webSocket.send(JSON.stringify(message)));
		webSocket.on('message', (data: Buffer, isBinary) => socket.message(isBinary ? data : String(data)));
		webSocket.on('close', socket.close);
	});

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');

	const until: Site['until'] = (condition, description) =>
		new Promise((resolve, reject) => {
			const check = (): void => {
				if (!condition()) return;
				observers.delete(check);
				clearTimeout(timeout);
				resolve();
			};
			const timeout = setTimeout(() => {
				observers.delete(check);
				reject(new Error(`Timeout while waiting for ${description}`));
			}, 10_000);
			observers.add(check);
			check();
		});

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		agents,
		until,
		async close() {
			for (const client of sockets.clients) client.terminate();
			sockets.close();
			server.closeAllConnections();
			server.close();
			await once(server, 'close');
		},
	};
}

function parametersOf(request: IncomingMessage): URLSearchParams {
	return new URL(request.url!, 'http://localhost').searchParams;
}

function createAgent(
	table: FunctionTable,
	send: (message: RecorderMessage) => void,
	notify: () => void,
): { agent: RecordedAgent; connection: TraceConnection } {
	const decoder = new TraceDecoder();
	const flushes: (() => void)[] = [];
	const agent: RecordedAgent = {
		messages: [],
		events: [],
		batches: 0,
		isClosed: false,
		flush: () =>
			new Promise((resolve) => {
				flushes.push(resolve);
				send({ type: 'flush', id: flushes.length });
			}),
		only(type) {
			const messages = agent.all(type);
			if (messages.length !== 1) throw new Error(`Got ${messages.length} ${type} messages`);
			return messages[0]!;
		},
		all: (type) => agent.messages.filter((message) => message.type === type) as never,
		draw: () => drawEvents(agent.events, table.forDynamicCode(agent.messages)),
	};
	const connection: TraceConnection = {
		message(data) {
			if (typeof data === 'string') {
				const message = JSON.parse(data) as ControlMessage;
				agent.messages.push(message);
				if (message.type === 'strings') decoder.addStrings(message);
				if (message.type === 'flushed') flushes[message.id - 1]!();
			} else {
				agent.batches++;
				agent.events.push(...decoder.decode(data));
			}
			notify();
		},
		close() {
			agent.isClosed = true;
			notify();
		},
	};
	return { agent, connection };
}

function prepareScript(source: string, isWorker: boolean, table: FunctionTable, scripts: PageScripts): string {
	const kind = /^\s*(import|export)\b/m.test(source) ? 'module' : 'script';
	return prependToScript(isWorker ? scripts.worker : scripts.guard, table.instrument(source, kind), kind);
}

function prepareDocument(html: string, table: FunctionTable, scripts: PageScripts, prelude: string): string {
	const instrumented = html.replace(
		/(<script(?![^>]*\bsrc=)([^>]*)>)([^]*?)<\/script>| (on\w+)="([^"]*)"/g,
		(text, tag: string | undefined, attributes: string, source: string, handler: string, handlerCode: string) => {
			if (tag === undefined) {
				const code = table.instrument(handlerCode, 'handler').replaceAll('"', '&quot;');
				return ` ${MARKER_ATTRIBUTE}="" ${handler}="${code}"`;
			}
			if (source === '') return text;
			const kind = attributes.includes('module') ? 'module' : 'script';
			const code = prependToScript(scripts.guard, table.instrument(source, kind), kind);
			return `${kind === 'module' ? markElement(tag) : tag}${escapeForInlineScript(code)}</script>`;
		},
	);
	const nonce = /nonce="(\w+)"/.exec(html)?.[0] ?? '';
	const runtime = `<script ${nonce}>${escapeForInlineScript(prelude + scripts.document)}</script>`;
	return instrumented.replace(/^(<!doctype html>)?/i, (doctype) => doctype + runtime);
}

/** The runtime gives a marked element its original text and attributes back. */
function markElement(tag: string): string {
	return tag.replace(/^<\w+/, `$& ${MARKER_ATTRIBUTE}=""`);
}

/**
 * Draws events as a tree.
 *
 * - A turn is written as `[kind #registration label]`.
 * - A function that comes back after an `await` or `yield` is marked with `...`.
 * - `+timeout #1` and `-#1` are a registration and its end.
 *
 * Registrations get numbers in the order in which they appear, because the runtime's own numbers don't matter.
 */
function drawEvents(events: readonly (TraceEvent | SeenEvent)[], functionOf: (id: number) => FunctionRecord): string {
	const lines: string[] = [];
	const activations = new Map<number, string>();
	const registrations = new Map<number, number>();
	let depth = 0;
	const write = (text: string): void => void lines.push('  '.repeat(depth) + text);
	for (const event of events) {
		switch (event.type) {
			case 'enter': {
				const { name, kind } = functionOf(event.fn);
				const label = kind === 'toplevel' ? '(script)' : name || `(${kind})`;
				if (event.activation) activations.set(event.activation, label);
				write(label);
				depth++;
				break;
			}
			case 'exit':
				depth--;
				if (event.value) write(`= ${event.value}`);
				break;
			case 'suspend':
			case 'turn-end':
				depth--;
				break;
			case 'resume':
				write(`...${activations.get(event.activation)}`);
				depth++;
				break;
			case 'caught':
				write(`caught ${event.error ?? 'something'}`);
				break;
			case 'register':
				registrations.set(event.reg, registrations.size + 1);
				write(`+${event.kind} #${registrations.get(event.reg)}`);
				break;
			case 'cancel':
				write(`-#${registrations.get(event.reg)}`);
				break;
			case 'late':
				write(`#${registrations.get(event.reg)} is late`);
				break;
			case 'turn': {
				const registration = event.reg ? ` #${registrations.get(event.reg)}` : '';
				write(`[${event.kind}${registration}${event.label ? ` ${event.label}` : ''}]`);
				depth++;
				break;
			}
			case 'repeat':
				write(`x${event.count + 1}`);
				break;
		}
		if (depth < 0) throw new Error('More frames ended than started');
	}
	return lines.join('\n');
}
