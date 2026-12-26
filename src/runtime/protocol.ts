/**
 * The protocol between the runtime in the page and the recorder. This file runs in both places, so it can't import
 * anything that only exists in one of them.
 *
 * The runtime opens one WebSocket per agent, to `<reserved path>/ws` on the page's own origin. The reserved path starts
 * with `/__ft_` and is random for each proxy. Every event batch is a binary frame, and everything else is a JSON text
 * frame. The order of the frames is the order of the events.
 *
 * A page can't rely on its socket while it goes away. So it also posts its last frames to `<reserved path>/last`, and if
 * the socket was closed too early, it opens another one. The parameter `agent` of these requests is a random name for
 * the agent, and `first` is the number of frames that it sent before. `FrameReceiver` puts it all together.
 *
 * A text frame that starts with `PROXY_PREFIX` is for the proxy, and doesn't count.
 */

/** Prefix of every global name that instrumented code uses. It starts with `_` so that Vue's `with` proxies skip it. */
export const HOOK_PREFIX = '__ft';

/**
 * Ids of functions in code that the page creates itself, with `eval()` and similar. The runtime assigns them from this
 * number up, per agent. The recorder assigns the ids below it.
 */
export const DYNAMIC_BASE = 0x40000000;

/** Name of the Trusted Types policy that the runtime creates. A policy with `trusted-types` has to allow it. */
export const TRUSTED_TYPES_POLICY = 'trace-proxy';

/**
 * Marks the elements that the proxy changed. The runtime changes them back, and removes the attribute. Its value is the
 * original `integrity` attribute of a script or link.
 */
export const MARKER_ATTRIBUTE = '__ft';

/** Event codes. A binary frame is a sequence of these in an Int32Array, each followed by its operands. */
export const Op = {
	/** fn */
	Enter: 1,
	/** fn, activation */
	EnterAsync: 2,
	Exit: 3,
	/** value string id */
	ExitValue: 4,
	/** activation */
	ExitAsync: 5,
	/** activation, value string id */
	ExitAsyncValue: 6,
	/** error string id, or 0 when the error isn't known */
	Caught: 7,
	/** activation */
	Suspend: 8,
	/** activation */
	Resume: 9,
	/** reg, kind string id */
	Register: 10,
	/** reg */
	Cancel: 11,
	/** kind string id, reg, realm, task, time in ms since the agent started, label string id or 0 */
	Turn: 12,
	TurnEnd: 13,
	/** count */
	Repeat: 14,
	/** reg */
	Late: 15,
	/**
	 * probe, value string id, or 0 when the value isn't known, id of the recorded function that the value is, or 0. Only
	 * with the `focus` option.
	 */
	Seen: 16,
} as const;

/** Number of operands after each code. Indexed by code. */
export const OP_LENGTH: readonly number[] = [0, 1, 2, 0, 1, 1, 2, 1, 1, 1, 2, 1, 6, 0, 1, 1, 3];

export type ControlMessage =
	/** First message on a connection. */
	| { type: 'agent'; kind: 'window' | 'worker' | 'sharedworker' | 'serviceworker'; url: string }
	| { type: 'realm'; id: number; kind: 'window' | 'iframe' | 'worker'; url: string }
	/** Defines string ids. Sent before the first batch that uses them. Id 0 is never used. */
	| { type: 'strings'; first: number; values: string[] }
	/**
	 * Code that the page instrumented itself. The recorder computes the same function table from the source. The kind is
	 * `script` for the code of a timer, and `script` or `module` for a worker that was created from a `blob:` URL.
	 */
	| {
			type: 'dynamic';
			baseId: number;
			kind: 'eval' | 'function' | 'handler' | 'script' | 'module';
			source: string;
			/** Whether it's the text of a `<script>` element. */
			isInline?: boolean;
			skipped?: string;
	  }
	| { type: 'warning'; message: string }
	/**
	 * An expression had a value that is new, or that is new after the values before it in the same call. `probe` is the
	 * number in the code, see the `focus` option. `step` numbers these values, and `after` is the step before it in the
	 * call, or 0. Without a step, there were too many of them, and the later ones are missing.
	 */
	| { type: 'seen'; probe: number; value: string; step?: number; after?: number }
	/** An expression ran very often. The events don't have its later values, so nobody can say what happened in each call. */
	| { type: 'cut'; probe: number }
	/** The application didn't catch an error. Without a script, `url` is empty and `line` is 0. */
	| { type: 'error'; message: string; url: string; line: number }
	/** The runtime dropped events, for example because the connection was lost. */
	| { type: 'incomplete'; reason: string }
	/** Answer to a flush request. Everything recorded before the request has been sent. */
	| { type: 'flushed'; id: number };

/** The JSON body of a request to `<reserved path>/last`. There can be several, and they can overlap with the socket. */
export interface LastFrames {
	/** Number of frames that the agent sent before these. If the recorder got fewer, some were lost. */
	first: number;
	/** Control messages, and event batches as lists of integers. Empty if they are too large for such a request. */
	frames: (ControlMessage | number[])[];
}

/** Starts a text frame that isn't part of the recording. The rest of it is a `ProxyMessage` as JSON. */
export const PROXY_PREFIX = 'proxy:';

export type ProxyMessage =
	/**
	 * The browser is about to request a script that has an `integrity` attribute, which the runtime hides from it. Without
	 * a socket, the runtime also posts this to `<reserved path>/integrity`. `document` is the document's URL.
	 */
	| { type: 'integrity'; document: string; url: string; integrity: string }
	/** The page goes away, and has sent this many frames. It says so here, too, because the request can get lost. */
	| { type: 'last'; first: number }
	/** Answer to a sync request. The proxy got everything that the page sent before. */
	| { type: 'synced'; id: number };

/** `flush` is a request of the recorder, and `sync` one of the proxy. */
export type RecorderMessage = { type: 'flush' | 'sync'; id: number };

/** Set by the proxy in front of the runtime's code, as `globalThis.__ftConfig`. */
export interface RuntimeConfig {
	/** The reserved path, without a trailing slash. */
	path: string;
	virtualClock: boolean;
	values: boolean;
	/** The text hashes of the functions in which the values of expressions are recorded, too. */
	focus?: readonly string[];
	/** Makes `Math.random()` return the same numbers in each recording. */
	randomSeed?: number;
	/** In a worker, the worker's kind. */
	agent: 'window' | 'worker' | 'sharedworker' | 'serviceworker';
}
