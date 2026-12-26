/** The runtime that the tests of the instrumenter use. The real one is in `src/runtime`. */
import vm from 'node:vm';
import { INSERTIONS } from './insertions.ts';

/**
 * What happened (`enter`, `exit`, `suspend`, `resume`, `caught`, `value` or `error`), the function id, and the number of
 * the activation, the value or the error. For `caught` it's a list with the error, which is empty if it isn't known.
 */
export type TestEvent = [type: string, id: number, detail?: unknown];

export interface TestRuntime {
	events: TestEvent[];
	/** Number of frames on the stack. */
	depth(): number;
	/** Called for the code of a direct `eval()`. Returns it unchanged by default. */
	instrumentEval: (code: string) => string;
}

/** Defines the trace hooks in a `node:vm` context. */
export function installTestRuntime(context: vm.Context): TestRuntime {
	const install = vm.runInContext(`(${defineHooks.toString()})`, context) as typeof defineHooks;
	const events: TestEvent[] = [];
	const depth = install(
		INSERTIONS.source,
		(...event) => events.push(event),
		(code) => runtime.instrumentEval(code),
	);
	const runtime: TestRuntime = { events, depth, instrumentEval: (code) => code };
	return runtime;
}

/**
 * Runs inside the context, so it can't use anything from this module. It also can't rely on objects that a script can
 * change, such as `Array.prototype`, because test262 does exactly that.
 */
function defineHooks(
	insertions: string,
	record: (...event: TestEvent) => void,
	instrumentEval: (code: string) => string,
): () => number {
	interface Activation {
		id: number;
		number: number;
		/** Index in the stack, or -1 while it's suspended. */
		position: number;
	}
	type Frame = number | Activation;
	/** Synchronous functions have a stack depth. */
	type Token = number | Activation;

	const { defineProperty, getOwnPropertyDescriptor, getPrototypeOf, hasOwn } = Object;
	const { apply, get: getProperty } = Reflect;
	const [NativeProxy, toObject] = [Proxy, Object];
	const { asyncIterator, dispose, iterator } = Symbol as SymbolConstructor & { dispose?: symbol };
	// oxlint-disable-next-line eslint/no-eval -- only compared
	const nativeEval = globalThis.eval;
	const NativePromise = Promise;
	const promisePrototype = Promise.prototype;
	// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
	const { resolve } = Promise;
	// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
	const { then } = promisePrototype;
	const stack: Record<number, Frame> = { __proto__: null } as never;
	let depth = 0;
	let activations = 0;

	const emit = (type: string, frame: Frame, detail?: unknown) => {
		if (typeof frame === 'number') record(type, frame, detail);
		else record(type, frame.id, detail ?? frame.number);
	};
	const push = (frame: Frame) => {
		stack[depth] = frame;
		return depth++;
	};
	/** Leaves the frames above a depth. They didn't get their exit, for example because an `eval()` threw. */
	const popTo = (target: number) => {
		while (depth > target) {
			const frame = stack[--depth]!;
			if (typeof frame !== 'number') frame.position = -1;
			emit(typeof frame === 'number' ? 'exit' : 'suspend', frame);
		}
	};

	const enter = (id: number) => {
		emit('enter', id);
		return push(id);
	};
	const enterAsync = (id: number) => {
		const activation: Activation = { id, number: ++activations, position: -1 };
		emit('enter', activation);
		activation.position = push(activation);
		return activation;
	};
	const suspend = (token: Activation) => {
		if (token.position >= 0) popTo(token.position);
	};
	const restore = (token: Token) => {
		if (typeof token === 'number') return popTo(token + 1);
		if (token.position >= 0) return popTo(token.position + 1);
		emit('resume', token);
		token.position = push(token);
	};
	const exit = (token: Token) => {
		if (typeof token === 'number') {
			if (depth <= token) emit('error', token, 'exit without a frame');
			return popTo(token);
		}
		restore(token);
		depth = token.position;
		token.position = -1;
		emit('exit', token);
	};

	/** Brings the activation back to the stack for the methods of an iterator, see the real runtime. */
	const wrapIterable = (
		token: Activation,
		iterable: any,
		leaves: boolean,
		afterNext = (result: unknown, _isAsync: boolean) => result,
	) => {
		if (iterable === null || iterable === undefined) return iterable;
		const wrapFactory = (method: unknown, isAsync: boolean) =>
			typeof method !== 'function'
				? method
				: () => {
						const inner: any = apply(method, iterable, []);
						if ((typeof inner !== 'object' && typeof inner !== 'function') || inner === null) return inner;
						const wrapMethod = (method: unknown, after = (result: unknown) => result) =>
							typeof method !== 'function'
								? method
								: function (...args: unknown[]) {
										restore(token);
										if (!leaves) return apply(method, inner, args);
										let result;
										try {
											result = apply(method, inner, args);
										} catch (error) {
											if (!isAsync) suspend(token);
											throw error;
										}
										suspend(token);
										return after(result);
									};
						return {
							__proto__: null,
							next: wrapMethod(inner.next, (result) => afterNext(result, isAsync)),
							get return() {
								const method = inner.return;
								if (leaves && !isAsync && typeof method !== 'function') suspend(token);
								return wrapMethod(method);
							},
							get throw() {
								return wrapMethod(inner.throw);
							},
						};
					};
		return {
			__proto__: null,
			get [asyncIterator]() {
				return wrapFactory(iterable[asyncIterator], true);
			},
			get [iterator]() {
				return wrapFactory(iterable[iterator], false);
			},
		};
	};

	/** Resumes the activation right before the loop goes on, see the real runtime. */
	const resumeInLoop = (token: Activation) => (result: any, isAsync: boolean) => {
		const back = () => restore(token);
		const waitForOneMore = () => {
			afterSettled(undefined, back);
		};
		if (isAsync) return afterSettled(result, back);
		if ((typeof result !== 'object' && typeof result !== 'function') || result === null) return result;
		const { done, value } = result;
		return {
			__proto__: null,
			done,
			value: done ? value : afterSettled(value, waitForOneMore),
		};
	};
	const afterSettled = (value: unknown, callback: () => void) => {
		try {
			if (getOwnPropertyDescriptor(promisePrototype, 'constructor')?.value !== NativePromise) return value;
			const isPromise = typeof value === 'object' && value !== null && getPrototypeOf(value) === promisePrototype;
			if (isPromise && hasOwn(value, 'constructor')) return value;
			const promise = apply(resolve, NativePromise, [value]);
			void apply(then, promise, [callback, callback]);
			return promise;
		} catch {
			return value;
		}
	};

	const hooks: Record<string, Function> = {
		__ftE: enter,
		__ftA: enterAsync,
		__ftX: exit,
		__ftN: (id: number) => exit(enter(id)),
		__ftU: (id: number) => {
			const token = enter(id);
			return { __proto__: null, [dispose!]: () => exit(token) };
		},
		__ftUA: (id: number) => {
			const activation = enterAsync(id);
			return defineProperty(activation, dispose!, { value: () => exit(activation) });
		},
		__ftUY: (token: Activation) => ({ __proto__: null, [dispose!]: () => suspend(token) }),
		__ftUC: (token: Activation) => ({ __proto__: null, [dispose!]: () => restore(token) }),
		__ftY: (token: Activation, value: unknown) => {
			suspend(token);
			return value;
		},
		__ftR: (token: Activation, value: unknown) => {
			restore(token);
			return value;
		},
		__ftC: restore,
		__ftK: (token: Token, ...error: unknown[]) => {
			restore(token);
			emit('caught', stack[depth - 1]!, error);
		},
		__ftW: (token: Activation, iterable: unknown) => wrapIterable(token, iterable, true, resumeInLoop(token)),
		__ftD: (token: Activation, iterable: unknown) => wrapIterable(token, iterable, true),
		__ftO: (token: Activation, iterable: unknown) => wrapIterable(token, iterable, false),
		__ftS: enter,
		// A script can run inside a function, so there can be other frames below it.
		__ftZ: (id: number) => {
			let position = depth - 1;
			while (position > 0 && stack[position] !== id) position--;
			popTo(position);
		},
		__ftV: (evalFunction: unknown, code: unknown) =>
			evalFunction === nativeEval && typeof code === 'string' ? instrumentEval(code) : code,
		__ftQ: (_: 0, value: unknown) => value,
		__ftG: (_: 0, owner: unknown) => owner,
		__ftI: (_: 0, url: unknown) => url,
		__ftP: (token: Token, value: unknown) => {
			emit('value', typeof token === 'number' ? stack[token]! : token, value);
			return value;
		},
		__ftT: (probe: number, value: unknown) => {
			record('probe', probe, value);
			return value;
		},
		__ftTC: () => {},
		__ftL: (probe: number, value: unknown) => {
			record('look', probe, value);
			return value;
		},
		__ftM: (probe: number, owner: any) => {
			if (owner === undefined || owner === null) return owner;
			const get = (_: unknown, key: PropertyKey) => {
				const value = getProperty(toObject(owner), key, owner);
				record('look', probe, value);
				return typeof value === 'function' ? (...args: unknown[]) => apply(value, owner, args) : value;
			};
			return new NativeProxy({ __proto__: null }, { __proto__: null, get } as ProxyHandler<object>);
		},
	};
	for (const name in hooks) defineProperty(globalThis, name, { value: hooks[name] });

	// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
	const nativeToString = Function.prototype.toString;
	const pattern = new RegExp(insertions, 'g');
	const replace = RegExp.prototype[Symbol.replace];
	// oxlint-disable-next-line typescript/unbound-method -- a method, because those can't be called with `new`
	const { toString } = {
		toString(this: unknown) {
			const text = apply(nativeToString, this === toString ? nativeToString : this, []);
			return apply(replace, pattern, [text, '']);
		},
	};
	defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true });
	return () => depth;
}
