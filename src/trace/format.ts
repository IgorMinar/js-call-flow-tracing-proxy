/**
 * The text format of `trace.txt`: the events of all agents, one per line, so that `grep`, `less` and `zstd` work on it.
 *
 *     trace 1                 always the first line: the name and the version of the format
 *     @2                      the following events belong to agent 2
 *     T timeout 31 0 12 183.5 a turn starts: kind, registration, realm, task, time in ms, and an optional label
 *     >17                     enter function 17
 *     >17~4                   enter function 17 as activation 4
 *     <                       exit
 *     <~4                     exit of activation 4
 *     <=string                exit with a value, also `<~4=string`
 *     !                       control reached a catch block, with the error if it's known: `!TypeError: x is null`
 *     |4                      activation 4 is suspended
 *     ^4                      activation 4 is resumed
 *     +31 timeout             registration 31, of kind `timeout`
 *     -31                     registration 31 is cancelled
 *     ?31                     the event of registration 31, a listener, had already happened when it was added
 *     *11                     the previous call happened 11 more times
 *     .                       the turn ends
 *
 * For example, `grep -c '^>17\b' trace.txt` counts the calls of function 17.
 *
 * The file is UTF-8. In kinds, labels and values, `\\` is a backslash, `\n` a line feed, `\r` a carriage return and
 * `\uXXXX` any other control character or an unpaired surrogate. In kinds, `\s` is a space, because a space ends them.
 */

import type { CauseKind, TraceEvent } from './types.ts';

const HEADER = 'trace 1';

/** Text is passed on in pieces of about this size. */
const CHUNK_LENGTH = 64 * 1024;

/** Turns events into text, and passes it on in chunks. Call `flush()` after the last event. */
export class TraceWriter {
	#output: (text: string) => void;
	#pending: string = `${HEADER}\n`;
	#agent: number = -1;

	constructor(output: (text: string) => void) {
		this.#output = output;
	}

	write(agent: number, event: TraceEvent): void {
		if (agent !== this.#agent) {
			this.#agent = agent;
			this.#pending += `@${agent}\n`;
		}
		this.#pending += `${formatEvent(event)}\n`;
		if (this.#pending.length >= CHUNK_LENGTH) this.flush();
	}

	flush(): void {
		if (this.#pending === '') return;
		this.#output(this.#pending);
		this.#pending = '';
	}
}

function formatEvent(event: TraceEvent): string {
	switch (event.type) {
		case 'enter':
			return event.activation === undefined ? `>${event.fn}` : `>${event.fn}~${event.activation}`;
		case 'exit': {
			const activation = event.activation === undefined ? '' : `~${event.activation}`;
			const value = event.value === undefined ? '' : `=${escapeText(event.value)}`;
			return `<${activation}${value}`;
		}
		case 'caught':
			return `!${escapeText(event.error ?? '')}`;
		case 'suspend':
			return `|${event.activation}`;
		case 'resume':
			return `^${event.activation}`;
		case 'register':
			return `+${event.reg} ${escapeWord(event.kind)}`;
		case 'cancel':
			return `-${event.reg}`;
		case 'late':
			return `?${event.reg}`;
		case 'turn': {
			const label = event.label === undefined ? '' : ` ${escapeText(event.label)}`;
			return `T ${escapeWord(event.kind)} ${event.reg} ${event.realm} ${event.task} ${event.time}${label}`;
		}
		case 'turn-end':
			return '.';
		case 'repeat':
			return `*${event.count}`;
	}
}

const LINE_FEED = 10;
const AGENT = '@'.charCodeAt(0);
const ENTER = '>'.charCodeAt(0);
const EXIT = '<'.charCodeAt(0);
const CAUGHT = '!'.charCodeAt(0);
const SUSPEND = '|'.charCodeAt(0);
const RESUME = '^'.charCodeAt(0);
const REGISTER = '+'.charCodeAt(0);
const CANCEL = '-'.charCodeAt(0);
const LATE = '?'.charCodeAt(0);
const TURN = 'T'.charCodeAt(0);
const TURN_END = '.'.charCodeAt(0);
const REPEAT = '*'.charCodeAt(0);
const TILDE = '~'.charCodeAt(0);
const EQUALS = '='.charCodeAt(0);

/**
 * Reads the events of one agent from the chunks of a trace. The chunks can end anywhere.
 *
 * A last line without a line feed is left out: the recorder was stopped while it wrote that line. Errors start with
 * `name`, for example the path of the file.
 */
export function* readEvents(
	chunks: Iterable<Uint8Array>,
	agent: number,
	name: string = 'the trace',
): Generator<TraceEvent, void, undefined> {
	const kinds = new Map<string, CauseKind>();
	let rest: Buffer = Buffer.alloc(0);
	let line = 0;
	let selected = false;

	try {
		for (const chunk of chunks) {
			const bytes = rest.length === 0 ? toBuffer(chunk) : Buffer.concat([rest, chunk]);
			let start = 0;
			for (let end = bytes.indexOf(LINE_FEED); end !== -1; end = bytes.indexOf(LINE_FEED, start)) {
				line++;
				if (line === 1) {
					const header = bytes.toString('utf8', start, end);
					if (header !== HEADER) throw new Error(`Not a trace, or an unsupported version: expected "${HEADER}"`);
				} else if (bytes[start] === AGENT) {
					selected = parseNumber(bytes, start + 1, end, line) === agent;
				} else if (selected) {
					yield parseEvent(bytes, start, end, line, kinds);
				}
				start = end + 1;
			}
			rest = bytes.subarray(start);
		}
	} catch (error) {
		throw new Error(`Can't read ${name}`, { cause: error });
	}
}

function toBuffer(bytes: Uint8Array): Buffer {
	return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function parseEvent(
	bytes: Buffer,
	start: number,
	end: number,
	line: number,
	kinds: Map<string, CauseKind>,
): TraceEvent {
	const operand = start + 1;
	switch (bytes[start]) {
		case ENTER: {
			const tilde = findByte(bytes, TILDE, operand, end);
			const fn = parseNumber(bytes, operand, tilde, line);
			if (tilde === end) return { type: 'enter', fn };
			return { type: 'enter', fn, activation: parseNumber(bytes, tilde + 1, end, line) };
		}
		case EXIT: {
			if (operand === end) return { type: 'exit' };
			const equals = findByte(bytes, EQUALS, operand, end);
			const event: TraceEvent = { type: 'exit' };
			if (equals > operand) {
				if (bytes[operand] !== TILDE) throw invalidLine(bytes, start, end, line);
				event.activation = parseNumber(bytes, operand + 1, equals, line);
			}
			if (equals < end) event.value = unescapeText(bytes.toString('utf8', equals + 1, end));
			return event;
		}
		case CAUGHT:
			return { type: 'caught', ...(end > operand && { error: unescapeText(bytes.toString('utf8', operand, end)) }) };
		case SUSPEND:
			return { type: 'suspend', activation: parseNumber(bytes, operand, end, line) };
		case RESUME:
			return { type: 'resume', activation: parseNumber(bytes, operand, end, line) };
		case REGISTER: {
			const [reg, kind] = bytes.toString('utf8', operand, end).split(' ');
			if (reg === undefined || kind === undefined) throw invalidLine(bytes, start, end, line);
			return { type: 'register', reg: toNumber(reg, line), kind: toKind(kind, kinds) };
		}
		case CANCEL:
			return { type: 'cancel', reg: parseNumber(bytes, operand, end, line) };
		case LATE:
			return { type: 'late', reg: parseNumber(bytes, operand, end, line) };
		case TURN: {
			const fields = /^T (\S+) (\d+) (\d+) (\d+) (\S+)(?: (.*))?$/su.exec(bytes.toString('utf8', start, end));
			if (!fields) throw invalidLine(bytes, start, end, line);
			const [, kind = '', reg, realm, task, time = '', label] = fields;
			const event: TraceEvent = {
				type: 'turn',
				kind: toKind(kind, kinds),
				reg: Number(reg),
				realm: Number(realm),
				task: Number(task),
				time: toNumber(time, line),
			};
			if (label !== undefined) event.label = unescapeText(label);
			return event;
		}
		case TURN_END:
			return { type: 'turn-end' };
		case REPEAT:
			return { type: 'repeat', count: parseNumber(bytes, operand, end, line) };
		default:
			throw invalidLine(bytes, start, end, line);
	}
}

/** The position of `byte`, or `end` when it isn't there. */
function findByte(bytes: Buffer, byte: number, start: number, end: number): number {
	let position = start;
	while (position < end && bytes[position] !== byte) position++;
	return position;
}

/** Reads a decimal integer without creating a string, because most lines are nothing but a number. */
function parseNumber(bytes: Buffer, start: number, end: number, line: number): number {
	let value = 0;
	for (let position = start; position < end; position++) {
		const digit = bytes[position]! - 48;
		if (digit < 0 || digit > 9) throw invalidLine(bytes, start, end, line);
		value = value * 10 + digit;
	}
	if (start === end) throw invalidLine(bytes, start, end, line);
	return value;
}

function toNumber(text: string, line: number): number {
	const value = Number(text);
	if (!Number.isFinite(value)) throw new Error(`Invalid number in line ${line} of the trace: ${JSON.stringify(text)}`);
	return value;
}

/** There are few kinds and many turns, so each kind is unescaped once. */
function toKind(text: string, kinds: Map<string, CauseKind>): CauseKind {
	let kind = kinds.get(text);
	if (kind === undefined) {
		kind = unescapeText(text) as CauseKind;
		kinds.set(text, kind);
	}
	return kind;
}

function invalidLine(bytes: Buffer, start: number, end: number, line: number): Error {
	const text = bytes.toString('utf8', start, Math.min(end, start + 80));
	return new Error(`Invalid line ${line} in the trace: ${JSON.stringify(text)}`);
}

/** Matches what can't be written as it is: backslashes, control characters and unpaired surrogates. */
const UNSAFE = /[\\\p{Cc}\p{Cs}]/gu;

function escapeText(text: string): string {
	return text.replace(UNSAFE, (character) => {
		if (character === '\\') return '\\\\';
		if (character === '\n') return '\\n';
		if (character === '\r') return '\\r';
		return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
	});
}

function escapeWord(text: string): string {
	return escapeText(text).replaceAll(/\s/gu, (space) =>
		space === ' ' ? '\\s' : `\\u${space.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);
}

function unescapeText(text: string): string {
	if (!text.includes('\\')) return text;
	return text.replace(/\\(?:u([0-9a-f]{4})|(.))/gsu, (_, code: string | undefined, character: string) => {
		if (code !== undefined) return String.fromCharCode(Number.parseInt(code, 16));
		if (character === 'n') return '\n';
		if (character === 'r') return '\r';
		return character === 's' ? ' ' : character;
	});
}
