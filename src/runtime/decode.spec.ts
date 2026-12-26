import { describe, expect, it } from 'vitest';
import { TraceDecoder } from './decode.ts';
import { Op, OP_LENGTH } from './protocol.ts';

function frame(...integers: number[]): Uint8Array {
	return new Uint8Array(Int32Array.from(integers).buffer);
}

function createDecoder(...strings: string[]): TraceDecoder {
	const decoder = new TraceDecoder();
	decoder.addStrings({ first: 1, values: strings });
	return decoder;
}

describe('TraceDecoder', () => {
	it('decodes every kind of event', () => {
		const decoder = createDecoder('timeout', 'button#save', 'number#5', 'TypeError: x');
		const events = decoder.decode(
			frame(
				Op.Enter,
				7,
				Op.EnterAsync,
				8,
				1,
				Op.Suspend,
				1,
				Op.Resume,
				1,
				Op.ExitAsync,
				1,
				Op.ExitAsyncValue,
				1,
				3,
				Op.Caught,
				4,
				Op.Caught,
				0,
				Op.Register,
				4,
				1,
				Op.Late,
				4,
				Op.Cancel,
				4,
				Op.Exit,
				Op.ExitValue,
				3,
				Op.Turn,
				1,
				4,
				0,
				12,
				345,
				2,
				Op.TurnEnd,
				Op.Turn,
				1,
				0,
				1,
				13,
				346,
				0,
				Op.Repeat,
				9,
				Op.Seen,
				21,
				3,
				0,
				Op.Seen,
				21,
				0,
				7,
			),
		);
		expect(events).toEqual([
			{ type: 'enter', fn: 7 },
			{ type: 'enter', fn: 8, activation: 1 },
			{ type: 'suspend', activation: 1 },
			{ type: 'resume', activation: 1 },
			{ type: 'exit', activation: 1 },
			{ type: 'exit', activation: 1, value: 'number#5' },
			{ type: 'caught', error: 'TypeError: x' },
			{ type: 'caught' },
			{ type: 'register', reg: 4, kind: 'timeout' },
			{ type: 'late', reg: 4 },
			{ type: 'cancel', reg: 4 },
			{ type: 'exit' },
			{ type: 'exit', value: 'number#5' },
			{ type: 'turn', kind: 'timeout', reg: 4, realm: 0, task: 12, time: 345, label: 'button#save' },
			{ type: 'turn-end' },
			{ type: 'turn', kind: 'timeout', reg: 0, realm: 1, task: 13, time: 346 },
			{ type: 'repeat', count: 9 },
			{ type: 'seen', probe: 21, value: 'number#5' },
			{ type: 'seen', probe: 21, fn: 7 },
		]);
		expect(Object.keys(Op)).toHaveLength(OP_LENGTH.length - 1);
	});

	it('accepts a buffer that starts anywhere in a larger one, like the ones from a socket', () => {
		const data = Buffer.concat([Buffer.from([1]), frame(Op.Enter, 5)]).subarray(1);
		expect(data.byteOffset % 4).not.toBe(0);
		expect(new TraceDecoder().decode(data)).toEqual([{ type: 'enter', fn: 5 }]);
	});

	it('uses strings that were added later', () => {
		const decoder = createDecoder('timeout');
		decoder.addStrings({ first: 2, values: ['raf'] });
		expect(decoder.decode(frame(Op.Register, 1, 2))).toEqual([{ type: 'register', reg: 1, kind: 'raf' }]);
	});

	it.each([
		['part of an integer', new Uint8Array(3)],
		['an unknown event', frame(99)],
		['a negative event', frame(-1)],
		['an event without all of its operands', frame(Op.Exit, Op.Register, 1)],
		['an unknown string', frame(Op.Register, 1, 2)],
		['the string 0', frame(Op.Register, 1, 0)],
	])('refuses %s', (_description, data) => {
		expect(() => createDecoder('timeout').decode(data)).toThrow(Error);
	});

	it('refuses strings with a gap before them', () => {
		expect(() => new TraceDecoder().addStrings({ first: 2, values: ['raf'] })).toThrow('missing');
	});
});
