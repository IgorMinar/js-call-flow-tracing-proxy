import type { TraceConnection, TraceSink } from '../proxy/types.ts';
import {
	PROXY_PREFIX,
	type ControlMessage,
	type LastFrames,
	type ProxyMessage,
	type RecorderMessage,
} from './protocol.ts';

/**
 * How long to wait after a socket was closed. The page can connect again, or send its last frames in a request, which
 * the browser does on another connection.
 */
const GRACE_PERIOD = 2000;

/** The code of a socket that the runtime closed itself, after everything was sent. */
const NORMAL_CLOSURE = 1000;

/** What the runtime only says once, and what a recorder needs to understand the events. */
const INTRODUCTIONS: ReadonlySet<ControlMessage['type']> = new Set(['agent', 'realm', 'strings', 'dynamic']);

interface Agent {
	/** Undefined after it ended. */
	connection: TraceConnection | undefined;
	/** Sends a message to the page through the latest socket. */
	send: (message: RecorderMessage) => void;
	/** Number of frames that arrived. */
	count: number;
	introduction: string[];
	isServiceWorker: boolean;
	lastFrames: LastFrames[];
	timer: NodeJS.Timeout | undefined;
}

/** What to do with the events of a WebSocket. */
export interface FrameSocket {
	message(data: string | Uint8Array): void;
	/** @param code The code of the socket's `close` event. */
	readonly close: (code: number) => void;
}

/**
 * Puts the frames of each agent in order. They can come through several sockets, because Firefox closes the sockets of
 * a page when a navigation starts, and through the requests that a page sends while it goes away. When frames are
 * missing, it adds an `incomplete` message.
 *
 * ```js
 * const receiver = new FrameReceiver(sink);
 * // For a WebSocket at `<reserved path>/ws`:
 * const socket = receiver.open(url.searchParams, (message) => webSocket.send(JSON.stringify(message)));
 * webSocket.on('message', (data, isBinary) => socket.message(isBinary ? data : String(data)));
 * webSocket.on('close', socket.close);
 * // For a POST request to `<reserved path>/last`:
 * receiver.addLast(url.searchParams, body);
 * ```
 */
export class FrameReceiver {
	readonly #sink: Pick<TraceSink, 'connect'>;
	readonly #gracePeriod: number;
	readonly #agents = new Map<string, Agent>();
	#isClosed = false;

	constructor(sink: Pick<TraceSink, 'connect'>, { gracePeriod = GRACE_PERIOD }: { gracePeriod?: number } = {}) {
		this.#sink = sink;
		this.#gracePeriod = gracePeriod;
	}

	/**
	 * @param parameters The parameters of the request: the name of the agent, and how many frames it sent before.
	 * @param onProxyMessage Called for messages that aren't part of the recording.
	 */
	open(
		parameters: URLSearchParams,
		send: (message: RecorderMessage) => void,
		onProxyMessage: (message: Exclude<ProxyMessage, { type: 'last' }>) => void = () => {},
	): FrameSocket {
		const agent = this.#find(parameters);
		agent.send = send;
		clearTimeout(agent.timer);
		let position = Number(parameters.get('first')) || 0;
		reportGap(agent, position);
		return {
			message: (data) => {
				if (typeof data === 'string' && data.startsWith(PROXY_PREFIX)) {
					const message = parseProxyMessage(data.slice(PROXY_PREFIX.length));
					if (message?.type === 'last') agent.lastFrames.push({ first: message.first, frames: [] });
					else if (message) onProxyMessage(message);
					return;
				}
				// A page that came back can send what was already in its last request.
				if (position++ >= agent.count) deliver(agent, data);
			},
			close: (code) => {
				// A newer socket can already have replaced this one.
				if (agent.send !== send) return;
				if (code === NORMAL_CLOSURE) end(agent);
				else this.#endSoon(agent);
			},
		};
	}

	/**
	 * Adds the frames from a page's last request. If the page never had a working socket, this is all that it sent.
	 *
	 * @param body The body of the request. It's ignored if it isn't valid.
	 */
	addLast(parameters: URLSearchParams, body: string): void {
		const lastFrames = parseLastFrames(body);
		if (!lastFrames) return;
		const isNew = !this.#agents.has(parameters.get('agent') ?? '');
		const agent = this.#find(parameters);
		agent.lastFrames.push(lastFrames);
		if (isNew) this.#endSoon(agent);
	}

	#find(parameters: URLSearchParams): Agent {
		const name = parameters.get('agent') ?? '';
		let agent = this.#agents.get(name);
		if (!agent) {
			agent = {
				connection: undefined,
				send: () => {},
				count: 0,
				introduction: [],
				isServiceWorker: false,
				lastFrames: [],
				timer: undefined,
			};
			this.#agents.set(name, agent);
		}
		if (!agent.connection) {
			const found = agent;
			agent.connection = this.#sink.connect((message) => found.send(message));
			// The page came back after its recording ended, so the recorder gets it as a new agent.
			for (const message of agent.introduction) agent.connection.message(message);
		}
		return agent;
	}

	/** Ends all agents now, because no more frames can arrive. */
	close(): void {
		this.#isClosed = true;
		for (const agent of this.#agents.values()) {
			if (!agent.connection) continue;
			deliverLast(agent);
			end(agent);
		}
	}

	#endSoon(agent: Agent): void {
		if (this.#isClosed) return;
		agent.timer = setTimeout(() => {
			deliverLast(agent);
			end(agent);
		}, this.#gracePeriod);
	}
}

function deliver(agent: Agent, data: string | Uint8Array): void {
	agent.count++;
	const message = typeof data === 'string' ? parseMessage(data) : undefined;
	if (message && INTRODUCTIONS.has(message.type)) agent.introduction.push(data as string);
	if (message?.type === 'agent' && message.kind === 'serviceworker') agent.isServiceWorker = true;
	agent.connection?.message(data);
}

function end(agent: Agent): void {
	clearTimeout(agent.timer);
	agent.connection?.close();
	agent.connection = undefined;
}

function deliverLast(agent: Agent): void {
	if (agent.lastFrames.length === 0) {
		// Browsers end a service worker without a word after it was idle for a while. By then, everything was sent.
		if (agent.isServiceWorker) return;
		// Without such a request, the page can have ended at any point, for example because the browser was closed.
		return report(agent, 'The connection ended before the page did');
	}
	for (const { first, frames } of agent.lastFrames.sort((a, b) => a.first - b.first)) {
		reportGap(agent, first);
		for (const frame of frames.slice(agent.count - first)) {
			const isBatch = Array.isArray(frame);
			deliver(agent, isBatch ? new Uint8Array(Int32Array.from(frame).buffer) : JSON.stringify(frame));
		}
	}
	agent.lastFrames = [];
}

/** @param first The position of the next frame. */
function reportGap(agent: Agent, first: number): void {
	if (first <= agent.count) return;
	report(agent, `${first - agent.count} messages of the page were lost`);
	agent.count = first;
}

function report({ connection }: Agent, reason: string): void {
	connection?.message(JSON.stringify({ type: 'incomplete', reason } satisfies ControlMessage));
}

function parseMessage(data: string): ControlMessage | undefined {
	try {
		return (JSON.parse(data) as ControlMessage | null) ?? undefined;
	} catch {
		return undefined;
	}
}

/** The page can send anything, so check the structure. The messages themselves are the recorder's business. */
function parseLastFrames(body: string): LastFrames | undefined {
	try {
		const { first, frames } = JSON.parse(body) as LastFrames;
		if (Number.isSafeInteger(first) && first >= 0 && Array.isArray(frames)) return { first, frames };
	} catch {
		// It isn't JSON.
	}
	return undefined;
}

/** The page can send anything here, too. */
export function parseProxyMessage(body: string): ProxyMessage | undefined {
	try {
		const message = JSON.parse(body) as ProxyMessage | null;
		switch (message?.type) {
			case 'integrity':
				return [message.document, message.url, message.integrity].every((text) => typeof text === 'string')
					? message
					: undefined;
			case 'last':
				return Number.isSafeInteger(message.first) && message.first >= 0 ? message : undefined;
			case 'synced':
				return message;
		}
	} catch {
		// It isn't JSON.
	}
	return undefined;
}
