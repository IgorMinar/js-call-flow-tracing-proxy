import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** What a command can use of the process. */
export interface Terminal {
	/** For results. */
	stdout: Writable;
	/** For progress and warnings, so that they don't get into a file with the results. */
	stderr: Writable;
	/** Aborted by Ctrl+C, and when the system asks the process to end. The reason is then an `Interruption`. */
	signal: AbortSignal;
}

/** Says that the user or the system wants a command to end. */
export class Interruption extends Error {
	readonly exitCode: number;

	constructor(exitCode: number) {
		super('Canceled');
		this.exitCode = exitCode;
	}
}

/** Longer lines are hard to read, even if the terminal has the space. */
const MAX_WIDTH = 100;

/** How long the lines of a text for people can be. Only terminals have a width. Files and pipes don't. */
export function widthOf(stream: Writable & { columns?: number }): number {
	return Math.min(stream.columns || MAX_WIDTH, MAX_WIDTH);
}

const CHUNK_SIZE = 64 * 1024;

/** Writes lines as fast as the reader takes them, because all of them together may not fit into memory. */
export async function writeLines(stream: Writable, lines: Iterable<string>): Promise<void> {
	await pipeline(Readable.from(chunksOf(lines)), stream, { end: false });
}

function* chunksOf(lines: Iterable<string>): Generator<string> {
	let chunk = '';
	for (const line of lines) {
		chunk += `${line}\n`;
		if (chunk.length < CHUNK_SIZE) continue;
		yield chunk;
		chunk = '';
	}
	if (chunk) yield chunk;
}
