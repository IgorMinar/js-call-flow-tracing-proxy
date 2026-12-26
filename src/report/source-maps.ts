import {
	LEAST_UPPER_BOUND,
	originalPositionFor,
	sourceContentFor,
	type TraceMap,
	traceSegment,
} from '@jridgewell/trace-mapping';
import type { DiffReport, FunctionRef, PathStep, SourceLocation } from '../diff/types.ts';
import { parseSourceMap } from '../trace/source-map.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';
import {
	type AuthoredFunction,
	describeFunction,
	findAuthoredFunctions,
	functionAt,
	functionBetween,
} from './authored-functions.ts';

/**
 * Fills in `location.original` of every function in the report, for scripts whose source map is in a recording.
 * Changes the report, and returns it.
 *
 * ```ts
 * const report = enrichReport(compare(recordingsOfA, recordingsOfB), [...recordingsOfA, ...recordingsOfB]);
 * ```
 */
export function enrichReport(report: DiffReport, recordings: readonly Recording[]): DiffReport {
	const sources = new RecordedSources(recordings);
	for (const fn of functionsIn(report)) {
		const original = sources.originalOf(fn);
		if (original) fn.location.original = original;
	}
	return report;
}

/** The name that src/trace/names.ts gives to the top level of a script. */
export const TOP_LEVEL = '(top level)';

/** Text, functions and source maps of the scripts in a set of recordings. Everything is read once, when it's needed. */
export class RecordedSources {
	readonly #recordings: readonly Recording[];
	readonly #scripts = new Map<string, ScriptRecord>();
	readonly #records = new Map<string, Map<string, FunctionRecord[]>>();
	readonly #texts = new Map<string, SourceText | undefined>();
	readonly #maps = new Map<string, TraceMap | undefined>();
	readonly #authored = new Map<string, AuthoredFile | undefined>();

	constructor(recordings: readonly Recording[]) {
		this.#recordings = recordings;
		for (const recording of recordings) {
			for (const script of recording.scripts) {
				if (!this.#scripts.has(script.hash)) this.#scripts.set(script.hash, script);
			}
		}
	}

	script(hash: string): ScriptRecord | undefined {
		return this.#scripts.get(hash);
	}

	/** The script as the browser received it. */
	served(hash: string): SourceText | undefined {
		return cached(this.#texts, hash, () => {
			const text = firstDefined(this.#recordings, (recording) => recording.readSource(hash));
			return text === undefined ? undefined : new SourceText(text);
		});
	}

	/** A file as the developer wrote it, from the source map of the script. */
	authored(hash: string, source: string): AuthoredFile | undefined {
		return cached(this.#authored, `${hash} ${source}`, () => {
			const map = this.#map(hash);
			const text = map && sourceContentFor(map, source);
			return text ? new AuthoredFile(source, text) : undefined;
		});
	}

	/** What the recorder knows about the function. */
	record({ name, location }: FunctionRef): FunctionRecord | undefined {
		const recordsByPosition = cached(this.#records, location.script, () =>
			Map.groupBy(this.script(location.script)?.functions ?? [], ({ line, column }) => `${line}:${column}`),
		);
		const records = recordsByPosition.get(`${location.line}:${location.column}`);
		// A script that starts with a function has two records at the first position: its top level and that function.
		const isTopLevel = name === '' || name === TOP_LEVEL;
		return (
			records?.find((record) => name !== '' && record.name === name) ??
			records?.find((record) => (record.kind === 'toplevel') === isTopLevel) ??
			records?.[0]
		);
	}

	/** The authored position and name of a function. */
	originalOf(fn: FunctionRef): SourceLocation['original'] {
		const { script, line, column } = fn.location;
		const map = this.#map(script);
		if (!map) return undefined;

		const record = this.record(fn);
		if (record?.kind === 'toplevel') {
			// The top level of a bundle is made of many files, so it has no authored position.
			const [onlySource, ...others] = map.resolvedSources;
			return onlySource && others.length === 0 ? { source: onlySource, line: 1, column: 1 } : undefined;
		}

		const needle = { line, column: column - 1 };
		const mapped = originalPositionFor(map, needle);
		if (mapped.source === null) return undefined;

		const file = this.authored(script, mapped.source);
		if (!file) return { source: mapped.source, line: mapped.line, column: mapped.column + 1 };

		const offset = file.text.offsetAt(mapped.line, mapped.column + 1);
		const isExact = traceSegment(map, line - 1, column - 1)?.[0] === column - 1;
		const next = isExact ? undefined : originalPositionFor(map, { ...needle, bias: LEAST_UPPER_BOUND });
		const nextOffset = next?.source === mapped.source ? file.text.offsetAt(next.line, next.column + 1) : undefined;
		const authored =
			(nextOffset === undefined ? undefined : file.functionBetween(offset, nextOffset, record?.kind)) ??
			file.functionAt(offset, record?.kind);
		if (!authored) return { source: mapped.source, line: mapped.line, column: mapped.column + 1 };
		return {
			source: mapped.source,
			...file.text.positionAt(authored.position),
			name: file.nameOf(authored),
		};
	}

	/** The authored position of any place in a script. */
	originalPosition({ script, line, column }: SourceLocation): SourceLocation['original'] {
		const map = this.#map(script);
		const mapped = map && originalPositionFor(map, { line, column: column - 1 });
		if (!mapped || mapped.source === null) return undefined;
		return { source: mapped.source, line: mapped.line, column: mapped.column + 1 };
	}

	#map(hash: string): TraceMap | undefined {
		return cached(this.#maps, hash, () => {
			const json = firstDefined(this.#recordings, (recording) => recording.readSourceMap(hash));
			return json === undefined ? undefined : parseSourceMap(json);
		});
	}
}

/** An authored file and its functions. */
export class AuthoredFile {
	readonly source: string;
	readonly text: SourceText;
	#functions: AuthoredFunction[] | undefined;

	constructor(source: string, text: string) {
		this.source = source;
		this.text = new SourceText(text);
	}

	functionAt(offset: number, kind?: FunctionRecord['kind']): AuthoredFunction | undefined {
		return functionAt(this.#allFunctions(), offset, kind);
	}

	functionBetween(start: number, end: number, kind?: FunctionRecord['kind']): AuthoredFunction | undefined {
		return functionBetween(this.#allFunctions(), start, end, kind);
	}

	/** The name of a function, or a description of where it is when it's anonymous. */
	nameOf(fn: AuthoredFunction): string {
		return describeFunction(this.#allFunctions(), fn);
	}

	#allFunctions(): AuthoredFunction[] {
		return (this.#functions ??= findAuthoredFunctions(this.source, this.text.content));
	}
}

/** A text that converts between offsets and 1-based lines and columns. */
export class SourceText {
	readonly content: string;
	readonly #lineStarts: number[] = [0];

	constructor(content: string) {
		this.content = content;
		for (let index = content.indexOf('\n'); index >= 0; index = content.indexOf('\n', index + 1)) {
			this.#lineStarts.push(index + 1);
		}
	}

	get lineCount(): number {
		return this.#lineStarts.length;
	}

	/** The line without its line break. Empty when there is no such line. */
	line(line: number): string {
		const start = this.#lineStarts[line - 1];
		if (start === undefined) return '';
		const end = this.#lineStarts[line];
		return this.content.slice(start, end === undefined ? undefined : end - 1).replace(/\r$/, '');
	}

	offsetAt(line: number, column: number): number {
		return (this.#lineStarts[line - 1] ?? this.content.length) + column - 1;
	}

	positionAt(offset: number): { line: number; column: number } {
		let low = 0;
		let high = this.#lineStarts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (this.#lineStarts[middle]! <= offset) low = middle;
			else high = middle - 1;
		}
		return { line: low + 1, column: offset - this.#lineStarts[low]! + 1 };
	}
}

/** Every function that the report mentions. The same object can appear more than once. */
export function* functionsIn(report: DiffReport): Generator<FunctionRef> {
	function* inSteps(steps: readonly PathStep[]): Generator<FunctionRef> {
		for (const step of steps) if (step.type === 'call') yield step.fn;
	}
	for (const finding of report.findings) {
		yield* inSteps([finding.in, ...finding.path]);
		for (const value of finding.values ?? []) yield value.in;
		if (finding.reason?.kind === 'callee') {
			const { instead, alternatives } = finding.reason;
			if (instead) yield instead;
			for (const fn of alternatives) if ('location' in fn) yield fn;
		}
		for (const fn of [finding.changed, finding.after, finding.a, finding.b]) if (fn) yield fn;
	}
	for (const { a, b } of report.reorderings) yield* inSteps([...a, ...b]);
	for (const repeat of report.repeats) yield* [...inSteps([repeat.in]), repeat.fn];
	for (const { path } of report.noise) yield* inSteps(path);
}

function cached<Value>(cache: Map<string, Value>, key: string, compute: () => Value): Value {
	if (!cache.has(key)) cache.set(key, compute());
	return cache.get(key)!;
}

function firstDefined<Item, Value>(items: readonly Item[], read: (item: Item) => Value | undefined): Value | undefined {
	for (const item of items) {
		const value = read(item);
		if (value !== undefined) return value;
	}
	return undefined;
}
