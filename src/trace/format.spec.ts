import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { readEvents, TraceWriter } from './format.ts';
import { lines } from './testing/lines.ts';
import type { CauseKind, TraceEvent } from './types.ts';

function writeEvents(events: [agent: number, event: TraceEvent][]): string {
	let text = '';
	const writer = new TraceWriter((chunk) => (text += chunk));
	for (const [agent, event] of events) writer.write(agent, event);
	writer.flush();
	return text;
}

function read(text: string, agent: number = 0): TraceEvent[] {
	return [...readEvents([Buffer.from(text)], agent)];
}

const number = fc.nat();
/** Includes control characters, unpaired surrogates and everything that has a meaning in the format. */
const text = fc.oneof(
	fc.string({ unit: 'binary' }),
	fc.string({ unit: fc.constantFrom('\\', '\n', '\r', ' ', '=', '~', 's', 'u', 'n', '\u2028', '\ud800', '\t') }),
);
const kind = text.filter((value) => value !== '').map((value) => `on:${value}` as CauseKind);
const event: fc.Arbitrary<TraceEvent> = fc.oneof(
	fc.record({ type: fc.constant('enter'), fn: number, activation: number }, { requiredKeys: ['type', 'fn'] }),
	fc.record({ type: fc.constant('exit'), activation: number, value: text }, { requiredKeys: ['type'] }),
	fc.record({ type: fc.constantFrom('suspend', 'resume'), activation: number }),
	fc.record({ type: fc.constant('register'), reg: number, kind }),
	fc.record({ type: fc.constantFrom('cancel', 'late'), reg: number }),
	fc.record({ type: fc.constant('caught'), error: text.filter(Boolean) }, { requiredKeys: ['type'] }),
	fc.record({ type: fc.constant('turn-end') }),
	fc.record({ type: fc.constant('repeat'), count: number }),
	fc.record(
		{
			type: fc.constant('turn'),
			kind,
			reg: number,
			realm: number,
			task: number,
			time: fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }),
			label: text,
		},
		{ requiredKeys: ['type', 'kind', 'reg', 'realm', 'task', 'time'] },
	),
) as fc.Arbitrary<TraceEvent>;

describe('trace format', () => {
	it('has one short line for each event', () => {
		const events: TraceEvent[] = [
			{ type: 'turn', kind: 'timeout', reg: 31, realm: 0, task: 12, time: 183.5 },
			{ type: 'enter', fn: 17, activation: 4 },
			{ type: 'register', reg: 32, kind: 'on:click' },
			{ type: 'cancel', reg: 32 },
			{ type: 'enter', fn: 18 },
			{ type: 'exit', value: 'string' },
			{ type: 'repeat', count: 11 },
			{ type: 'caught' },
			{ type: 'caught', error: 'TypeError: x is null' },
			{ type: 'suspend', activation: 4 },
			{ type: 'turn-end' },
			{ type: 'resume', activation: 4 },
			{ type: 'exit', activation: 4 },
			{ type: 'turn', kind: 'event:click', reg: 0, realm: 1, task: 13, time: 200, label: 'button#buy' },
			{ type: 'turn-end' },
		];
		expect(writeEvents(events.map((event) => [2, event]))).toBe(
			`${lines`
				trace 1
				@2
				T timeout 31 0 12 183.5
				>17~4
				+32 on:click
				-32
				>18
				<=string
				*11
				!
				!TypeError: x is null
				|4
				.
				^4
				<~4
				T event:click 0 1 13 200 button#buy
				.
			`}\n`,
		);
	});

	it('gives back the same events, wherever the chunks end', () => {
		const events = fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), event), { maxLength: 40 });
		fc.assert(
			fc.property(events, fc.array(fc.nat(), { maxLength: 8 }), (written, cuts) => {
				const bytes = Buffer.from(writeEvents(written));
				const ends = [...cuts.map((cut) => cut % (bytes.length + 1)), bytes.length].sort((a, b) => a - b);
				const chunks = ends.map((end, index) => bytes.subarray(ends[index - 1] ?? 0, end));
				for (const agent of [0, 1, 2]) {
					const expected = written.filter(([id]) => id === agent).map(([, event]) => event);
					expect([...readEvents(chunks, agent)]).toEqual(expected);
				}
			}),
			{ numRuns: 300 },
		);
	});

	it('keeps an event on one line, whatever the traced application puts into it', () => {
		fc.assert(
			fc.property(event, (written) => {
				expect(writeEvents([[0, written]]).split('\n')).toHaveLength(4);
			}),
		);
	});

	it('leaves out a line that the recorder could not finish', () => {
		expect(read('trace 1\n@0\n>1\n<\n>12')).toEqual([{ type: 'enter', fn: 1 }, { type: 'exit' }]);
	});

	const withCause = (message: string): unknown =>
		expect.objectContaining({
			message: "Can't read the trace",
			cause: expect.objectContaining({ message: expect.stringContaining(message) }),
		});

	it('says which line is invalid', () => {
		expect(() => read('trace 1\n@0\n>1\n>x\n')).toThrow(withCause('Invalid line 4 in the trace: "x"'));
		expect(() => read('trace 1\n@0\n%\n')).toThrow(withCause('Invalid line 3 in the trace: "%"'));
		expect(() => read('trace 1\n@0\nT timeout 1\n')).toThrow(withCause('Invalid line 3'));
		expect(() => read('trace 1\n@0\n<4\n')).toThrow(withCause('Invalid line 3'));
	});

	it('rejects other files and other versions', () => {
		expect(() => read('trace 2\n@0\n>1\n')).toThrow(withCause('unsupported version'));
		expect(() => read('{}\n')).toThrow(withCause('Not a trace'));
	});
});
