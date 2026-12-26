/** Turns what the runtime sends into a recording. */

import { instrument, type Probe } from '../instrument/instrument.ts';
import { hashText } from '../instrument/hash.ts';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import type { RecordingInstrumentService } from '../instrument/service.ts';
import type { InstrumentRequest, InstrumentService, TraceConnection, TraceSink } from '../proxy/types.ts';
import { TraceDecoder } from '../runtime/decode.ts';
import { DYNAMIC_BASE, type ControlMessage, type RecorderMessage } from '../runtime/protocol.ts';
import { RecordingWriter } from '../trace/recording.ts';
import type { AgentInfo, FunctionRecord, RecordingInfo, TraceEvent, UncaughtError } from '../trace/types.ts';
import type { ScriptWithSource, SourceMapLoader } from './source-maps.ts';

/** How long an agent may take to send its last events. */
const FLUSH_TIMEOUT = 5000;

/** More than anybody reads. */
const MAX_ERRORS = 100;

/** What the user decides about a recording. */
export interface RecordingSettings extends Pick<RecordingInfo, 'tool' | 'label' | 'options'> {
	/** The address of the first page by default. */
	url?: string;
}

export interface RecorderOptions {
	/** Where the recording goes. It's created, and must not have a recording yet. */
	folder: string;
	settings: RecordingSettings;
	/** Can be shared by several recorders, so that they instrument the same script only once. */
	instrumenter: RecordingInstrumentService;
	sourceMaps: SourceMapLoader;
	/** In reverse mode, the application has another address in the browser. This turns it back into its own. */
	toOriginalUrl?: (text: string) => string;
	/** The text hashes of the functions in which the values of expressions are recorded, too. */
	focus?: readonly string[] | undefined;
}

/** A value that an expression had. */
export interface Observation {
	/** The text hash of the function. */
	fn: string;
	/** Offsets of the expression, from the start of the function. */
	start: number;
	end: number;
	/** The value in words, such as `<button#save>`. */
	value: string;
	/**
	 * The values that the expression had in the same call until then, and this one as the last. In a loop, there's one for
	 * each step. Undefined if there were too many.
	 */
	steps?: string[];
}

/** What the numbers of the probes in a script stand for. */
interface ProbedScript {
	baseId: number;
	functions: FunctionRecord[];
	probes: Probe[];
}

/**
 * Receives the events of a proxy, and writes them to a recording folder.
 *
 * ```ts
 * const recorder = new Recorder({ folder: 'recordings/a/1', settings, instrumenter, sourceMaps });
 * const proxy = await startProxy({ instrumenter: recorder.instrumenter, sink: recorder, runtime: { code } });
 * // Use the application.
 * await recorder.stop();
 * await proxy.close();
 * await recorder.save();
 * ```
 */
export class Recorder implements TraceSink {
	/** The instrumenter for the proxy. It also remembers which scripts belong to this recording. */
	readonly instrumenter: InstrumentService;
	/** Name and version, for the recording's information. */
	browser: string | undefined;
	/** Set when the scenario failed. The recording then shows what the application did until then. */
	scenarioError: string | undefined;
	readonly #settings: RecordingSettings;
	readonly #service: RecordingInstrumentService;
	readonly #sourceMaps: SourceMapLoader;
	readonly #toOriginalUrl: (text: string) => string;
	readonly #writer: RecordingWriter;
	readonly #startedAt = new Date();
	#durationMs = 0;
	readonly #agents: AgentRecorder[] = [];
	readonly #warnings = new Set<string>();
	readonly #errors = new Map<string, UncaughtError>();
	/** The first request for each script, by the script's `baseId`. */
	readonly #requests = new Map<number, InstrumentRequest>();
	readonly #dynamicScripts: DynamicScripts;
	readonly #probedScripts: ProbedScript[] = [];
	readonly #seen: { probe: number; value: string; steps: string[] | undefined }[] = [];
	#lastActivity = performance.now();
	#isIncomplete = false;
	#isStopped = false;

	constructor({ folder, settings, instrumenter, sourceMaps, toOriginalUrl = (text) => text, focus }: RecorderOptions) {
		this.#settings = settings;
		this.#service = instrumenter;
		this.#sourceMaps = sourceMaps;
		this.#toOriginalUrl = toOriginalUrl;
		this.#dynamicScripts = new DynamicScripts(settings.options.values, focus);
		this.#writer = new RecordingWriter(folder, this.#info());
		this.instrumenter = {
			instrument: async (request) => {
				const result = await instrumenter.instrument(request);
				if (!this.#requests.has(result.baseId)) {
					this.#requests.set(result.baseId, request);
					if (result.probes) this.#probedScripts.push({ ...result, probes: result.probes });
				}
				return result;
			},
			close: async () => {},
		};
	}

	/** What the expressions in the focused functions were, in the order in which it happened first. */
	get observations(): Observation[] {
		const scripts = [...this.#probedScripts, ...this.#dynamicScripts.probed].sort((a, b) => a.baseId - b.baseId);
		return this.#seen.flatMap(({ probe: id, value, steps }) => {
			const script = scripts.findLast(({ baseId }) => baseId <= id);
			const probe = script?.probes[id - script.baseId];
			const fn = probe && script?.functions[probe.fn];
			if (!fn) return [];
			const { start, end } = probe;
			return [{ fn: fn.textHash, start: start - fn.start, end: end - fn.start, value, ...(steps && { steps }) }];
		});
	}

	/** How long ago the application last did something, in ms. */
	get idleTime(): number {
		return performance.now() - this.#lastActivity;
	}

	get warnings(): readonly string[] {
		return [...this.#warnings];
	}

	connect(send: (message: RecorderMessage) => void): TraceConnection {
		if (this.#isStopped) return { message: () => {}, close: () => {} };
		const reportIncomplete = (reason: string): void => {
			this.#isIncomplete = true;
			this.warn(`The recording is incomplete: ${reason}`);
		};
		const agent: AgentRecorder = new AgentRecorder(this.#agents.length, send, this.#dynamicScripts, {
			write: (event) => {
				if (this.#writer.isFull) reportIncomplete('it has too many events. The later ones are missing');
				else this.#writer.write(agent.info.id, event);
			},
			warn: (message) => this.warn(message),
			reportError: (error) => this.#addError(error),
			addValue: (probe, value, steps) => this.#seen.push({ probe, value, steps }),
			reportIncomplete,
			reportActivity: () => (this.#lastActivity = performance.now()),
			toOriginalUrl: this.#toOriginalUrl,
		});
		this.#agents.push(agent);
		return agent;
	}

	warn(message: string): void {
		this.#warnings.add(this.#toOriginalUrl(message));
	}

	#addError({ message, url, line }: ControlMessage & { type: 'error' }): void {
		const error: UncaughtError = { message: this.#toOriginalUrl(message) };
		if (url) Object.assign(error, { url: this.#toOriginalUrl(url), ...(line > 0 && { line }) });
		const key = JSON.stringify(error);
		if (this.#errors.has(key)) return;
		if (this.#errors.size < MAX_ERRORS) this.#errors.set(key, error);
		else this.warn(`The application had more than ${MAX_ERRORS} different errors. The later ones aren't listed`);
	}

	/** Asks for all events that happened until now, and ignores later ones. */
	async stop(): Promise<void> {
		if (this.#isStopped) return;
		this.#isStopped = true;
		this.#durationMs = Date.now() - this.#startedAt.getTime();
		await Promise.all(this.#agents.map((agent) => agent.stop()));
	}

	/** Finishes the recording. Loads the application's source maps, which can take a moment. */
	async save(): Promise<void> {
		await this.stop();
		const scripts = [...(await this.#loadedScripts()), ...this.#dynamicScripts.list()];
		const sourceMaps = await Promise.all(scripts.map((script) => this.#sourceMaps.load(script)));
		for (const [id, { source, sourceMapUrl: _, ...script }] of scripts.entries()) {
			this.#writer.addScript({ ...script, id }, source, sourceMaps[id]);
		}
		this.#writer.close(this.#info());
	}

	/** Gives up. What is already on the disk is marked as incomplete, and has no scripts. */
	discard(): void {
		this.#isStopped = true;
		for (const agent of this.#agents) agent.close();
		this.#writer.close({ ...this.#info(), incomplete: true });
	}

	#info(): RecordingInfo {
		const agents = this.#agents.filter(({ isKnown }) => isKnown).map(({ info }) => info);
		return {
			version: 1,
			...this.#settings,
			url: this.#settings.url ?? agents[0]?.url ?? '',
			...(this.browser !== undefined && { browser: this.browser }),
			startedAt: this.#startedAt.toISOString(),
			durationMs: this.#durationMs,
			agents,
			incomplete: this.#isIncomplete,
			warnings: [...this.#warnings],
			...(this.#errors.size > 0 && { errors: [...this.#errors.values()] }),
			...(this.scenarioError !== undefined && { scenarioError: this.scenarioError }),
		};
	}

	/** The scripts that the browser asked for in this recording, with the addresses that they had in it. */
	async #loadedScripts(): Promise<ScriptWithSource[]> {
		const scripts = await this.#service.scripts();
		return scripts.flatMap((script) => {
			const request = this.#requests.get(script.baseId);
			if (!request) return [];
			const { source, url, inline, sourceMapUrl } = request;
			return { ...script, url: this.#toOriginalUrl(url), inline, source, sourceMapUrl };
		});
	}
}

/** What an agent's recorder needs from the recording. */
interface AgentCallbacks {
	write: (event: TraceEvent) => void;
	warn: (message: string) => void;
	reportError: (error: ControlMessage & { type: 'error' }) => void;
	addValue: (probe: number, value: string, steps: string[] | undefined) => void;
	reportIncomplete: (reason: string) => void;
	reportActivity: () => void;
	toOriginalUrl: (text: string) => string;
}

/** Ids of functions and probes that an agent gave to a script which it created itself. */
interface DynamicBlock {
	/** The first id in the agent. */
	start: number;
	end: number;
	/** What to add to get the id in the recording. */
	offset: number;
}

class AgentRecorder implements TraceConnection {
	readonly info: AgentInfo;
	/** False until the agent has introduced itself. */
	isKnown = false;
	readonly #send: (message: RecorderMessage) => void;
	readonly #dynamicScripts: DynamicScripts;
	readonly #callbacks: AgentCallbacks;
	readonly #decoder = new TraceDecoder();
	readonly #blocks: DynamicBlock[] = [];
	/** For each step of a loop, the values of an expression until then. */
	readonly #steps = new Map<number, string[]>();
	#isEnded = false;
	#onEnded: () => void = () => {};

	constructor(
		id: number,
		send: (message: RecorderMessage) => void,
		dynamicScripts: DynamicScripts,
		callbacks: AgentCallbacks,
	) {
		this.info = { id, kind: 'window', url: '', realms: [] };
		this.#send = send;
		this.#dynamicScripts = dynamicScripts;
		this.#callbacks = callbacks;
	}

	message(data: string | Uint8Array): void {
		if (this.#isEnded) return;
		try {
			if (typeof data === 'string') return this.#control(JSON.parse(data) as ControlMessage);
			this.#callbacks.reportActivity();
			for (const event of this.#decoder.decode(data)) this.#callbacks.write(this.#adapt(event));
		} catch (error) {
			// Any code in the page can send something here.
			this.#callbacks.reportIncomplete(`a message can't be read: ${(error as Error).message}`);
		}
	}

	close(): void {
		this.#isEnded = true;
		this.#onEnded();
	}

	/** Resolves when everything until now has arrived. Later messages are ignored. */
	async stop(): Promise<void> {
		if (this.#isEnded) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				this.#callbacks.reportIncomplete(`${this.info.kind} ${this.info.url} didn't send its last events`);
				this.close();
			}, FLUSH_TIMEOUT);
			this.#onEnded = () => {
				clearTimeout(timer);
				resolve();
			};
			this.#send({ type: 'flush', id: 1 });
		});
	}

	#control(message: ControlMessage): void {
		const { warn, reportIncomplete, reportActivity, toOriginalUrl } = this.#callbacks;
		switch (message.type) {
			case 'agent':
				this.info.kind = message.kind;
				this.info.url = toOriginalUrl(message.url);
				this.isKnown = true;
				reportActivity();
				break;
			case 'realm': {
				// An iframe can load another page into the same window.
				const realm = { id: message.id, kind: message.kind, url: toOriginalUrl(message.url) };
				const index = this.info.realms.findIndex(({ id }) => id === realm.id);
				if (index === -1) this.info.realms.push(realm);
				else this.info.realms[index] = realm;
				break;
			}
			case 'strings':
				this.#decoder.addStrings(message);
				break;
			case 'dynamic': {
				const { script, idCount } = this.#dynamicScripts.add(message, this.info.url);
				if (script.skipped !== undefined) {
					warn(`Code that ${this.info.url} created runs without instrumentation: ${script.skipped}`);
				}
				const start = message.baseId;
				this.#blocks.push({ start, end: start + idCount, offset: script.baseId - start });
				break;
			}
			case 'warning':
				warn(message.message);
				break;
			case 'error':
				this.#callbacks.reportError(message);
				break;
			case 'seen': {
				const { probe, step, after = 0 } = message;
				const value = toOriginalUrl(message.value);
				const steps = step === undefined ? undefined : [...(this.#steps.get(after) ?? []), value];
				if (step !== undefined && steps) this.#steps.set(step, steps);
				this.#callbacks.addValue(this.#toRecordingId(probe), value, steps);
				break;
			}
			case 'incomplete':
				reportIncomplete(message.reason);
				break;
			case 'flushed':
				this.close();
				break;
		}
	}

	#adapt(event: TraceEvent): TraceEvent {
		if (event.type === 'caught' && event.error) {
			return { type: 'caught', error: this.#callbacks.toOriginalUrl(event.error) };
		}
		return event.type === 'enter' ? { ...event, fn: this.#toRecordingId(event.fn) } : event;
	}

	/** Every agent counts the functions of its own code from the same number, but a recording has all of them. */
	#toRecordingId(id: number): number {
		if (id < DYNAMIC_BASE) return id;
		// The latest code is usually the one that runs.
		const block = this.#blocks.findLast(({ start, end }) => id >= start && id < end);
		return block ? id + block.offset : id;
	}
}

/** The scripts that pages created with `eval()` and similar. */
class DynamicScripts {
	/** The ones that have focused functions. */
	readonly probed: ProbedScript[] = [];
	readonly #values: boolean;
	readonly #focus: readonly string[] | undefined;
	readonly #scripts = new Map<string, DynamicScript>();
	#nextBaseId = DYNAMIC_BASE;

	constructor(values: boolean, focus: readonly string[] | undefined) {
		this.#values = values;
		this.#focus = focus;
	}

	list(): ScriptWithSource[] {
		return Array.from(this.#scripts.values(), ({ script }) => script);
	}

	/** Describes the functions of a script in the same way as the page did. */
	add({ kind, source, isInline, skipped }: ControlMessage & { type: 'dynamic' }, url: string): DynamicScript {
		const key = `${kind} ${source}`;
		const known = this.#scripts.get(key);
		if (known) return known;

		const baseId = this.#nextBaseId;
		const options = { kind, baseId, values: this.#values, focus: this.#focus };
		const { functions = [], probes = [] } =
			skipped === undefined ? instrument(source, parseWithMeriyah(source, kind), options) : {};
		if (probes.length > 0) this.probed.push({ baseId, functions, probes });
		const script = {
			id: 0,
			baseId,
			hash: hashText(source),
			kind,
			url,
			// It's in no file, so its lines count from its own start.
			...(isInline && { inline: { line: 1, column: 1 } }),
			functions,
			source,
			...(skipped !== undefined && { skipped }),
		};
		const idCount = Math.max(functions.length, probes.length);
		this.#nextBaseId += idCount;
		this.#scripts.set(key, { script, idCount });
		return { script, idCount };
	}
}

interface DynamicScript {
	script: ScriptWithSource;
	/** How many ids it has for functions and probes. */
	idCount: number;
}
