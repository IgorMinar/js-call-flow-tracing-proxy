import { PROXY_PREFIX, type ControlMessage, type ProxyMessage, type RecorderMessage } from '../protocol.ts';
import type { AgentConfig, RealmGlobal } from './agent.ts';
import { append, hasOwn, isArray, methodOf, parseJson, slice, toJson, type Callable } from './intrinsics.ts';
import { getterOf } from './patching.ts';

/** Browsers only accept 64 KiB in requests that outlive their page. */
const MAX_LAST_FRAMES = 60_000;

/** How often to connect at most. Firefox closes the sockets of a page whenever a navigation starts. */
const MAX_ATTEMPTS = 100;
/** The same if the first connection never worked, for example because a policy forbids it. */
const MAX_FAILURES = 4;
const RETRY_DELAY = 200;

/** Where the recorder is, and what to do with its messages. */
export interface ConnectionOptions {
	/** The reserved path, with its origin. */
	url: string;
	/** The most bytes that may wait to be sent. */
	maxBacklog: number;
	onMessage(message: RecorderMessage): void;
}

/** Sends messages to the recorder, in order. While there's no connection, it keeps them. */
export interface Connection {
	sendMessage(message: ControlMessage): void;
	/** Tells the proxy what a script has to match, right before the browser requests it. */
	reportIntegrity(url: string, integrity: string): void;
	/** Sends the first `length` integers of a buffer, which can be reused afterwards. */
	sendEvents(buffer: ArrayBuffer, length: number): void;
	/** Whether more than the allowed number of bytes is waiting, or there won't be a connection at all. */
	isCongested(): boolean;
	/** Sends everything, closes the connection, and calls back once the recorder has received it all. */
	finish(onFinished: () => void): void;
	/** The page is probably going away. From now on, keep the messages for `sendLast()`. */
	expectEnd(): void;
	/** Sends the messages since `expectEnd()` once more, in a way that works while the page goes away. */
	sendLast(): void;
	/** The page goes away now, so there is no time to connect again. */
	end(): void;
	/** The page didn't go away, or it came back. */
	resume(): void;
}

type Frame = string | Int32Array<ArrayBuffer>;

/** A frame that waits for the connection. */
interface Waiting {
	data: Frame;
	next: Waiting | undefined;
}

/** Starts to connect right away. The runtime runs before the application, so its functions are still the browser's. */
export function createConnection(global: RealmGlobal, options: ConnectionOptions): Connection {
	const { WebSocket, setTimeout, navigator, document, Promise } = global;
	const request: ((url: string, options: object) => Promise<unknown>) | undefined = global.fetch?.bind(global);
	const addRejection = methodOf(Promise.prototype, 'catch');
	const addListener: (target: EventTarget, type: string, listener: Callable) => void = methodOf(
		global.EventTarget.prototype,
		'addEventListener',
	);
	const sendTo: (socket: WebSocket, data: Frame) => void = methodOf(WebSocket.prototype, 'send');
	const close: (socket: WebSocket, code: number) => void = methodOf(WebSocket.prototype, 'close');
	const bufferedAmount: (socket: WebSocket) => number = getterOf(WebSocket.prototype, 'bufferedAmount')!;
	const messageData: (event: MessageEvent) => unknown = getterOf(global.MessageEvent.prototype, 'data')!;
	const copyInto: (target: Int32Array, source: Int32Array) => void = methodOf(Int32Array.prototype, 'set');
	const sendBeacon: ((url: string, body: string) => boolean) | undefined = navigator.sendBeacon?.bind(navigator);

	/** The recorder recognizes the agent by this name when it connects again. */
	const agentName = slice(`${Math.random()}`, 2);

	let socket: WebSocket | undefined;
	let state: 'connecting' | 'open' | 'closed' = 'closed';
	let wasOpen = false;
	let hasEnded = false;
	let attempts = 0;
	let onFinished: (() => void) | undefined;
	/** Messages for the proxy, as JSON. */
	const waitingForProxy: string[] = [];

	let first: Waiting | undefined;
	let last: Waiting | undefined;
	let waitingBytes = 0;
	/** Number of frames that a socket got. */
	let sentCount = 0;

	/** The frames for `sendLast()`, as the content of a JSON list. Undefined while the page isn't going away. */
	let lastFrames: string | undefined;
	let lastFramesStart = 0;
	let lastFramesCount = 0;
	/** Without any such request, the recorder can't know that it got everything. So send one even if it's empty. */
	let isLastMissing = false;

	const canRetry = (): boolean => attempts < (wasOpen ? MAX_ATTEMPTS : MAX_FAILURES);

	function connect(): void {
		attempts++;
		state = 'connecting';
		let current: WebSocket;
		try {
			// `ws://` for `http://`, and `wss://` for `https://`.
			const url = `ws${slice(options.url, 4)}/ws?agent=${agentName}&first=${sentCount}${document ? '&window' : ''}`;
			current = socket = new WebSocket(url);
		} catch {
			state = 'closed';
			attempts = MAX_ATTEMPTS;
			return;
		}
		addListener(current, 'open', () => {
			state = 'open';
			wasOpen = true;
			for (let i = 0; i < waitingForProxy.length; i++) sendTo(current, PROXY_PREFIX + waitingForProxy[i]!);
			waitingForProxy.length = 0;
			sendWaiting();
			if (onFinished) close(current, 1000);
		});
		addListener(current, 'message', (event: MessageEvent) => {
			const data = messageData(event);
			if (typeof data !== 'string') return;
			const message: RecorderMessage = parseJson(data);
			if (message.type === 'sync') sendTo(current, PROXY_PREFIX + serialize({ type: 'synced', id: message.id }));
			else options.onMessage(message);
		});
		addListener(current, 'close', () => {
			state = 'closed';
			if (onFinished) onFinished();
			else if (!hasEnded && canRetry()) setTimeout(reconnect, RETRY_DELAY);
		});
	}

	function reconnect(): void {
		if (state === 'closed' && !hasEnded) connect();
	}

	function send(data: Frame): void {
		sentCount++;
		sendTo(socket!, data);
	}

	function sendWaiting(): void {
		while (first) {
			send(first.data);
			first = first.next;
		}
		last = undefined;
		waitingBytes = 0;
	}

	function wait(data: Frame, bytes: number): void {
		const waiting: Waiting = { data, next: undefined };
		if (last) last.next = waiting;
		else first = waiting;
		last = waiting;
		waitingBytes += bytes;
	}

	function startLastFrames(): void {
		lastFrames = '';
		lastFramesStart = sentCount;
		lastFramesCount = 0;
		isLastMissing = true;
		for (let waiting = first; waiting; waiting = waiting.next) addLastFrame(waiting.data);
	}

	function addLastFrame(data: Frame): void {
		if (lastFrames === undefined) return;
		lastFramesCount++;
		// If they're too large, `sendLast()` doesn't send them.
		if (lastFrames.length > MAX_LAST_FRAMES) return;
		lastFrames += (lastFrames && ',') + (typeof data === 'string' ? data : serializeIntegers(data));
	}

	connect();
	return {
		sendMessage(message) {
			const text = serialize(message);
			addLastFrame(text);
			if (state === 'open') send(text);
			else wait(text, text.length);
		},
		reportIntegrity(url, integrity) {
			const body = serialize({ type: 'integrity', document: document.URL, url, integrity });
			if (state === 'open') return sendTo(socket!, PROXY_PREFIX + body);
			// The proxy asks for it when the browser requests the script. If there won't be a socket, this can still be in time.
			append(waitingForProxy, body);
			const response = request!(`${options.url}/integrity`, { __proto__: null, method: 'POST', mode: 'no-cors', body });
			void addRejection(response, () => {});
		},
		sendEvents(buffer, length) {
			const events = new Int32Array(buffer, 0, length);
			addLastFrame(events);
			if (state === 'open') return send(events);
			const copy = new Int32Array(length);
			copyInto(copy, events);
			wait(copy, length * 4);
		},
		isCongested() {
			if (state === 'closed' && !canRetry()) return true;
			const buffered = state === 'open' ? bufferedAmount(socket!) : 0;
			return waitingBytes + buffered > options.maxBacklog;
		},
		finish(callback) {
			onFinished = callback;
			if (state === 'open') close(socket!, 1000);
			else if (state === 'closed') callback();
		},
		expectEnd() {
			if (lastFrames === undefined || lastFrames.length > MAX_LAST_FRAMES) startLastFrames();
		},
		sendLast() {
			if (lastFramesCount === 0 && !isLastMissing) return;
			isLastMissing = false;
			const url = `${options.url}/last?agent=${agentName}`;
			const end = lastFramesStart + lastFramesCount;
			// Chromium sometimes drops the request if the page has a service worker, and Firefox closes the socket early.
			if (state === 'open') sendTo(socket!, PROXY_PREFIX + serialize({ type: 'last', first: end }));
			const isTooLarge = lastFrames!.length > MAX_LAST_FRAMES;
			if (sendBeacon && (isTooLarge || !sendBeacon(url, `{"first":${lastFramesStart},"frames":[${lastFrames}]}`))) {
				// Then the recorder at least finds out whether it got them from the socket.
				sendBeacon(url, `{"first":${end},"frames":[]}`);
			}
			lastFrames = '';
			lastFramesStart = end;
			lastFramesCount = 0;
		},
		end() {
			hasEnded = true;
		},
		resume() {
			lastFrames = undefined;
			lastFramesCount = 0;
			if (!hasEnded) return;
			hasEnded = false;
			attempts = 0;
			reconnect();
		},
	};
}

/**
 * Turns a flat object into JSON. `JSON.stringify()` would call the `toJSON()` methods that some old libraries add to
 * the prototypes of arrays and objects, so it only gets primitive values.
 */
export function serialize(object: ControlMessage | ProxyMessage | AgentConfig): string {
	const fields = object as unknown as Record<string, string | number | boolean | string[] | undefined>;
	let json = '';
	for (const name in fields) {
		const value = fields[name];
		if (value === undefined || !hasOwn(fields, name)) continue;
		json += `${json && ','}${toJson(name)}:${isArray(value) ? serializeList(value) : toJson(value)}`;
	}
	return `{${json}}`;
}

function serializeList(values: string[]): string {
	let json = '';
	for (let i = 0; i < values.length; i++) json += (i ? ',' : '') + toJson(values[i]!);
	return `[${json}]`;
}

function serializeIntegers(values: Int32Array): string {
	let json = '';
	for (let i = 0; i < values.length; i++) json += (i ? ',' : '') + values[i]!;
	return `[${json}]`;
}
