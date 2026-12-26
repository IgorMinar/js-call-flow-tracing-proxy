import { Op } from '../protocol.ts';
import { isCodeUrl } from './code-urls.ts';
import { createEvalHooks } from './eval.ts';
import { createErrorIds } from './errors.ts';
import { DEPTH, EDGE, IMPLICIT, LENGTH } from './event-log.ts';
import {
	apply,
	defineProperty,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	hasOwn,
	isCallable,
	isObject,
	toDomString,
	type Callable,
} from './intrinsics.ts';
import type { Agent, Realm } from './agent.ts';
import type { ExternalCause } from './stack.ts';
import { createProbes } from './probes.ts';
import { describeValue } from './values.ts';

/** One call of an async function or a generator. It leaves the stack at each `await` or `yield`, and comes back. */
class Activation {
	readonly number: number;
	/** Its depth in the stack, if it is on the stack. See `isOnStack()`. */
	depth = 0;
	/** String id of the return value, with the `values` option. */
	value = 0;

	constructor(number: number) {
		this.number = number;
	}
}

type Token = number | Activation;

/**
 * Defines the functions that instrumented code calls. See the table in docs/design/2-architecture.md.
 *
 * The most frequent ones, `__ftE` and `__ftX`, run for every single call of the application. That's why they write to
 * the log themselves, and why each realm has its own: browsers don't inline a function of another realm.
 */
export function installHooks(agent: Agent, realm: Realm): void {
	const { global } = realm;
	// The realm only gets the real function later.
	const findExternalCause = (): ExternalCause | undefined => realm.findExternalCause();
	const { stack, log, config, lastCallback } = agent;
	const { cells, events, frames, reserve } = log;
	const { openTurns, openTurnsToResume, endImplicitRoot, unwindTo } = stack;
	const hasValues = config.values;
	const { asyncIterator, iterator } = Symbol;
	// Not all browsers have it. Those can't run the code that needs it, either.
	const dispose: symbol | undefined = Symbol.dispose;
	const nativeEval = global.eval;
	const { Promise } = global;
	// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
	const { resolve } = Promise;
	// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
	const { then } = Promise.prototype;
	const idOfError = createErrorIds(agent, realm);

	/** String ids of the return values of synchronous calls, by depth. */
	const values = new Int32Array(hasValues ? frames.length : 0);
	/** How many callbacks had been scheduled when each frame got on the stack. */
	const callbackCounts = new Int32Array(hasValues ? frames.length : 0);

	/** Handlers from HTML attributes pass their event. */
	function enter(fn: number, _?: null, event?: unknown): number {
		if (cells[DEPTH] === cells[EDGE]) {
			openTurns(realm.id, event ? () => realm.findExternalCause(event) : findExternalCause);
		}
		const position = reserve();
		events[position] = Op.Enter;
		events[position + 1] = fn;
		cells[LENGTH] = position + 2;
		const depth = cells[DEPTH]!;
		frames[depth] = 0;
		cells[DEPTH] = depth + 1;
		return depth;
	}

	function enterAsync(fn: number): Activation {
		if (cells[DEPTH] === cells[EDGE]) openTurns(realm.id, findExternalCause);
		const activation = new Activation(agent.nextActivation());
		const position = reserve();
		events[position] = Op.EnterAsync;
		events[position + 1] = fn;
		events[position + 2] = activation.number;
		cells[LENGTH] = position + 3;
		push(activation);
		return activation;
	}

	function exit(token: Token): void {
		if (typeof token !== 'number') return exitAsync(token);
		const depth = cells[DEPTH]!;
		if (depth !== token + 1) {
			if (depth <= token) return;
			unwindTo(token + 1);
		}
		const position = reserve();
		if (hasValues && values[token]) {
			events[position] = Op.ExitValue;
			events[position + 1] = values[token]!;
			cells[LENGTH] = position + 2;
			values[token] = 0;
		} else {
			events[position] = Op.Exit;
			cells[LENGTH] = position + 1;
		}
		cells[DEPTH] = token;
		if (token === cells[IMPLICIT]) endImplicitRoot();
	}

	function exitAsync(activation: Activation): void {
		// An `await` that throws leaves the function without passing `__ftR()`.
		if (!isOnStack(activation)) resume(activation);
		else unwindTo(activation.depth + 1);
		const position = reserve();
		events[position] = activation.value ? Op.ExitAsyncValue : Op.ExitAsync;
		events[position + 1] = activation.number;
		events[position + 2] = activation.value;
		cells[LENGTH] = position + (activation.value ? 3 : 2);
		leave(activation);
	}

	function suspend<T>(activation: Activation, value: T): T {
		if (isOnStack(activation)) {
			unwindTo(activation.depth + 1);
			const position = reserve();
			events[position] = Op.Suspend;
			events[position + 1] = activation.number;
			cells[LENGTH] = position + 2;
			leave(activation);
		}
		return value;
	}

	function resume(activation: Activation): void {
		if (cells[DEPTH] === cells[EDGE]) openTurnsToResume();
		const position = reserve();
		events[position] = Op.Resume;
		events[position + 1] = activation.number;
		cells[LENGTH] = position + 2;
		push(activation);
	}

	/** Makes the frame the last one on the stack again. */
	function restore(token: Token): void {
		if (typeof token === 'number') {
			unwindTo(token + 1);
		} else if (isOnStack(token)) {
			unwindTo(token.depth + 1);
		} else {
			resume(token);
		}
	}

	/** Called at the start of a `catch` block, with the error if the code has a variable for it. */
	function noteCaught(token: Token, error?: unknown): void {
		if (typeof token === 'number' && cells[DEPTH]! <= token) return;
		restore(token);
		const id = arguments.length > 1 ? idOfError(error) : 0;
		const position = reserve();
		events[position] = Op.Caught;
		events[position + 1] = id;
		cells[LENGTH] = position + 2;
	}

	function push(activation: Activation): void {
		const depth = cells[DEPTH]!;
		frames[depth] = activation.number;
		cells[DEPTH] = depth + 1;
		activation.depth = depth;
		if (hasValues) callbackCounts[depth] = lastCallback.count;
	}

	/**
	 * Browsers count these, so the number also depends on the callbacks that other code scheduled. The same number can
	 * also mean something else, so the running function must have scheduled the callback, or something that it called.
	 */
	function isCallbackId(token: Token, value: unknown): boolean {
		if (value !== lastCallback.id) return false;
		return lastCallback.count > callbackCounts[typeof token === 'number' ? token : token.depth]!;
	}

	function isOnStack({ depth, number }: Activation): boolean {
		return depth < cells[DEPTH]! && frames[depth] === number;
	}

	function leave({ depth }: Activation): void {
		cells[DEPTH] = depth;
		if (depth === cells[IMPLICIT]) endImplicitRoot();
	}

	/**
	 * Wraps an iterable, so that the activation is on the stack whenever the browser calls a method of its iterator.
	 *
	 * @param leaves Whether the function waits, or gives control to its caller, after each of these calls. That's so in
	 *   `for await` and `yield*`.
	 * @param afterNext Gets the result of `next()`, and returns what the browser should get.
	 */
	function wrapIterable(
		activation: Activation,
		iterable: any,
		leaves: boolean,
		afterNext?: (activation: Activation, result: unknown, isAsync: boolean) => unknown,
	): unknown {
		if (iterable === null || iterable === undefined) return iterable;
		const wrapIterator = (iterator: any, isAsync: boolean): unknown => {
			if (!isObject(iterator)) return iterator;
			const methods = iterator as { next: unknown; return: unknown; throw: unknown };
			const wrapMethod = (method: unknown, after?: typeof afterNext): unknown => {
				if (!isCallable(method)) return method;
				return function () {
					restore(activation);
					if (!leaves) return apply(method, iterator, arguments);
					let result: unknown;
					try {
						result = apply(method, iterator, arguments);
					} catch (error) {
						// The browser turns the errors of a synchronous iterator into promises, and waits.
						if (!isAsync) suspend(activation, undefined);
						throw error;
					}
					suspend(activation, undefined);
					return after ? after(activation, result, isAsync) : result;
				};
			};
			return {
				__proto__: null,
				next: wrapMethod(methods.next, afterNext),
				get return() {
					const method = methods.return;
					// It also waits if a synchronous iterator has no such method.
					if (leaves && !isAsync && !isCallable(method)) suspend(activation, undefined);
					return wrapMethod(method);
				},
				get throw() {
					return wrapMethod(methods.throw);
				},
			};
		};
		const wrapFactory = (method: unknown, isAsync: boolean): unknown =>
			isCallable(method) ? () => wrapIterator(apply(method, iterable, []), isAsync) : method;
		return {
			__proto__: null,
			get [asyncIterator]() {
				return wrapFactory(iterable[asyncIterator], true);
			},
			// The browser only reads it if it needs a synchronous iterator, or if there's no other.
			get [iterator]() {
				return wrapFactory(iterable[iterator], false);
			},
		};
	}

	/**
	 * The head of a `for await` loop can call functions, as in `for await (const { a = f() } of list)`. So the activation
	 * has to be back on the stack before that. The browser goes on in a reaction to a promise. Another reaction that is
	 * registered right before it also runs right before it, so nothing can happen in between.
	 */
	function resumeInLoop(activation: Activation, result: unknown, isAsync: boolean): unknown {
		const back = (): void => resume(activation);
		const waitForOneMore = (): void => {
			afterSettled(undefined, back);
		};
		if (isAsync) return afterSettled(result, back);
		if (!isObject(result)) return result;
		// The browser reads the same, and then waits for the value and for one more promise.
		const { done, value } = result as IteratorResult<unknown>;
		return {
			__proto__: null,
			done,
			value: done ? value : afterSettled(value, waitForOneMore),
		};
	}

	/**
	 * Converts a value to a promise in the same way as `await`, and registers a callback on it. The callback must not return
	 * a promise, because the browser would call its `then()`, which records it.
	 *
	 * @returns What the browser should wait for instead of the value, so that the conversion only happens once.
	 */
	function afterSettled(value: unknown, callback: () => void): unknown {
		try {
			// The browser reads `constructor` again. The application could only notice that if it replaced the property.
			if (getOwnPropertyDescriptor(Promise.prototype, 'constructor')?.value !== Promise) return value;
			const isPromise = isObject(value) && getPrototypeOf(value) === Promise.prototype;
			if (isPromise && hasOwn(value, 'constructor')) return value;
			const promise = apply(resolve, Promise, [value]);
			apply(then, promise, [callback, callback]);
			return promise;
		} catch {
			// The browser gets the same error for this value.
			return value;
		}
	}

	/** For `using`, which calls it at the end of the body. */
	function disposable(token: Token): unknown {
		return { __proto__: null, [dispose!]: () => exit(token) };
	}

	const { evalName, evalOwner } = createEvalHooks(agent, realm);
	const isEval = (callee: unknown, code: unknown): boolean =>
		callee === nativeEval && (typeof code === 'string' || realm.trust.isScript(code));

	const probes = createProbes(agent, realm);
	const hooks: Record<string, Callable> = {
		__ftE: hasValues
			? (fn: number, _?: null, event?: unknown) => {
					const depth = enter(fn, _, event);
					values[depth] = 0;
					callbackCounts[depth] = lastCallback.count;
					return depth;
				}
			: enter,
		__ftX: exit,
		__ftA: enterAsync,
		__ftN(fn: number) {
			exit(enter(fn));
		},
		__ftU: (fn: number, _?: null, event?: unknown) => disposable(enter(fn, _, event)),
		__ftUA(fn: number) {
			const activation = enterAsync(fn);
			defineProperty(activation, dispose!, { value: () => exit(activation) });
			return activation;
		},
		__ftUY: (activation: Activation) => ({ __proto__: null, [dispose!]: () => suspend(activation, undefined) }),
		__ftUC: (activation: Activation) => ({ __proto__: null, [dispose!]: () => restore(activation) }),
		__ftY: suspend,
		__ftR<T>(activation: Activation, value: T): T {
			restore(activation);
			return value;
		},
		__ftC: restore,
		__ftK: noteCaught,
		__ftW: (activation: Activation, iterable: unknown) => wrapIterable(activation, iterable, true, resumeInLoop),
		__ftD: (activation: Activation, iterable: unknown) => wrapIterable(activation, iterable, true),
		__ftO: (activation: Activation, iterable: unknown) => wrapIterable(activation, iterable, false),
		__ftS(fn: number) {
			stack.beginScript(agent.dynamicCode.causeOf(fn) ?? realm.scriptSource, fn);
			realm.originalMarkup?.restoreCurrentScript();
		},
		__ftZ: stack.endScript,
		__ftV: (callee: unknown, code: unknown) =>
			isEval(callee, code)
				? realm.trust.scriptLike(code, agent.dynamicCode.instrument(toDomString(code), 'eval'))
				: code,
		__ftQ: evalName,
		__ftG: evalOwner,
		__ftI: (_: 0, url: unknown) => (typeof url === 'string' && isCodeUrl(url) ? realm.codeUrls!.importUrl(url) : url),
		__ftP<T>(token: Token, value: T): T {
			const id = log.stringId(isCallbackId(token, value) ? 'callback-id' : describeValue(value));
			if (typeof token === 'number') values[token] = id;
			else token.value = id;
			return value;
		},
		__ftT: probes.see,
		__ftTC: probes.startCall,
		__ftL: probes.look,
		__ftM: probes.lookAtMethod,
	};
	for (const name in hooks) defineProperty(global, name, { value: hooks[name] });
}
