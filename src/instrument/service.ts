import { availableParallelism } from 'node:os';
import type { InstrumentRequest, InstrumentResult, InstrumentService } from '../proxy/types.ts';
import type { ScriptKind, ScriptRecord } from '../trace/types.ts';
import { hashText } from './hash.ts';
import { WorkerPool } from './worker-pool.ts';
import type { InstrumentJob, InstrumentJobResult } from './worker.ts';

export interface InstrumentServiceOptions {
	/** Also record return values. */
	values?: boolean;
	/** Also record the values of expressions, in the functions with these text hashes. */
	focus?: readonly string[] | undefined;
	/** Number of threads. By default, one for each processor core, but not more than 4. */
	threads?: number;
	/** The script of the threads, `worker.ts`, when a bundler puts it somewhere else. */
	workerUrl?: URL;
}

/** Instruments scripts, and keeps what a recording needs to know about them. */
export interface RecordingInstrumentService extends InstrumentService {
	/**
	 * All scripts so far, in the order in which they were requested. A script that was requested several times is only
	 * listed once, with its first URL. Waits for scripts that are still being instrumented.
	 */
	scripts(): Promise<ScriptRecord[]>;
	/** The original source of a script, by `ScriptRecord.hash`. */
	readSource(hash: string): string | undefined;
}

/** A script's text, read as one kind of code. */
interface Attempt {
	kind: ScriptKind;
	baseId: number;
	outcome: Promise<InstrumentJobResult>;
	/** Set when a request used this attempt. Its `id` is only set when it's listed. */
	record?: ScriptRecord;
}

interface Script {
	source: string;
	hash: string;
	attempts: Map<ScriptKind, Attempt>;
}

/**
 * When the text of a script isn't valid as one kind, it may be the other, because a request doesn't always show the kind.
 * If in doubt, ask for `script`. That code also works in a module, but not the other way around.
 */
const OTHER_KIND: Partial<Record<ScriptKind, ScriptKind>> = { script: 'module', module: 'script' };

/**
 * Starts a service that instruments scripts in worker threads. The threads start with the first script.
 *
 * ```js
 * const service = createInstrumentService({ values: true });
 * const { code } = await service.instrument({ source, kind: 'module', url: 'https://example.com/main.js' });
 * const scripts = await service.scripts();
 * await service.close();
 * ```
 */
export function createInstrumentService(options: InstrumentServiceOptions = {}): RecordingInstrumentService {
	return new WorkerInstrumentService(options);
}

class WorkerInstrumentService implements RecordingInstrumentService {
	readonly #values: boolean;
	readonly #focus: readonly string[] | undefined;
	readonly #pool: WorkerPool<InstrumentJob, InstrumentJobResult>;
	readonly #scriptsBySource = new Map<string, Script>();
	readonly #scriptsByHash = new Map<string, Script>();
	readonly #pending = new Set<Promise<InstrumentResult>>();
	#nextBaseId = 0;
	#closed = false;

	constructor({
		values = false,
		focus,
		threads = Math.min(4, availableParallelism()),
		workerUrl,
	}: InstrumentServiceOptions) {
		this.#values = values;
		this.#focus = focus;
		this.#pool = new WorkerPool(workerUrl ?? defaultWorkerUrl(), threads);
	}

	async instrument(request: InstrumentRequest): Promise<InstrumentResult> {
		const result = this.#instrument(request);
		this.#pending.add(result);
		try {
			return await result;
		} finally {
			this.#pending.delete(result);
		}
	}

	async scripts(): Promise<ScriptRecord[]> {
		await Promise.all(this.#pending);
		return [...this.#scriptsBySource.values()]
			.flatMap(({ attempts }) => [...attempts.values()])
			.flatMap(({ record }) => record ?? [])
			.sort((a, b) => a.baseId - b.baseId)
			.map((record, id) => ({ ...record, id }));
	}

	readSource(hash: string): string | undefined {
		return this.#scriptsByHash.get(hash)?.source;
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#pool.close();
	}

	async #instrument({ source, kind, url, inline }: InstrumentRequest): Promise<InstrumentResult> {
		const script = this.#script(source);
		let attempt = this.#attempt(script, kind);
		let outcome = await attempt.outcome;
		const otherKind = OTHER_KIND[kind];
		if (outcome.error !== undefined && otherKind) {
			const otherAttempt = this.#attempt(script, otherKind);
			const otherOutcome = await otherAttempt.outcome;
			// When neither works, the script still only needs one record.
			if (otherOutcome.error === undefined || otherAttempt.record) {
				attempt = otherAttempt;
				outcome = otherOutcome;
			}
		}

		const { baseId } = attempt;
		const { code = source, functions = [], warnings = [], probes, error } = outcome;
		const skipped = error === undefined ? {} : { skipped: error };
		const origin = inline ? { url, inline } : { url };
		attempt.record ??= { id: 0, baseId, hash: script.hash, kind: attempt.kind, ...origin, functions, ...skipped };
		return { code, baseId, functions, ...skipped, ...(warnings.length > 0 && { warnings }), ...(probes && { probes }) };
	}

	#script(source: string): Script {
		let script = this.#scriptsBySource.get(source);
		if (!script) {
			script = { source, hash: hashText(source), attempts: new Map() };
			this.#scriptsBySource.set(source, script);
			this.#scriptsByHash.set(script.hash, script);
		}
		return script;
	}

	#attempt({ source, attempts }: Script, kind: ScriptKind): Attempt {
		let attempt = attempts.get(kind);
		if (!attempt) {
			const baseId = this.#nextBaseId;
			// The code contains the ids, so the block is needed before the functions are counted. No function is shorter
			// than the `a=>` in `a=>b=>c`, and the script itself also has an id.
			// Probes have numbers in the same block, and there's at most one for each character: `a+b` has three.
			this.#nextBaseId += (this.#focus ? source.length : Math.ceil(source.length / 3)) + 1;
			const options = { values: this.#values, focus: this.#focus };
			attempt = { kind, baseId, outcome: this.#run({ source, kind, baseId, ...options, onlyMeriyah: false }) };
			attempts.set(kind, attempt);
		}
		return attempt;
	}

	/** Runs a job in a thread. If that ends the thread, tries again with the parser that isn't native code. */
	async #run(job: InstrumentJob): Promise<InstrumentJobResult> {
		try {
			return await this.#pool.run(job);
		} catch (crash) {
			if (!job.onlyMeriyah && !this.#closed) return this.#run({ ...job, onlyMeriyah: true });
			return { error: `The instrumentation failed: ${(crash as Error).message}` };
		}
	}
}

/** Node.js runs the TypeScript source directly. A build needs the worker as its own entry with this name. */
function defaultWorkerUrl(): URL {
	const isSource = import.meta.url.endsWith('.ts');
	return new URL(isSource ? './worker.ts' : './instrument-worker.js', import.meta.url);
}
