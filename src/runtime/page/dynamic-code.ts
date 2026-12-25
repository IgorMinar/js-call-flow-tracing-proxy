import { instrument } from '../../instrument/instrument.ts';
import { parseWithMeriyah } from '../../instrument/parse-meriyah.ts';
import { strip } from '../../instrument/strip.ts';
import type { ScriptKind } from '../../trace/types.ts';
import { DYNAMIC_BASE, type ControlMessage, type RuntimeConfig } from '../protocol.ts';
import type { EventLog } from './event-log.ts';
import { mapClear, mapForEach, mapGet, mapSet, max } from './intrinsics.ts';
import type { TurnSource } from './stack.ts';

/** Code that the page instrumented for a worker, which has to tell the recorder about it. */
export interface WorkerScript {
	message: ControlMessage;
	/** Number of ids that the code uses, from `DYNAMIC_BASE` on. */
	idCount: number;
}

/** The result of `DynamicCode.instrumentWorker()`. */
export interface InstrumentedWorker {
	code: string;
	/** Undefined for code that the recorder already knows. */
	script?: WorkerScript;
	/** Whether the module has static imports, which run before anything else in it. */
	hasImports: boolean;
}

/** Instruments the code that the application creates itself. */
export interface DynamicCode {
	/** Returns the instrumented code. If the code can't be instrumented, returns it unchanged and tells the recorder. */
	instrument(source: string, kind: ScriptKind): string;
	/** The same for the text of a `<script>` element. */
	readonly instrumentInline: (source: string, kind: 'script' | 'module') => string;
	/** The same for a string that a timer runs. The browser runs it as a script, without calling back. */
	instrumentTimer(source: string, cause: TurnSource): string;
	/** What scheduled a script, if it's the code of a timer. */
	causeOf(fn: number): TurnSource | undefined;
	/** Instruments the script of a worker that is about to start. */
	instrumentWorker(source: string, kind: 'script' | 'module'): InstrumentedWorker;
}

/** Applications often create the same function again and again. Keep up to this many characters of source code. */
const MAX_CACHE_SIZE = 32 * 1024 * 1024;

/** This also finds other uses of the word, but then the worker only loads one more file. */
const STATIC_IMPORT = /\bimport\b(?!\s*[(.])|\bexport\b[^;]*?\bfrom\b/;

interface Entry {
	code: string;
	baseId: number;
	/** How many ids the code uses for functions and probes, which are counted separately. */
	idCount: number;
	/** Undefined for code that the recorder already knows. */
	message?: ControlMessage;
	warnings?: string[];
}

/** @param config If it has the script of this worker, the recorder gets it first. */
export function createDynamicCode(
	config: Pick<RuntimeConfig, 'values' | 'focus'> & { script?: WorkerScript },
	log: Pick<EventLog, 'announce' | 'quietly'>,
): DynamicCode {
	const cache = new Map<ScriptKind, Map<string, Entry>>();
	for (const kind of ['script', 'module', 'eval', 'function', 'handler'] as const) cache.set(kind, new Map());
	const timerCauses = new Map<number, TurnSource>();
	let cacheSize = 0;
	let nextId = DYNAMIC_BASE;

	if (config.script) {
		log.announce(config.script.message);
		nextId += config.script.idCount;
	}

	function createEntry(source: string, kind: ScriptKind, baseId: number, isInline = false): Entry {
		// The parser uses built-in functions, which the application can have replaced with its own.
		return log.quietly(() => {
			// The proxy also instruments code that the application loads as text, for example with `fetch()`.
			if (strip(source) !== source) return { code: source, baseId, idCount: 0 };
			const message = { type: 'dynamic', baseId, kind, source, ...(isInline && { isInline }) } as const;
			try {
				const options = { kind, baseId, values: config.values, focus: config.focus };
				const program = parseWithMeriyah(source, kind);
				const { code, functions, warnings, probes = [] } = instrument(source, program, options);
				return { code, baseId, idCount: max(functions.length, probes.length), message, warnings };
			} catch (error) {
				const skipped = `${(error as Error | undefined)?.message}`;
				return { code: source, baseId, idCount: 0, message: { ...message, skipped } };
			}
		});
	}

	function find(source: string, kind: ScriptKind, isInline = false): Entry {
		const entries = mapGet(cache, kind)!;
		const known = mapGet(entries, source);
		if (known) return known;

		const entry = createEntry(source, kind, nextId, isInline);
		nextId += entry.idCount;
		if (entry.message) log.announce(entry.message);
		for (let i = 0; i < (entry.warnings?.length ?? 0); i++) {
			log.announce({ type: 'warning', message: `Code that the application created: ${entry.warnings![i]}` });
		}
		cacheSize += source.length;
		if (cacheSize > MAX_CACHE_SIZE) {
			cacheSize = source.length;
			mapForEach(cache, (outdated) => mapClear(outdated));
		}
		mapSet(entries, source, entry);
		return entry;
	}

	return {
		instrument: (source, kind) => find(source, kind).code,
		instrumentInline: (source, kind) => find(source, kind, true).code,
		instrumentTimer(source, cause) {
			const { code, baseId, idCount } = find(source, 'script');
			if (idCount > 0) mapSet(timerCauses, baseId, cause);
			return code;
		},
		causeOf: (fn) => (fn >= DYNAMIC_BASE ? mapGet(timerCauses, fn) : undefined),
		instrumentWorker(source, kind) {
			const { code, idCount, message } = createEntry(source, kind, DYNAMIC_BASE);
			const hasImports = kind === 'module' && log.quietly(() => STATIC_IMPORT.test(source));
			return message ? { code, script: { message, idCount }, hasImports } : { code, hasImports };
		},
	};
}
