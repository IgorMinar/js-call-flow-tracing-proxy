/** What the focused functions did in each of their calls, from the events of the page. */

import type { FunctionRef } from '../diff/types.ts';
import type { SeenEvent } from '../runtime/decode.ts';
import type { TraceEvent } from '../trace/types.ts';

/** One call of a focused function, with everything that happened directly in it. */
export interface ObservedCall {
	/** The text hash of the function. */
	fn: string;
	/** The same for the functions that led to the call, innermost first. An `await` in them doesn't matter. */
	callers: string[];
	/** In the order in which they happened. */
	steps: ObservedStep[];
}

/** A recorded function, also one that `--transparent` hides from the comparison. */
export interface ObservedFunction {
	ref: FunctionRef;
	textHash: string;
}

export type ObservedStep =
	/** An expression got a value. The offsets count from the start of the function. */
	| {
			type: 'seen';
			start: number;
			end: number;
			/** In words, such as `<button#save>`. Undefined if the expression had too many different values. */
			value?: string;
			/** The recorded function that the value is. Functions of the browser, bound functions and proxies have none. */
			fn?: ObservedFunction;
	  }
	/** A recorded function ran. The code called it, or a function of the browser did. */
	| { type: 'ran'; fn: ObservedFunction }
	/** It asked for a callback of this kind, for example with `setTimeout()`. */
	| { type: 'scheduled'; kind: string }
	/** It dispatched an event, for example with `click()`. */
	| { type: 'dispatched' };

/** The same with the numbers from the events. */
export interface RawCall {
	fn: number;
	callers: number[];
	steps: RawStep[];
}

export type RawStep =
	| { type: 'seen'; probe: number; value?: string; fn?: number }
	| { type: 'ran'; fn: number }
	| { type: 'scheduled'; kind: string }
	| { type: 'dispatched' };

/** For each function, how many calls and steps to keep. It can call another one millions of times. */
const MAX_STEPS = 50_000;
const MAX_CALLERS = 20;

/** A function that runs, or what started by an event. That has no function. */
interface Frame {
	fn?: number;
	/** What called it. */
	caller?: Frame | undefined;
	/** Only if the function is focused. */
	call?: RawCall | undefined;
}

/** Follows the stack of an agent, and collects the calls of the focused functions. */
export class CallObserver {
	/** In the order in which they started. */
	calls: RawCall[] = [];
	/** Functions that did too much. They have no calls, because nobody could say what always happened. */
	readonly cut: Set<number> = new Set();
	readonly #isFocused: (fn: number) => boolean;
	readonly #counts = new Map<number, number>();
	readonly #stack: Frame[] = [];
	readonly #activations = new Map<number, Frame>();
	#isUnbalanced = false;

	constructor(isFocused: (fn: number) => boolean) {
		this.#isFocused = isFocused;
	}

	/** Whether every function that started also ended. After a stack overflow, the page can lose events. */
	get isComplete(): boolean {
		return !this.#isUnbalanced && this.#stack.every(({ fn }) => fn === undefined);
	}

	add(event: TraceEvent | SeenEvent): void {
		const top = this.#stack.at(-1);
		switch (event.type) {
			case 'enter': {
				const { fn, activation } = event;
				this.#addStep(top, { type: 'ran', fn });
				const frame: Frame = { fn, caller: top, call: this.#start(fn, top) };
				this.#stack.push(frame);
				if (activation !== undefined) this.#activations.set(activation, frame);
				break;
			}
			case 'resume':
				// After an `await`, the function still has the caller that started it.
				this.#stack.push(this.#activations.get(event.activation) ?? {});
				break;
			case 'turn':
				this.#addStep(top, { type: 'dispatched' });
				this.#stack.push({});
				break;
			case 'exit':
			case 'suspend':
			case 'turn-end':
				if (!this.#stack.pop()) this.#isUnbalanced = true;
				break;
			case 'register':
				this.#addStep(top, { type: 'scheduled', kind: event.kind });
				break;
			case 'seen':
				this.#addStep(top, event);
		}
	}

	#addStep(frame: Frame | undefined, step: RawStep): void {
		if (frame?.call && this.#count(frame.call.fn)) frame.call.steps.push(step);
	}

	/** Returns whether there's still space for a call or a step of the function. */
	#count(fn: number): boolean {
		const count = (this.#counts.get(fn) ?? 0) + 1;
		this.#counts.set(fn, count);
		if (count === MAX_STEPS) {
			this.cut.add(fn);
			this.calls = this.calls.filter((call) => call.fn !== fn);
		}
		return count < MAX_STEPS;
	}

	#start(fn: number, caller: Frame | undefined): RawCall | undefined {
		if (!this.#isFocused(fn) || !this.#count(fn)) return undefined;
		const callers: number[] = [];
		for (let frame = caller; frame?.fn !== undefined && callers.length < MAX_CALLERS; frame = frame.caller) {
			callers.push(frame.fn);
		}
		const call: RawCall = { fn, callers, steps: [] };
		this.calls.push(call);
		return call;
	}
}
