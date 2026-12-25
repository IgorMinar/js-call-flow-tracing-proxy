import { Op } from '../protocol.ts';
import { isCodeUrl } from './code-urls.ts';
import { createEvalHooks } from './eval.ts';
import { DEPTH, EDGE, IMPLICIT, LENGTH } from './event-log.ts';
import { apply, defineProperty, isCallable, isObject, toDomString, type Callable } from './intrinsics.ts';
import type { Agent, Realm } from './agent.ts';
import type { ExternalCause } from './stack.ts';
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
	const { stack, log, config } = agent;
	const { cells, events, frames, reserve } = log;
	const { openTurns, openTurnsToResume, endImplicitRoot, unwindTo } = stack;
	const hasValues = config.values;
	const { asyncIterator, iterator } = Symbol;
	// Not all browsers have it. Those can't run the code that needs it, either.
	const dispose: symbol | undefined = Symbol.dispose;
	const nativeEval = global.eval;

	/** String ids of the return values of synchronous calls, by depth. */
	const values = new Int32Array(hasValues ? frames.length : 0);

	function enter(fn: number): number {
		if (cells[DEPTH] === cells[EDGE]) openTurns(realm.id, findExternalCause);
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

	/** Called at the start of a `catch` block. */
	function noteCaught(token: Token): void {
		if (typeof token === 'number' && cells[DEPTH]! <= token) return;
		restore(token);
		events[reserve()] = Op.Caught;
		cells[LENGTH]!++;
	}

	function push(activation: Activation): void {
		const depth = cells[DEPTH]!;
		frames[depth] = activation.number;
		cells[DEPTH] = depth + 1;
		activation.depth = depth;
	}

	function isOnStack({ depth, number }: Activation): boolean {
		return depth < cells[DEPTH]! && frames[depth] === number;
	}

	function leave({ depth }: Activation): void {
		cells[DEPTH] = depth;
		if (depth === cells[IMPLICIT]) endImplicitRoot();
	}

	/**
	 * Wraps the iterable of `for await`. The loop waits after `next()` and `return()` hand out their promises, so that's
	 * where the activation leaves the stack.
	 */
	function wrapAsyncIterable(activation: Activation, iterable: any): unknown {
		if (iterable === null || iterable === undefined) return iterable;
		const suspendAfter = (method: Callable, iterator: unknown): Callable =>
			function () {
				return suspend(activation, apply(method, iterator, arguments));
			};
		const wrapIterator = (iterator: any): unknown => {
			if (!isObject(iterator)) return iterator;
			const { next } = iterator as { next: unknown };
			return {
				__proto__: null,
				next: isCallable(next) ? suspendAfter(next, iterator) : next,
				get return() {
					const method = (iterator as { return?: unknown }).return;
					return isCallable(method) ? suspendAfter(method, iterator) : method;
				},
			};
		};
		const wrapMethod = (method: unknown): unknown =>
			isCallable(method) ? () => wrapIterator(apply(method, iterable, [])) : method;

		// The browser converts a synchronous iterator itself, so tell it which kind this is.
		const asyncMethod: unknown = iterable[asyncIterator];
		return asyncMethod === undefined || asyncMethod === null
			? { __proto__: null, [iterator]: wrapMethod(iterable[iterator]) }
			: { __proto__: null, [asyncIterator]: wrapMethod(asyncMethod) };
	}

	/** For `using`, which calls it at the end of the body. */
	function disposable(token: Token): unknown {
		return { __proto__: null, [dispose!]: () => exit(token) };
	}

	const { evalName, evalOwner } = createEvalHooks(agent, realm);
	const isEval = (callee: unknown, code: unknown): boolean =>
		callee === nativeEval && (typeof code === 'string' || realm.trust.isScript(code));

	const hooks: Record<string, Callable> = {
		__ftE: hasValues
			? (fn: number) => {
					const depth = enter(fn);
					values[depth] = 0;
					return depth;
				}
			: enter,
		__ftX: exit,
		__ftA: enterAsync,
		__ftN(fn: number) {
			exit(enter(fn));
		},
		__ftU: (fn: number) => disposable(enter(fn)),
		__ftUA(fn: number) {
			const activation = enterAsync(fn);
			defineProperty(activation, dispose!, { value: () => exit(activation) });
			return activation;
		},
		__ftY: suspend,
		__ftR<T>(activation: Activation, value: T): T {
			restore(activation);
			return value;
		},
		__ftC: restore,
		__ftK: noteCaught,
		__ftW: wrapAsyncIterable,
		__ftS(fn: number) {
			realm.originalMarkup?.restoreCurrentScript();
			stack.beginScript(agent.dynamicCode.causeOf(fn) ?? realm.scriptSource, fn);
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
			const id = log.stringId(describeValue(value));
			if (typeof token === 'number') values[token] = id;
			else token.value = id;
			return value;
		},
	};
	for (const name in hooks) defineProperty(global, name, { value: hooks[name] });
}
