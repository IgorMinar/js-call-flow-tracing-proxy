import type { CauseKind, TraceEvent } from '../trace/types.ts';
import { Op, OP_LENGTH, type ControlMessage } from './protocol.ts';

/**
 * An expression of the function on top of the stack got a value. Only the recorder of a focused pass uses these events, so
 * they are in no recording.
 */
export interface SeenEvent {
	type: 'seen';
	probe: number;
	/** Undefined if the expression had too many different values. */
	value?: string;
	/** Id of the recorded function that the value is. */
	fn?: number;
}

/**
 * Turns the frames of one connection back into events.
 *
 * ```js
 * const decoder = new TraceDecoder();
 * socket.on('message', (data, isBinary) => {
 * 	if (isBinary) return events.push(...decoder.decode(data));
 * 	const message = JSON.parse(String(data));
 * 	if (message.type === 'strings') decoder.addStrings(message);
 * });
 * ```
 */
export class TraceDecoder {
	/** Strings by id. There's no id 0. */
	readonly #strings: string[] = [''];

	/** Adds the strings that later frames refer to. After a reconnect, the runtime sends all of them again. */
	addStrings({ first, values }: Pick<ControlMessage & { type: 'strings' }, 'first' | 'values'>): void {
		if (first < 1 || first > this.#strings.length) throw new Error(`Strings before number ${first} are missing`);
		for (const [index, value] of values.entries()) this.#strings[first + index] = value;
	}

	/**
	 * Decodes a binary frame. Each frame contains complete events.
	 *
	 * @throws When the frame isn't valid. The recording is incomplete then.
	 */
	decode(frame: Uint8Array): (TraceEvent | SeenEvent)[] {
		if (frame.byteLength % 4 !== 0) throw new Error(`A frame of ${frame.byteLength} bytes isn't a list of integers`);
		// A buffer from a socket can start anywhere in a larger one, but an Int32Array can't, so make a copy.
		const { buffer, byteOffset, byteLength } = frame.byteOffset % 4 === 0 ? frame : new Uint8Array(frame);
		const integers = new Int32Array(buffer, byteOffset, byteLength / 4);
		const events: (TraceEvent | SeenEvent)[] = [];
		let position = 0;
		while (position < integers.length) {
			const op = integers[position]!;
			const end = position + 1 + (OP_LENGTH[op] ?? 0);
			if (op < 1 || op >= OP_LENGTH.length) throw new Error(`Unknown event ${op}`);
			if (end > integers.length) throw new Error('The last event of a frame is cut off');
			events.push(this.#decodeEvent(op, integers, position + 1));
			position = end;
		}
		return events;
	}

	/** @param position Where the operands start. */
	#decodeEvent(op: number, integers: Int32Array, position: number): TraceEvent | SeenEvent {
		const first = integers[position]!;
		const second = integers[position + 1]!;
		switch (op) {
			case Op.Enter:
				return { type: 'enter', fn: first };
			case Op.EnterAsync:
				return { type: 'enter', fn: first, activation: second };
			case Op.Exit:
				return { type: 'exit' };
			case Op.ExitValue:
				return { type: 'exit', value: this.#string(first) };
			case Op.ExitAsync:
				return { type: 'exit', activation: first };
			case Op.ExitAsyncValue:
				return { type: 'exit', activation: first, value: this.#string(second) };
			case Op.Caught:
				return { type: 'caught', ...(first !== 0 && { error: this.#string(first) }) };
			case Op.Suspend:
				return { type: 'suspend', activation: first };
			case Op.Resume:
				return { type: 'resume', activation: first };
			case Op.Register:
				return { type: 'register', reg: first, kind: this.#string(second) as CauseKind };
			case Op.Cancel:
				return { type: 'cancel', reg: first };
			case Op.Turn: {
				const label = integers[position + 5]!;
				return {
					type: 'turn',
					kind: this.#string(first) as CauseKind,
					reg: second,
					realm: integers[position + 2]!,
					task: integers[position + 3]!,
					time: integers[position + 4]!,
					...(label !== 0 && { label: this.#string(label) }),
				};
			}
			case Op.Late:
				return { type: 'late', reg: first };
			case Op.Seen: {
				const fn = integers[position + 2]!;
				const value = second === 0 ? {} : { value: this.#string(second) };
				return { type: 'seen', probe: first, ...value, ...(fn !== 0 && { fn }) };
			}
			case Op.TurnEnd:
				return { type: 'turn-end' };
			default:
				return { type: 'repeat', count: first };
		}
	}

	#string(id: number): string {
		const text = id > 0 ? this.#strings[id] : undefined;
		if (text === undefined) throw new Error(`Unknown string ${id}`);
		return text;
	}
}
