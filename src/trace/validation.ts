/** Checks the files of a recording. They can come from somebody else, or from another version of this tool. */

import type { FunctionRecord, RecordingInfo, ScriptRecord } from './types.ts';

/** Throws if the value is wrong. The path says where it is, for example `agents[0].url`. */
type Check = (value: unknown, path: string) => void;

/**
 * Checks what `recording.json` contains.
 *
 * ```ts
 * const info: unknown = JSON.parse(text);
 * checkRecordingInfo(info);
 * console.log(info.label);
 * ```
 */
export function checkRecordingInfo(value: unknown): asserts value is RecordingInfo {
	if ((value as RecordingInfo | null)?.version !== 1) {
		throw new Error('It is not a recording, or was made by an unsupported version');
	}
	RECORDING_INFO(value, '');
}

/** Checks what `scripts.json` contains. */
export function checkScripts(value: unknown): asserts value is ScriptRecord[] {
	SCRIPTS(value, '');
	for (const [script, { functions }] of (value as ScriptRecord[]).entries()) {
		for (const [index, fn] of functions.entries()) checkPosition(fn, index, `[${script}].functions[${index}]`);
	}
}

/** Functions refer to each other by position. An enclosing function always comes first, so there are no cycles. */
function checkPosition(fn: FunctionRecord, position: number, path: string): void {
	if (fn.index !== position) fail(`${path}.index`, String(position));
	if (fn.parent < -1 || fn.parent >= position) fail(`${path}.parent`, 'the index of an earlier function, or -1');
}

const text: Check = (value, path) => {
	if (typeof value !== 'string') fail(path, 'a string');
};
const flag: Check = (value, path) => {
	if (typeof value !== 'boolean') fail(path, 'true or false');
};
const amount: Check = (value, path) => {
	if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a number');
};
const integer: Check = (value, path) => {
	if (!Number.isSafeInteger(value) || (value as number) < -1) fail(path, 'an integer');
};
const count: Check = (value, path) => {
	if (!Number.isSafeInteger(value) || (value as number) < 0) fail(path, 'a positive integer or zero');
};

const optional =
	(check: Check): Check =>
	(value, path) => {
		if (value !== undefined) check(value, path);
	};

const list =
	(check: Check): Check =>
	(value, path) => {
		if (!Array.isArray(value)) fail(path, 'a list');
		for (const [index, item] of (value as unknown[]).entries()) check(item, `${path}[${index}]`);
	};

const record =
	(checks: Record<string, Check>): Check =>
	(value, path) => {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'an object');
		for (const [name, check] of Object.entries(checks)) {
			const field = Object.hasOwn(value as object, name) ? (value as Record<string, unknown>)[name] : undefined;
			check(field, path ? `${path}.${name}` : name);
		}
	};

const RECORDING_INFO = record({
	tool: text,
	label: text,
	url: text,
	browser: optional(text),
	startedAt: text,
	durationMs: amount,
	options: record({ virtualClock: flag, values: flag, varyLatency: optional(flag) }),
	agents: list(
		record({ id: count, kind: text, url: text, realms: list(record({ id: count, url: text, kind: text })) }),
	),
	incomplete: flag,
	warnings: list(text),
	errors: optional(list(record({ message: text, url: optional(text), line: optional(count) }))),
	scenarioError: optional(text),
});

const SCRIPTS = list(
	record({
		id: count,
		baseId: count,
		hash: text,
		kind: text,
		url: text,
		inline: optional(record({ line: count, column: count })),
		skipped: optional(text),
		functions: list(
			record({
				index: count,
				name: text,
				kind: text,
				start: count,
				end: count,
				line: count,
				column: count,
				parent: integer,
				arity: count,
				textHash: text,
				shapeHash: text,
			}),
		),
	}),
);

function fail(path: string, expected: string): never {
	throw new Error(`${path || 'The content'} should be ${expected}`);
}
