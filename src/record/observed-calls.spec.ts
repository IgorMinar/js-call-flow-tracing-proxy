import { describe, expect, it } from 'vitest';
import { CallObserver } from './observed-calls.ts';

describe('CallObserver', () => {
	const createObserver = (): CallObserver => new CallObserver((fn) => fn === 1);

	it('collects the steps of the focused functions', () => {
		const observer = createObserver();
		observer.add({ type: 'enter', fn: 3 });
		observer.add({ type: 'enter', fn: 1 });
		observer.add({ type: 'seen', probe: 5, value: '1' });
		observer.add({ type: 'enter', fn: 2 });
		observer.add({ type: 'seen', probe: 6 });
		expect(observer.isComplete).toBe(false);
		for (let i = 0; i < 3; i++) observer.add({ type: 'exit' });
		expect(observer.calls).toEqual([
			{
				fn: 1,
				callers: [3],
				steps: [
					{ type: 'seen', probe: 5, value: '1' },
					{ type: 'ran', fn: 2 },
				],
			},
		]);
		expect(observer.isComplete).toBe(true);
	});

	it('forgets a function that does too much', () => {
		const observer = createObserver();
		observer.add({ type: 'enter', fn: 1 });
		for (let i = 0; i < 60_000; i++) {
			observer.add({ type: 'enter', fn: 2 });
			observer.add({ type: 'exit' });
		}
		observer.add({ type: 'exit' });
		observer.add({ type: 'enter', fn: 1 });
		observer.add({ type: 'exit' });
		expect(observer.calls).toEqual([]);
		expect([...observer.cut]).toEqual([1]);
		expect(observer.isComplete).toBe(true);
	});

	it('knows when an event is missing', () => {
		const observer = createObserver();
		observer.add({ type: 'enter', fn: 1 });
		observer.add({ type: 'exit' });
		observer.add({ type: 'exit' });
		observer.add({ type: 'enter', fn: 1 });
		observer.add({ type: 'exit' });
		expect(observer.isComplete).toBe(false);
	});
});
