import type { ControlMessage, RuntimeConfig } from '../protocol.ts';
import type { CallbackFactory } from './callbacks.ts';
import { createClock, type Clock } from './clock.ts';
import { createConnection, type Connection } from './connection.ts';
import type { CodeUrls } from './code-urls.ts';
import { createDynamicCode, type DynamicCode, type WorkerScript } from './dynamic-code.ts';
import { captureDom, type Dom } from './dom.ts';
import { createOwnListeners, type OwnListeners } from './own-listeners.ts';
import { createPastEvents, type PastEvents } from './past-events.ts';
import type { EvalReplacement } from './eval.ts';
import { createEventLog, type EventLog } from './event-log.ts';
import { createEventRegistry, type EventRegistry } from './event-registry.ts';
import type { LoadingDocument, OriginalMarkup } from './original-markup.ts';
import type { Originals } from './patching.ts';
import { append, apply, floor, mapForEach, methodOf, min, type Callable } from './intrinsics.ts';
import { createStack, type ExternalCause, type Stack, type TurnSource } from './stack.ts';
import { createTrust, type Trust } from './trusted-types.ts';
import { createTaskCounter, type FrameCallback, type Phase, type TaskCounter } from './tasks.ts';

/** How long events wait at most before they are sent, unless the browser is busy. */
const FLUSH_DELAY = 50;
/** How long an agent may take to send its last events. */
export const STOP_TIMEOUT = 1000;
const DEFAULT_MAX_BACKLOG = 256 * 1024 * 1024;

/** The global object of a window or a worker. It has more than TypeScript's types for Node.js know about. */
export type RealmGlobal = Omit<typeof globalThis, 'parent'> & { [name: string]: any };

/** The proxy sets the first part. The runtime adds the rest for the workers that it prepares itself. */
export interface AgentConfig extends RuntimeConfig {
	/** Where the recorder is, for workers that don't know their origin. */
	origin?: string;
	/** Code that the page instrumented for this worker. */
	script?: WorkerScript;
	/** In bytes. */
	maxBacklog?: number;
	/** Whether the document has attributes such as `onclick` that aren't instrumented yet. */
	hasHandlers?: boolean;
}

/** A window, an iframe or a worker. It has its own globals, and each one needs its own hooks and wrappers. */
export interface Realm {
	readonly id: number;
	readonly global: RealmGlobal;
	/** The turn of a classic script. */
	readonly scriptSource: TurnSource;
	/** Finds out why code runs on an empty stack. */
	findExternalCause: (event?: unknown) => ExternalCause | undefined;
	/** What to subtract from the agent's time to get the realm's time, in whole ms. */
	clockOffset: number;
	/** Allows the runtime's own scripts, when the page has a content security policy. */
	nonce: string;
	readonly trust: Trust;
	/** These two only exist once the realm is installed. */
	codeUrls?: CodeUrls;
	/** Undefined in a worker. */
	originalMarkup?: OriginalMarkup;
}

/** Details for callbacks that need more than their turn. */
export interface RunOptions {
	frameCallback?: FrameCallback | undefined;
	/** Called before the callback, when the virtual clock already shows the time of the new task. */
	prepare?: (() => void) | undefined;
}

export interface LastCallback {
	/** What the function returned. */
	id: unknown;
	/** How many such callbacks there were so far. */
	count: number;
}

/**
 * Everything that the realms of one event loop share. It belongs to the first window of an origin, and the iframes in
 * it use it, too.
 */
export interface Agent {
	readonly config: AgentConfig & { origin: string };
	/** The runtime's own code, to install it in other realms. */
	readonly runtimeSource: string;
	readonly log: EventLog;
	readonly stack: Stack;
	readonly tasks: TaskCounter;
	/** The time origin of the first realm, rounded down to whole ms. `Date` and the time origins of all realms start here. */
	readonly timeOrigin: number;
	/** Undefined when the application sees the real time. */
	readonly clock: Clock | undefined;
	readonly dynamicCode: DynamicCode;
	readonly eventRegistry: EventRegistry;
	readonly ownListeners: OwnListeners;
	readonly pastEvents: PastEvents;
	readonly connection: Connection;
	/** The browser's functions, by their replacements. */
	readonly originals: Originals;
	/** Creates functions for each realm, by its `Function.prototype` and its `Object.prototype`. */
	readonly callbackFactories: WeakMap<object, CallbackFactory>;
	/** Undefined in a worker. */
	readonly dom: Dom | undefined;
	/** By the browser's `eval()` function of each realm. */
	readonly evalReplacements: WeakMap<object, EvalReplacement>;
	/** The text of blobs, as far as the application created them from text. */
	readonly blobTexts: WeakMap<object, string>;
	/** Blobs by their `blob:` URLs. */
	readonly blobUrls: Map<string, Blob>;
	/** The application's URLs of documents for iframes, by the URLs of the changed documents. */
	readonly changedUrls: Map<string, string>;
	/** Script elements that the browser has already read, with a function that gives them their own text back. */
	readonly startedScripts: WeakMap<object, () => void>;
	/** The callback that was scheduled last with a function that returns a number for it, such as `setTimeout()`. */
	readonly lastCallback: LastCallback;
	nextActivation(): number;
	/** Trusted Types policies, by the realm's `trustedTypes`. A realm can't create the same policy twice. */
	readonly policies: WeakMap<object, unknown>;
	readonly loadingDocuments: Map<Document, LoadingDocument>;
	addRealm(global: RealmGlobal, kind: 'window' | 'iframe' | 'worker'): Realm;
	/** Called when a window that has the runtime shows another document. */
	updateRealm(realm: Realm): void;
	/** Runs a callback that the browser called on an empty stack. */
	run(source: TurnSource, callback: Callable, self: unknown, args: ArrayLike<unknown>, options?: RunOptions): unknown;
	/** Called when code starts to run on an empty stack. `run()` does it itself. */
	startRoot(phase: Phase, frameCallback?: FrameCallback): void;
	/** Calls a function that makes the application wait, for example for a synchronous request. */
	wait<T>(callback: () => T): T;
	/** Whether the agent is about to end, so that no more tasks may run. */
	isStopped(): boolean;
	/** Runs no more tasks, and calls back when the recorder has received everything. */
	stop(onStopped: () => void): void;
}

/**
 * Connects to the recorder and starts an agent without any realm.
 *
 * @param global The first realm. The agent uses its timers, its clock and its socket.
 */
export function createAgent(global: RealmGlobal, config: AgentConfig, runtimeSource: string): Agent {
	const { performance, setTimeout, queueMicrotask } = global;
	const now: () => number = methodOf(global.Performance.prototype, 'now').bind(undefined, performance);
	const startTime = now();
	const exactTimeOrigin = performance.timeOrigin;
	const timeOrigin = floor(exactTimeOrigin);
	const origin = originOf(global, config);

	const originals: Originals = new WeakMap();
	const ownListeners = createOwnListeners(global);
	const pastEvents = createPastEvents(global, ownListeners);
	const eventRegistry = createEventRegistry();
	const policies = new WeakMap<object, unknown>();
	const loadingDocuments = new Map<Document, LoadingDocument>();
	const realmMessages: (ControlMessage & { type: 'realm' })[] = [];

	let isFlushScheduled = false;
	let isUnloading = false;
	let isStopped = false;
	let lastActivation = 0;

	const connection = createConnection(global, {
		url: origin + config.path,
		maxBacklog: config.maxBacklog ?? DEFAULT_MAX_BACKLOG,
		onMessage(message) {
			if (message.type !== 'flush') return;
			log.flush();
			connection.sendMessage({ type: 'flushed', id: message.id });
		},
	});
	connection.sendMessage({ type: 'agent', kind: config.agent, url: global.location.href });

	const log = createEventLog(connection);
	const tasks = createTaskCounter(queueMicrotask, {
		onStart: () => mapForEach(loadingDocuments, (document) => document.pause()),
		onCheckpoint() {
			if (stack.isIdle()) return;
			stack.unwindAll();
			endRoot();
		},
		onEnd: () => mapForEach(loadingDocuments, (document) => document.resume()),
	});
	const clock = config.virtualClock ? createClock(() => now() + (exactTimeOrigin - timeOrigin)) : undefined;
	const stack = createStack(log, {
		onRootStart: startRoot,
		onRootEnd: endRoot,
		task: tasks.current,
		time: () => floor(now() - startTime),
	});
	const dynamicCode = createDynamicCode(config, log);

	if (config.agent === 'window') {
		// The application's own listeners come later, and they can still do something.
		const sendLastEvents = (): void => {
			isUnloading = true;
			connection.expectEnd();
			endRoot();
		};
		const resume = (): void => {
			isUnloading = false;
			connection.resume();
		};
		// The browser requests the next page after this event, so there's still time to send a lot.
		ownListeners.add(global, 'beforeunload', () => {
			log.flush();
			connection.expectEnd();
		});
		ownListeners.add(global, 'pagehide', () => {
			connection.end();
			sendLastEvents();
		});
		ownListeners.add(global, 'pageshow', resume);
		// While a page is still loading, this is the only event that tells that it goes away.
		ownListeners.add(global, 'visibilitychange', () => {
			if (isUnloading || global.document.visibilityState !== 'hidden') return;
			sendLastEvents();
			// If the page is only in the background, this runs.
			setTimeout(resume, 0);
		});
	}

	function endRoot(): void {
		if (!isUnloading) return;
		log.flush();
		connection.sendLast();
	}

	function startRoot(phase: Phase, frameCallback?: FrameCallback): void {
		if (tasks.begin(phase, frameCallback)) clock?.advance();
		log.restart();
		if (isFlushScheduled) return;
		isFlushScheduled = true;
		setTimeout(() => {
			isFlushScheduled = false;
			log.flush();
		}, FLUSH_DELAY);
	}

	function offsetOf({ performance }: RealmGlobal): number {
		const offset = floor(performance.timeOrigin) - timeOrigin;
		if (!clock) return offset;
		if (stack.isIdle()) clock.advance();
		// A window that is created during a task is newer than the time that stands still.
		return min(offset, floor(clock.peek()));
	}

	return {
		config: { ...config, origin },
		runtimeSource,
		log,
		stack,
		tasks,
		timeOrigin,
		clock,
		dynamicCode,
		eventRegistry,
		ownListeners,
		pastEvents,
		connection,
		originals,
		policies,
		loadingDocuments,
		callbackFactories: new WeakMap(),
		dom: captureDom(global),
		evalReplacements: new WeakMap(),
		blobTexts: new WeakMap(),
		blobUrls: new Map(),
		changedUrls: new Map(),
		startedScripts: new WeakMap(),
		lastCallback: { id: undefined, count: 0 },
		nextActivation: () => ++lastActivation,
		addRealm(realmGlobal, kind) {
			const id = realmMessages.length;
			append(realmMessages, { type: 'realm', id, kind, url: realmGlobal.location.href });
			connection.sendMessage(realmMessages[id]!);
			const realm: Realm = {
				id,
				global: realmGlobal,
				scriptSource: { kind: log.stringId('script'), reg: 0, realm: id, phase: 'task' },
				findExternalCause: () => undefined,
				clockOffset: offsetOf(realmGlobal),
				nonce: nonceOf(realmGlobal),
				trust: createTrust(realmGlobal, policies),
			};
			return realm;
		},
		updateRealm(realm) {
			const message = realmMessages[realm.id]!;
			message.url = realm.global.location.href;
			realm.clockOffset = offsetOf(realm.global);
			realm.nonce = nonceOf(realm.global);
			realm.trust.renew();
			pastEvents.forget(realm.global);
			connection.sendMessage(message);
		},
		run(source, callback, self, args, options) {
			if (isStopped && source.phase !== 'microtask') return;
			// The browser's stack is empty, whatever a script that ended with an error left behind.
			stack.unwindAll();
			startRoot(source.phase, options?.frameCallback);
			options?.prepare?.();
			const depth = stack.beginTurn(source);
			try {
				return apply(callback, self, args);
			} finally {
				stack.endTurn(depth);
			}
		},
		startRoot,
		wait(callback) {
			const task = tasks.current();
			try {
				return stack.whileWaiting(callback);
			} finally {
				tasks.reenter(task);
				clock?.catchUp();
			}
		},
		isStopped: () => isStopped,
		stop(onStopped) {
			isStopped = true;
			let isFinished = false;
			const finish = (): void => {
				if (!isFinished) onStopped();
				isFinished = true;
			};
			// The current task goes on until its end.
			setTimeout(() => {
				log.flush();
				connection.finish(finish);
			}, 0);
			setTimeout(finish, STOP_TIMEOUT);
		},
	};
}

/** The nonce of the runtime's own script, which is the one that is running. */
function nonceOf({ document }: RealmGlobal): string {
	return document?.currentScript?.nonce ?? '';
}

/** The origin of the page that the recorder's address is relative to. A sandboxed page doesn't know its own origin. */
function originOf(global: RealmGlobal, { origin }: AgentConfig): string {
	if (origin) return origin;
	if (global.origin && global.origin !== 'null') return global.origin;
	const { href } = global.location;
	return new URL(href.startsWith('http') ? href : global.document.baseURI).origin;
}
