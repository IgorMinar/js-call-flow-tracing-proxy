import { Op, OP_LENGTH, type ControlMessage } from '../protocol.ts';
import { append, mapGet, mapSet } from './intrinsics.ts';

/** Size of the event buffer, in integers. */
const CAPACITY = 1 << 16;
/** Send the buffer when it's longer than this. The rest is enough space for the longest event. */
const FLUSH_AT: number = CAPACITY - 1 - Math.max(...OP_LENGTH);
/** Calls can't be nested this deeply, because the browser's stack is smaller. */
const MAX_DEPTH = 1 << 18;

/**
 * Indexes in `cells`. The hooks of all realms of an agent share these numbers. They are in a typed array, because
 * browsers optimize that better than a function that belongs to another realm.
 */
export const LENGTH = 0;
/** Number of frames on the stack. */
export const DEPTH = 1;
/** While the depth has this value, the next event has to write the start of a turn first. -1 for never. */
export const EDGE = 2;
/** When the stack gets back to this depth, what a hook started on an empty stack is over. -1 for never. */
export const IMPLICIT = 3;

/** What `frames` contains at each depth. A positive number is the activation of an async function or a generator. */
export const CALL = 0;
/** A turn that is in the log. */
export const TURN = -1;
/** A turn that isn't in the log yet. */
export const PENDING_TURN = -2;

/** The part of the connection that the log uses. */
export interface Delivery {
	readonly sendMessage: (message: ControlMessage) => void;
	sendEvents(buffer: ArrayBuffer, length: number): void;
	isCongested(): boolean;
}

/** The events that weren't sent yet, and the stack that they describe. */
export interface EventLog {
	readonly cells: Int32Array;
	readonly events: Int32Array;
	/** What is on the stack, by depth. */
	readonly frames: Int32Array;
	/** Makes sure that there's space for one more event, and returns its position. */
	readonly reserve: () => number;
	/** Returns the number of a string that events refer to. */
	stringId(text: string): number;
	/** Queues a message in front of the events that aren't sent yet. */
	announce(message: ControlMessage): void;
	flush(): void;
	/** Called when the stack is empty. After events were dropped, the ones that follow make sense again from here on. */
	restart(): void;
	/** Calls a function without recording anything, for code of the runtime that calls into code of the page. */
	quietly<T>(callback: () => T): T;
}

/** Creates an empty log for an agent. */
export function createEventLog(delivery: Delivery): EventLog {
	const buffer = new ArrayBuffer(CAPACITY * 4);
	const events = new Int32Array(buffer);
	const frames = new Int32Array(MAX_DEPTH);
	const cells = new Int32Array([0, 0, 0, -1]);

	const stringIds = new Map<string, number>();
	const strings: string[] = [];
	let sentStrings = 0;
	let isDropping = false;
	/** The frames that were on the stack at the end of the last batch. */
	const sentFrames = new Int32Array(MAX_DEPTH);
	let sentDepth = 0;
	/** While recording is paused, the length to go back to. */
	let quietLength = -1;

	function flush(): void {
		if (quietLength >= 0) {
			cells[LENGTH] = quietLength;
			return;
		}
		const length = cells[LENGTH]!;
		cells[LENGTH] = 0;
		if (length === 0 || isDropping) return;
		if (delivery.isCongested()) return drop('The recorder is too slow, or the connection to it failed');
		sentDepth = cells[DEPTH]!;
		for (let depth = 0; depth < sentDepth; depth++) sentFrames[depth] = frames[depth]!;
		if (sentStrings < strings.length) {
			delivery.sendMessage({ type: 'strings', first: sentStrings + 1, values: stringsFrom(sentStrings) });
			sentStrings = strings.length;
		}
		delivery.sendEvents(buffer, length);
	}

	function stringsFrom(index: number): string[] {
		const values: string[] = [];
		for (let i = index; i < strings.length; i++) append(values, strings[i]!);
		return values;
	}

	function drop(reason: string): void {
		cells[LENGTH] = 0;
		if (isDropping) return;
		isDropping = true;
		delivery.sendMessage({ type: 'incomplete', reason });
	}

	/** The recorder never got the end of the frames that were on the stack when events were dropped. */
	function closeSentFrames(): void {
		// Flushing changes `sentDepth`.
		for (let depth = sentDepth - 1; depth >= 0; depth--) {
			const frame = sentFrames[depth]!;
			if (frame === PENDING_TURN) continue;
			if (cells[LENGTH]! > FLUSH_AT) flush();
			const position = cells[LENGTH]!;
			events[position] = frame === CALL ? Op.Exit : frame === TURN ? Op.TurnEnd : Op.Suspend;
			events[position + 1] = frame;
			cells[LENGTH] = position + (frame > 0 ? 2 : 1);
		}
		sentDepth = 0;
	}

	return {
		cells,
		events,
		frames,
		reserve() {
			if (cells[LENGTH]! > FLUSH_AT) flush();
			return cells[LENGTH]!;
		},
		stringId(text) {
			let id = mapGet(stringIds, text);
			if (id === undefined) {
				append(strings, text);
				id = strings.length;
				mapSet(stringIds, text, id);
			}
			return id;
		},
		announce: delivery.sendMessage,
		flush,
		restart() {
			if (!isDropping || delivery.isCongested()) return;
			isDropping = false;
			cells[LENGTH] = 0;
			closeSentFrames();
		},
		quietly(callback) {
			if (quietLength >= 0) return callback();
			if (cells[LENGTH]! > FLUSH_AT) flush();
			const length = cells[LENGTH]!;
			const depth = cells[DEPTH]!;
			const edge = cells[EDGE]!;
			const implicit = cells[IMPLICIT]!;
			quietLength = length;
			// Nothing in here starts a turn.
			cells[EDGE] = -1;
			try {
				return callback();
			} finally {
				quietLength = -1;
				cells[LENGTH] = length;
				cells[DEPTH] = depth;
				cells[EDGE] = edge;
				cells[IMPLICIT] = implicit;
			}
		},
	};
}
