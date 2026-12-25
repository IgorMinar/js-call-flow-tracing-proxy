import type { Agent, Realm, RunOptions } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import { findOwner, getterOf, replaceMethod } from './patching.ts';
import {
	apply,
	floor,
	isCallable,
	isObject,
	mapDelete,
	mapGet,
	mapSet,
	methodOf,
	toDomString,
	type Callable,
} from './intrinsics.ts';
import type { TurnSource } from './stack.ts';
import type { Phase } from './tasks.ts';

/** Browsers treat longer delays like none. */
const MAX_DELAY = 2 ** 31 - 1;

/** Wraps the functions that schedule a callback directly, and the ones that cancel it. */
export function installTimers(agent: Agent, realm: Realm): void {
	const { originals, stack, log, clock, tasks, dynamicCode, lastCallback } = agent;
	const { global, trust } = realm;

	/** Registrations by the number that the browser returned for them. */
	type Pending = Map<unknown, number>;
	const timers: Pending = new Map();
	const frames: Pending = new Map();
	const idleCallbacks: Pending = new Map();

	function replace(name: string, create: (native: Callable) => Record<string, Callable>): void {
		replaceMethod(originals, findOwner(global, name), name, create);
	}

	function register(kind: number, phase: Phase): TurnSource {
		return { kind, reg: stack.register(kind), realm: realm.id, phase };
	}

	function remember(pending: Pending, id: unknown, reg: number): void {
		mapSet(pending, id, reg);
		lastCallback.id = id;
		lastCallback.count++;
	}

	/**
	 * An application that looks at the clock expects that at least the delay has passed. Returns a function that makes
	 * sure of it when the timer is due, also if it repeats.
	 */
	function startTimer(delay: unknown): () => void {
		const time = typeof delay === 'number' || typeof delay === 'string' ? floor(+delay) : 0;
		const wait = time > 0 && time <= MAX_DELAY ? time : 0;
		let dueTime = clock ? clock.peek() + wait : 0;
		return () => {
			clock?.advanceTo(dueTime);
			dueTime += wait;
		};
	}

	function replaceTimer(name: string, kindName: string, repeats: boolean): void {
		const kind = log.stringId(kindName);
		replace(name, (native) => ({
			timer(this: unknown, ...args: unknown[]) {
				const callback = args[0];
				const isCode = !isCallable(callback) && (typeof callback === 'string' || trust.isScript(callback));
				if (!isCode && !isCallable(callback)) return apply(native, this, args);
				const source = register(kind, 'task');
				if (isCode) {
					args[0] = trust.scriptLike(callback, dynamicCode.instrumentTimer(toDomString(callback), source));
				} else if (isCallable(callback)) {
					const prepare = startTimer(args[1]);
					args[0] = wrapCallback(agent, callback, (self, callbackArgs) => {
						if (!repeats) mapDelete(timers, id);
						return agent.run(source, callback, self, callbackArgs, { prepare });
					});
				}
				const id: unknown = apply(native, this, args);
				remember(timers, id, source.reg);
				return id;
			},
		}));
	}

	function replaceCancel(name: string, pending: Pending): void {
		replace(name, (native) => ({
			cancel(this: unknown, ...args: unknown[]) {
				const id = typeof args[0] === 'string' ? +args[0] : args[0];
				const reg = mapGet(pending, id);
				if (reg !== undefined) {
					mapDelete(pending, id);
					stack.cancel(reg);
				}
				return apply(native, this, args);
			},
		}));
	}

	/** Replaces a function whose first argument is a callback that runs once. */
	function replaceScheduler(
		owner: object | undefined,
		name: string,
		kindName: string,
		phase: Phase,
		{
			pending,
			prepareOptions,
		}: { pending?: Pending; prepareOptions?: (args: unknown[]) => (callbackArgs: unknown[]) => RunOptions } = {},
	): void {
		const kind = log.stringId(kindName);
		replaceMethod(originals, owner, name, (native) => ({
			schedule(this: unknown, ...args: unknown[]) {
				const callback = args[0];
				if (!isCallable(callback)) return apply(native, this, args);
				const source = register(kind, phase);
				const optionsFor = prepareOptions?.(args);
				args[0] = wrapCallback(agent, callback, (self, callbackArgs) => {
					if (pending) mapDelete(pending, id);
					return agent.run(source, callback, self, callbackArgs, optionsFor?.(callbackArgs));
				});
				const id: unknown = apply(native, this, args);
				if (pending) remember(pending, id, source.reg);
				return id;
			},
		}));
	}

	replaceTimer('setTimeout', 'timeout', false);
	replaceTimer('setInterval', 'interval', true);
	replaceCancel('clearTimeout', timers);
	replaceCancel('clearInterval', timers);

	replaceScheduler(findOwner(global, 'requestAnimationFrame'), 'requestAnimationFrame', 'raf', 'frame', {
		pending: frames,
		prepareOptions() {
			const registeredIn = tasks.current();
			return (callbackArgs) => {
				const frameTime = (callbackArgs[0] as number) + realm.clockOffset;
				const prepare = () => {
					if (clock) callbackArgs[0] = clock.frameTime(tasks.current()) - realm.clockOffset;
				};
				return { frameCallback: { realm: realm.id, frameTime, registeredIn }, prepare };
			};
		},
	});
	replaceCancel('cancelAnimationFrame', frames);

	const isTimedOut = getterOf(global.IdleDeadline?.prototype, 'didTimeout')!;
	replaceScheduler(findOwner(global, 'requestIdleCallback'), 'requestIdleCallback', 'idle', 'task', {
		pending: idleCallbacks,
		prepareOptions(args) {
			const prepare = startTimer(readOptions(args, ['timeout']).timeout);
			return (callbackArgs) => (isTimedOut(callbackArgs[0]) ? { prepare } : {});
		},
	});
	replaceCancel('cancelIdleCallback', idleCallbacks);

	replaceScheduler(findOwner(global, 'queueMicrotask'), 'queueMicrotask', 'microtask', 'microtask');
	replaceScheduler(global.Scheduler?.prototype, 'postTask', 'post-task', 'task', {
		prepareOptions(args) {
			const prepare = startTimer(readOptions(args, ['delay', 'priority', 'signal']).delay);
			return () => ({ prepare });
		},
	});

	if (!clock) return;
	const addListener = methodOf(global.EventTarget.prototype, 'addEventListener');
	replaceMethod(originals, global.AbortSignal, 'timeout', (native) => ({
		timeout(this: unknown, ...args: unknown[]) {
			const signal: AbortSignal = apply(native, this, args);
			const prepare = startTimer(args[0]);
			// Whatever else the signal ends, such as a `fetch()`, the application only hears about it after this.
			addListener(signal, 'abort', () => {
				clock.advance();
				prepare();
			});
			return signal;
		},
	}));
}

/** Reads the options in the second argument once, and in the same order as the browser, because they can have getters. */
function readOptions(args: unknown[], names: string[]): Record<string, unknown> {
	const options = { __proto__: null } as unknown as Record<string, unknown>;
	const given = args[1];
	if (!isObject(given)) return options;
	for (let i = 0; i < names.length; i++) options[names[i]!] = (given as Record<string, unknown>)[names[i]!];
	return (args[1] = options);
}
