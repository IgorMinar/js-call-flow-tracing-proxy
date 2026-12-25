import type { Agent, Realm, RunOptions } from './agent.ts';
import { findOwner, replaceMethod } from './patching.ts';
import { apply, isCallable, mapDelete, mapGet, mapSet, toDomString, type Callable } from './intrinsics.ts';
import type { TurnSource } from './stack.ts';
import type { Phase } from './tasks.ts';

/** Browsers treat longer delays like none. */
const MAX_DELAY = 2 ** 31 - 1;

/** Wraps the functions that schedule a callback directly, and the ones that cancel it. */
export function installTimers(agent: Agent, realm: Realm): void {
	const { originals, stack, log, clock, tasks, dynamicCode } = agent;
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

	function replaceTimer(name: string, kindName: string, repeats: boolean): void {
		const kind = log.stringId(kindName);
		replace(name, (native) => ({
			timer(this: unknown, ...args: unknown[]) {
				const callback = args[0];
				const isCode = typeof callback === 'string' || trust.isScript(callback);
				if (!isCode && !isCallable(callback)) return apply(native, this, args);
				const source = register(kind, 'task');
				if (isCode) {
					args[0] = trust.scriptLike(callback, dynamicCode.instrumentTimer(toDomString(callback), source));
				} else if (isCallable(callback)) {
					const delay = typeof args[1] === 'number' && args[1] > 0 && args[1] <= MAX_DELAY ? args[1] : 0;
					let dueTime = clock ? clock.peek() + delay : 0;
					// An application that looks at the clock expects that at least the delay has passed.
					const prepare = () => {
						clock?.advanceTo(dueTime);
						dueTime += delay;
					};
					args[0] = function (this: unknown, ...callbackArgs: unknown[]) {
						if (!repeats) mapDelete(timers, id);
						return agent.run(source, callback, this, callbackArgs, { prepare });
					};
				}
				const id: unknown = apply(native, this, args);
				mapSet(timers, id, source.reg);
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
			optionsFor,
		}: { pending?: Pending; optionsFor?: (callbackArgs: unknown[], registeredIn: number) => RunOptions } = {},
	): void {
		const kind = log.stringId(kindName);
		replaceMethod(originals, owner, name, (native) => ({
			schedule(this: unknown, ...args: unknown[]) {
				const callback = args[0];
				if (!isCallable(callback)) return apply(native, this, args);
				const source = register(kind, phase);
				const registeredIn = tasks.current();
				args[0] = function (this: unknown, ...callbackArgs: unknown[]) {
					if (pending) mapDelete(pending, id);
					return agent.run(source, callback, this, callbackArgs, optionsFor?.(callbackArgs, registeredIn));
				};
				const id: unknown = apply(native, this, args);
				if (pending) mapSet(pending, id, source.reg);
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
		optionsFor(callbackArgs, registeredIn) {
			const frameTime = (callbackArgs[0] as number) + realm.clockOffset;
			const prepare = () => {
				if (clock) callbackArgs[0] = clock.frameTime(tasks.current()) - realm.clockOffset;
			};
			return { frameCallback: { frameTime, registeredIn }, prepare };
		},
	});
	replaceCancel('cancelAnimationFrame', frames);

	replaceScheduler(findOwner(global, 'requestIdleCallback'), 'requestIdleCallback', 'idle', 'task', {
		pending: idleCallbacks,
	});
	replaceCancel('cancelIdleCallback', idleCallbacks);

	replaceScheduler(findOwner(global, 'queueMicrotask'), 'queueMicrotask', 'microtask', 'microtask');
	replaceScheduler(global.Scheduler?.prototype, 'postTask', 'post-task', 'task');
}
