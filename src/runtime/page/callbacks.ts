import type { Agent, Realm } from './agent.ts';
import { getPrototypeOf, weakMapGet, weakMapSet, type Callable } from './intrinsics.ts';

/** Runs a callback of the application, with the `this` and the arguments that the browser has for it. */
type Run = (self: unknown, args: unknown[]) => unknown;

/** Creates a function that belongs to a certain realm. */
export type CallbackFactory = (run: Run) => Callable;

/** For the realm that this code runs in. */
const createCallback: CallbackFactory = (run) =>
	function (this: unknown, ...args: unknown[]) {
		return run(this, args);
	};

/** Lets `wrapCallback()` find the functions and objects of a realm. */
export function installCallbacks({ callbackFactories }: Agent, { global }: Realm): void {
	weakMapSet(callbackFactories, global.Function.prototype, createCallback);
	weakMapSet(callbackFactories, global.Object.prototype, createCallback);
}

/**
 * Creates the function that the browser gets instead of a callback. It belongs to the realm of the callback, which isn't
 * always the one whose timer or event target it is. The browser reports an error to that realm, and resolves URLs there.
 *
 * @param callback A function, or an object with a method such as `handleEvent()`.
 */
export function wrapCallback({ callbackFactories }: Agent, callback: object, run: Run): Callable {
	try {
		for (let object = getPrototypeOf(callback); object; object = getPrototypeOf(object)) {
			const factory = weakMapGet(callbackFactories, object);
			if (factory) return factory(run);
		}
	} catch {
		// The callback is a `Proxy` that doesn't allow it, for example because it's revoked. Browsers accept it anyway.
	}
	return createCallback(run);
}
