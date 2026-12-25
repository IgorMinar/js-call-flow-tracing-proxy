/** Writes and reads the folder of a recording. `types.ts` describes its files. */

import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { readEvents, TraceWriter } from './format.ts';
import type { Recording, RecordingInfo, ScriptRecord, TraceEvent } from './types.ts';
import { checkRecordingInfo, checkScripts } from './validation.ts';

const INFO_FILE = 'recording.json';
const SCRIPTS_FILE = 'scripts.json';
const TRACE_FILE = 'trace.txt';
const SOURCES_FOLDER = 'sources';

const READ_SIZE = 256 * 1024;

/** An application that never stops must not fill the disk. Nobody can compare more than that, either. */
const MAX_TRACE_SIZE = 2 * 1024 ** 3;

/** Recordings contain source code and addresses, so other users of the computer can't read them. */
const PRIVATE_FILE = 0o600;
const PRIVATE_FOLDER = 0o700;

/**
 * Writes a recording while it's being made. Events go to the disk in chunks, so a recording can be larger than the
 * memory.
 *
 * ```ts
 * const writer = new RecordingWriter('recordings/a-1', info);
 * writer.addScript(script, source);
 * writer.write(0, { type: 'enter', fn: 17 });
 * writer.close({ ...info, durationMs: 1200, incomplete: false });
 * ```
 *
 * Until `close()` is called, the folder says that the recording is incomplete.
 */
export class RecordingWriter {
	readonly folder: string;
	#info: RecordingInfo;
	#scripts: ScriptRecord[] = [];
	#sources: Set<string> = new Set();
	#file: number;
	#trace: TraceWriter;
	#remainingSize: number;
	#isClosed: boolean = false;

	/** Creates the folder. Throws if it already has a recording. */
	constructor(folder: string, info: RecordingInfo, maxSize: number = MAX_TRACE_SIZE) {
		this.folder = folder;
		this.#info = info;
		this.#remainingSize = maxSize;
		mkdirSync(join(folder, SOURCES_FOLDER), { recursive: true, mode: PRIVATE_FOLDER });
		// `wx` fails if the file exists, so a recording is never overwritten.
		this.#file = openSync(join(folder, TRACE_FILE), 'wx', PRIVATE_FILE);
		this.#trace = new TraceWriter((text) => (this.#remainingSize -= writeText(this.#file, text)));
		this.#writeInfo({ ...info, incomplete: true });
	}

	/** True when the events take so much space that later ones are left out. */
	get isFull(): boolean {
		return this.#remainingSize <= 0;
	}

	/** Adds an event of an agent, in the order in which the agent sent them. */
	write(agent: number, event: TraceEvent): void {
		if (!this.isFull) this.#trace.write(agent, event);
	}

	/** Adds a script with its original source text, and the source map if the application has one. */
	addScript(script: ScriptRecord, source?: string, sourceMap?: string): void {
		this.#scripts.push(script);
		if (source !== undefined) this.#writeSource(script.hash, 'js', source);
		if (sourceMap !== undefined) this.#writeSource(script.hash, 'map', sourceMap);
	}

	/** Finishes the recording. `info` replaces what the constructor got, because some of it is only known now. */
	close(info: RecordingInfo = this.#info): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		try {
			this.#trace.flush();
		} finally {
			closeSync(this.#file);
		}
		// The info is last, because it says that everything else is there.
		writeFile(join(this.folder, SCRIPTS_FILE), JSON.stringify(this.#scripts));
		this.#writeInfo(info);
	}

	#writeInfo(info: RecordingInfo): void {
		writeFile(join(this.folder, INFO_FILE), `${JSON.stringify(info, undefined, '\t')}\n`);
	}

	/** The same script can run several times, for example in several iframes. */
	#writeSource(hash: string, extension: 'js' | 'map', content: string): void {
		const file = sourceFile(this.folder, hash, extension);
		if (file === undefined) throw new Error(`Invalid script hash: ${JSON.stringify(hash)}`);
		if (this.#sources.has(file)) return;
		this.#sources.add(file);
		writeFileSync(file, content, { mode: PRIVATE_FILE });
	}
}

/** Writes a recording that is already in memory. */
export function writeRecording(folder: string, recording: Recording): void {
	const writer = new RecordingWriter(folder, recording.info);
	try {
		for (const script of recording.scripts) {
			writer.addScript(script, recording.readSource(script.hash), recording.readSourceMap(script.hash));
		}
		for (const { agent, events } of recording.agents) {
			for (const event of events) writer.write(agent.id, event);
		}
	} catch (error) {
		writer.close({ ...recording.info, incomplete: true });
		throw error;
	}
	writer.close();
}

/**
 * Reads a recording. The events are read from the disk each time someone iterates over them.
 *
 * ```ts
 * const recording = readRecording('recordings/a-1');
 * for (const event of recording.agents[0].events) console.log(event);
 * ```
 */
export function readRecording(folder: string): Recording {
	const info = readJson(folder, INFO_FILE, checkRecordingInfo);
	if (!existsSync(join(folder, SCRIPTS_FILE))) {
		throw new Error(`The recording in ${folder} was never finished: ${SCRIPTS_FILE} is missing`);
	}
	const scripts = readJson(folder, SCRIPTS_FILE, checkScripts);
	return {
		info,
		scripts,
		agents: info.agents.map((agent) => ({
			agent,
			events: { [Symbol.iterator]: () => readAgent(join(folder, TRACE_FILE), agent.id) },
		})),
		readSource: (hash) => readSource(folder, hash, 'js'),
		readSourceMap: (hash) => readSource(folder, hash, 'map'),
	};
}

/** Lists the recordings in a folder: the folder itself if it's a recording, or else its subfolders that are, by name. */
export function findRecordings(folder: string): string[] {
	const isRecording = (path: string): boolean => existsSync(join(path, INFO_FILE));
	if (isRecording(folder)) return [folder];
	return readdirSync(folder, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(folder, entry.name))
		.filter(isRecording)
		.sort(new Intl.Collator('en', { numeric: true }).compare);
}

/** Returns the number of bytes. */
function writeText(file: number, text: string): number {
	const bytes = Buffer.from(text);
	for (let written = 0; written < bytes.length;) written += writeSync(file, bytes, written);
	return bytes.length;
}

/** Replaces the file in one step, so that nobody reads half of it. */
function writeFile(path: string, content: string): void {
	const temporary = `${path}.tmp`;
	writeFileSync(temporary, content, { mode: PRIVATE_FILE });
	renameSync(temporary, path);
}

function readJson<Content>(folder: string, name: string, check: (value: unknown) => asserts value is Content): Content {
	const path = join(folder, name);
	try {
		assertFile(path);
		const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
		check(value);
		return value;
	} catch (error) {
		throw new Error(`Can't read ${path}`, { cause: error });
	}
}

/** A link could lead to any file on this computer, whose content would then be in a report that someone shares. */
function assertFile(path: string): void {
	if (!lstatSync(path).isFile()) throw new Error(`${path} is not a regular file`);
}

/** Leaves explaining what is wrong to `readEvents()`, because a second generator around it would take a third longer. */
function readAgent(path: string, agent: number): Generator<TraceEvent, void, undefined> {
	return readEvents(readChunks(path), agent, path);
}

function* readChunks(path: string): Generator<Uint8Array, void, undefined> {
	assertFile(path);
	const file = openSync(path, 'r');
	try {
		for (;;) {
			const chunk = Buffer.allocUnsafe(READ_SIZE);
			const length = readSync(file, chunk);
			if (length === 0) return;
			yield chunk.subarray(0, length);
		}
	} finally {
		closeSync(file);
	}
}

function readSource(folder: string, hash: string, extension: 'js' | 'map'): string | undefined {
	const file = sourceFile(folder, hash, extension);
	if (file === undefined || !existsSync(file)) return undefined;
	assertFile(file);
	return readFileSync(file, 'utf8');
}

/** Recordings can come from somebody else, so a hash must not lead out of the folder. */
function sourceFile(folder: string, hash: string, extension: 'js' | 'map'): string | undefined {
	return /^[\w-]+$/.test(hash) ? join(folder, SOURCES_FOLDER, `${hash}.${extension}`) : undefined;
}
