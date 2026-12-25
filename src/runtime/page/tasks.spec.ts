import { describe, expect, it, vi, type Mock } from 'vitest';
import type { Callable } from './intrinsics.ts';
import { createTaskCounter, type TaskCounter } from './tasks.ts';

describe('createTaskCounter()', () => {
	function start(): { counter: TaskCounter; checkpoint: () => void; onStart: Mock; onEnd: Mock } {
		const microtasks: Callable[] = [];
		const observer = { onStart: vi.fn(), onCheckpoint: () => {}, onEnd: vi.fn() };
		const counter = createTaskCounter((callback) => microtasks.push(callback), observer);
		return {
			counter,
			...observer,
			checkpoint() {
				for (let microtask = microtasks.shift(); microtask; microtask = microtasks.shift()) microtask();
			},
		};
	}

	it('starts a task when all microtasks are done', () => {
		const { counter, checkpoint, onStart, onEnd } = start();
		expect(counter.begin('task')).toBe(true);
		expect(counter.begin('microtask')).toBe(false);
		expect([onStart, onEnd].map(({ mock }) => mock.calls.length)).toEqual([1, 0]);
		checkpoint();
		expect(counter.begin('microtask')).toBe(true);
		expect([onStart, onEnd].map(({ mock }) => mock.calls.length)).toEqual([2, 1]);
		expect(counter.current()).toBe(2);
	});

	it('runs the callbacks of all documents of a frame in one task', () => {
		const { counter, checkpoint } = start();
		counter.begin('task');
		checkpoint();
		expect(counter.begin('frame', { realm: 0, frameTime: 16, registeredIn: 1 })).toBe(true);
		checkpoint();
		// The time of an iframe can differ by much, on a slow computer.
		expect(counter.begin('frame', { realm: 1, frameTime: 4.2, registeredIn: 1 })).toBe(false);
		checkpoint();
		expect(counter.begin('frame')).toBe(false);
	});

	it('starts a task for the next frame, even if it starts right away', () => {
		const { counter, checkpoint } = start();
		counter.begin('frame', { realm: 0, frameTime: 16, registeredIn: 0 });
		const registeredIn = counter.current();
		checkpoint();
		expect(counter.begin('frame', { realm: 0, frameTime: 17, registeredIn })).toBe(true);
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
