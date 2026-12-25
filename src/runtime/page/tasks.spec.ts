import { describe, expect, it } from 'vitest';
import type { Callable } from './intrinsics.ts';
import { createTaskCounter } from './tasks.ts';

describe('createTaskCounter()', () => {
	function start(): { counter: ReturnType<typeof createTaskCounter>; checkpoint: () => void } {
		const microtasks: Callable[] = [];
		const counter = createTaskCounter(
			(callback) => microtasks.push(callback),
			() => {},
		);
		return {
			counter,
			checkpoint() {
				for (let microtask = microtasks.shift(); microtask; microtask = microtasks.shift()) microtask();
			},
		};
	}

	it('starts a task when all microtasks are done', () => {
		const { counter, checkpoint } = start();
		expect(counter.begin('task')).toBe(true);
		expect(counter.begin('microtask')).toBe(false);
		checkpoint();
		expect(counter.begin('microtask')).toBe(true);
		expect(counter.current()).toBe(2);
	});

	it('runs the callbacks of all documents of a frame in one task', () => {
		const { counter, checkpoint } = start();
		counter.begin('task');
		checkpoint();
		expect(counter.begin('frame', { frameTime: 16, registeredIn: 1 })).toBe(true);
		checkpoint();
		// The times of an iframe can differ a little.
		expect(counter.begin('frame', { frameTime: 16.9, registeredIn: 1 })).toBe(false);
		checkpoint();
		expect(counter.begin('frame')).toBe(false);
	});

	it('starts a task for the next frame, even if it starts right away', () => {
		const { counter, checkpoint } = start();
		counter.begin('frame', { frameTime: 16, registeredIn: 0 });
		const registeredIn = counter.current();
		checkpoint();
		expect(counter.begin('frame', { frameTime: 17, registeredIn })).toBe(true);
	});

	it('goes back to the task of an event for its other listeners', () => {
		const { counter, checkpoint } = start();
		counter.begin('task');
		const task = counter.current();
		checkpoint();
		counter.reenter(task);
		expect(counter.begin('microtask')).toBe(false);
		expect(counter.current()).toBe(task);
	});

	it('notices the end of a task that went on after a wait', () => {
		const { counter, checkpoint } = start();
		counter.begin('task');
		const task = counter.current();
		// Firefox runs other tasks during a synchronous request.
		checkpoint();
		counter.reenter(task);
		checkpoint();
		expect(counter.begin('microtask')).toBe(true);
	});
});
