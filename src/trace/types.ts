/**
 * The recording: what the recorder writes and everything else reads.
 *
 * A recording is a folder:
 *
 *   recording.json       RecordingInfo
 *   scripts.json         ScriptRecord[]
 *   trace.txt            events, one per line (see format.ts)
 *   sources/<hash>.js    original source text of each script
 *   sources/<hash>.map   the application's own source map, when it has one
 */

export type AgentKind = 'window' | 'worker' | 'sharedworker' | 'serviceworker';

/** An agent has one event loop. Same-origin windows and iframes share one, and each worker has its own. */
export interface AgentInfo {
	id: number;
	kind: AgentKind;
	url: string;
	/** Realms by number. The main window is usually 0, and each iframe adds one. */
	realms: { id: number; url: string; kind: 'window' | 'iframe' | 'worker' }[];
}

export type ScriptKind = 'script' | 'module' | 'eval' | 'function' | 'handler';

export type FunctionKind =
	| 'function'
	| 'arrow'
	| 'method'
	| 'constructor'
	| 'get'
	| 'set'
	| 'static-block'
	| 'field'
	| 'static-field'
	| 'param-default'
	/** The top level of a script. */
	| 'toplevel';

export interface FunctionRecord {
	/** Position in ScriptRecord.functions. Index 0 is always the script's top level. */
	index: number;
	name: string;
	kind: FunctionKind;
	/** Offsets in the original source, in UTF-16 code units. */
	start: number;
	end: number;
	/** 1-based line and 1-based column of `start`. */
	line: number;
	column: number;
	/** Index of the enclosing function, or -1. */
	parent: number;
	/** Number of declared parameters. */
	arity: number;
	/** Hash of the function's exact source text. */
	textHash: string;
	/** Hash of the function's syntax without identifier names, so that renaming by a minifier doesn't change it. */
	shapeHash: string;
}

export interface ScriptRecord {
	id: number;
	/** The first function id. The event `>N` refers to functions[N - baseId]. */
	baseId: number;
	/** Hash of the original source text. Also the file name in `sources/`. */
	hash: string;
	kind: ScriptKind;
	/** The URL the script was loaded from, or the document's URL for inline scripts and dynamic code. */
	url: string;
	/** Where an inline script starts in its document, for display only. It's 1:1 if a script inserted it. */
	inline?: { line: number; column: number };
	functions: FunctionRecord[];
	/** Set when the script ran without instrumentation, with the reason. `functions` is then empty. */
	skipped?: string;
}

/** An error, or a rejected promise, that the application didn't catch. */
export interface UncaughtError {
	message: string;
	/** The script that threw it, and the line in it. Browsers don't tell it for promises. */
	url?: string;
	line?: number;
}

export interface RecordingInfo {
	version: 1;
	tool: string;
	/** For example `A` or `with-web-fragments`. Recordings with the same label are repeats of the same mode. */
	label: string;
	url: string;
	browser?: string;
	startedAt: string;
	durationMs: number;
	/** `varyLatency` is missing in recordings that were made before this option existed. */
	options: { virtualClock: boolean; values: boolean; varyLatency?: boolean };
	agents: AgentInfo[];
	/** True when events are missing, for example because the browser closed before the last batch was sent. */
	incomplete: boolean;
	/** Things that make the recording less faithful, such as a relaxed policy or an uninstrumented script. */
	warnings: string[];
	/** Errors that the application didn't catch, without repeats. */
	errors?: UncaughtError[];
	/** Why the scenario failed, for example because it waited for a button that never came. The recording ends there. */
	scenarioError?: string;
}

/**
 * What started a turn, or what a registration waits for.
 * `script` for a script's evaluation, `event:<type>` for an event without a traced registration.
 */
export type CauseKind =
	| 'script'
	| 'timeout'
	| 'interval'
	| 'raf'
	| 'idle'
	| 'microtask'
	| 'then'
	| 'post-task'
	| 'mutation-observer'
	| 'resize-observer'
	| 'intersection-observer'
	| 'performance-observer'
	| 'view-transition'
	| `on:${string}`
	| `event:${string}`
	| 'unknown';

/**
 * Events of one agent, in the order in which they happened.
 *
 * Frames nest: `enter` pushes, `exit` pops. Async functions and generators have an activation number, because
 * they leave the stack at `suspend` and come back at `resume`, usually in another turn.
 */
export type TraceEvent =
	| { type: 'enter'; fn: number; activation?: number }
	/**
	 * `value` is only recorded with the `values` option. It's a type name, or a hash of a primitive value. It's
	 * `callback-id` for the number of a callback that the function has just scheduled, for example with `setTimeout()`.
	 */
	| { type: 'exit'; activation?: number; value?: string }
	/**
	 * Control reached a catch block of the frame on top of the stack. The frames above it were left by a throw. `error` is
	 * the name and the message of what was thrown. It's missing if the code doesn't have it, as in `catch ({ code }) {`,
	 * and after 1,000 different errors in one window.
	 */
	| { type: 'caught'; error?: string }
	| { type: 'suspend'; activation: number }
	| { type: 'resume'; activation: number }
	/** The running frame asked for a callback. `reg` is unique in the agent. */
	| { type: 'register'; reg: number; kind: CauseKind }
	| { type: 'cancel'; reg: number }
	/**
	 * The event of a listener that was just registered had already happened: `load`, `DOMContentLoaded` or `pageshow`. They
	 * usually don't happen again.
	 */
	| { type: 'late'; reg: number }
	/**
	 * A callback starts. `reg` is the registration that caused it, or 0 for external causes, which `label` describes.
	 * It's a root when the stack is empty, and an ordinary nested child when it isn't (`element.click()`).
	 */
	| { type: 'turn'; kind: CauseKind; reg: number; realm: number; task: number; time: number; label?: string }
	| { type: 'turn-end' }
	/** The previous complete call at this level happened `count` more times, with the same content. */
	| { type: 'repeat'; count: number };

export interface AgentTrace {
	agent: AgentInfo;
	events: Iterable<TraceEvent>;
}

export interface Recording {
	info: RecordingInfo;
	scripts: ScriptRecord[];
	agents: AgentTrace[];
	/** Reads a source file by script hash. */
	readSource(hash: string): string | undefined;
	readSourceMap(hash: string): string | undefined;
}
