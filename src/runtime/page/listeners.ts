import type { Agent, Realm } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import type { Dispatch } from './event-dispatch.ts';
import type { Listener } from './event-registry.ts';
import { getterOf, replaceMethod } from './patching.ts';
import {
	apply,
	deref,
	isCallable,
	isObject,
	mapDelete,
	mapForEach,
	mapGet,
	mapSet,
	methodOf,
	toDomString,
	weakMapDelete,
	weakMapGet,
	weakMapSet,
} from './intrinsics.ts';
import type { TurnSource } from './stack.ts';

/**
 * Wraps `addEventListener()` and `removeEventListener()`.
 *
 * The browser identifies a listener by its function, so the same function gets the same wrapper, as long as it's the
 * same target, event and phase. Then adding a listener twice, and removing it, work as before.
 */
export function installListeners(agent: Agent, realm: Realm, dispatch: Dispatch): void {
	const { originals, stack, log, eventRegistry, pastEvents } = agent;
	const { global } = realm;
	const { WeakRef } = global;
	const prototype = global.EventTarget.prototype;
	const addListener = methodOf(prototype, 'addEventListener');
	const isAborted = getterOf(global.AbortSignal.prototype, 'aborted')!;

	/** The listeners of a target for one event type and phase, by callback. */
	function listenersOf(target: object, type: string, isCapturing: boolean): WeakMap<object, Listener> {
		const key = `${isCapturing ? 'capture' : 'bubble'} ${type}`;
		let byKey = weakMapGet(eventRegistry.listeners, target);
		if (!byKey) weakMapSet(eventRegistry.listeners, target, (byKey = new Map()));
		let listeners = mapGet(byKey, key);
		if (!listeners) mapSet(byKey, key, (listeners = new WeakMap()));
		return listeners;
	}

	function isActive({ signal }: Listener): boolean {
		const target = signal && deref(signal);
		return !target || !isAborted(target);
	}

	/** Makes sure that it's recorded when a signal removes a listener. */
	function watchSignal(signal: AbortSignal, reg: number): void {
		let registrations = weakMapGet(eventRegistry.abortable, signal);
		if (!registrations) {
			weakMapSet(eventRegistry.abortable, signal, (registrations = new Map()));
			addListener(signal, 'abort', () => onAbort(signal));
		}
		mapSet(registrations, reg, true);
	}

	function onAbort(signal: object): void {
		const registrations = weakMapGet(eventRegistry.abortable, signal);
		// The application can dispatch the event itself. That doesn't remove any listeners.
		if (!registrations || !isAborted(signal)) return;
		weakMapDelete(eventRegistry.abortable, signal);
		mapForEach(registrations, (_, reg) => stack.cancel(reg));
	}

	/** The signal can't remove this listener anymore. */
	function unwatchSignal({ signal, reg }: Listener): void {
		const target = signal && deref(signal);
		const registrations = target && weakMapGet(eventRegistry.abortable, target);
		if (registrations) mapDelete(registrations, reg);
	}

	replaceMethod(originals, prototype, 'addEventListener', (native) => ({
		addEventListener(this: unknown, ...args: unknown[]) {
			const callback = args[1];
			// Without `this`, the browser uses the global object.
			const target = this ?? global;
			if (!isObject(callback) || !isObject(target)) return apply(native, this, args);

			const type = (args[0] = toDomString(args[0]));
			const options = readOptions(args[2]);
			if (isObject(args[2])) args[2] = options;
			const listeners = listenersOf(target, type, !!options.capture);
			const existing = weakMapGet(listeners, callback);
			if (existing && isActive(existing)) {
				args[1] = existing.wrapper;
				return apply(native, this, args);
			}

			const { once: isOnce, signal } = options;
			const kind = log.stringId(`on:${type}`);
			const source: TurnSource = { kind, reg: 0, realm: realm.id, phase: 'task' };
			const wrapper = (args[1] = wrapCallback(agent, callback, (self, eventArgs) => {
				// It can stop the event, so that the runtime's own listener doesn't get it.
				if (type === 'abort') onAbort(self as object);
				if (isOnce) {
					unwatchSignal(listener);
					weakMapDelete(listeners, callback);
				}
				if (isCallable(callback)) return dispatch(source, callback, self, eventArgs);
				const { handleEvent } = callback as { handleEvent?: unknown };
				if (isCallable(handleEvent)) return dispatch(source, handleEvent, callback, eventArgs);
				throw new global.TypeError('The listener has no handleEvent() method');
			}));
			apply(native, this, args);
			if (signal && isAborted(signal)) return;

			source.reg = stack.register(kind);
			if (pastEvents.has(target, type)) stack.markLate(source.reg);
			if (source.reg === 0) source.kind = log.stringId(`event:${type}`);
			const listener = { wrapper, reg: source.reg, signal: signal && new WeakRef(signal) };
			weakMapSet(listeners, callback, listener);
			if (signal && source.reg !== 0) watchSignal(signal, source.reg);
		},
	}));

	replaceMethod(originals, prototype, 'removeEventListener', (native) => ({
		removeEventListener(this: unknown, ...args: unknown[]) {
			const callback = args[1];
			const target = this ?? global;
			if (isObject(callback) && isObject(target)) {
				const type = (args[0] = toDomString(args[0]));
				const capture = isObject(args[2]) ? (args[2] as EventListenerOptions).capture : args[2];
				if (isObject(args[2])) args[2] = { __proto__: null, capture };
				const listeners = listenersOf(target, type, !!capture);
				const listener = weakMapGet(listeners, callback);
				if (listener) {
					unwatchSignal(listener);
					weakMapDelete(listeners, callback);
					stack.cancel(listener.reg);
					args[1] = listener.wrapper;
				}
			}
			return apply(native, this, args);
		},
	}));
}

/** Reads the options once, and in the same order as the browser, because they can have getters. */
function readOptions(value: unknown): AddEventListenerOptions {
	if (!isObject(value)) return { __proto__: null, capture: !!value } as AddEventListenerOptions;
	const { capture, once, passive, signal }: AddEventListenerOptions = value;
	const options = { __proto__: null, capture, once } as AddEventListenerOptions;
	// Without a value, the browser decides.
	if (passive !== undefined) options.passive = passive;
	if (signal !== undefined) options.signal = signal;
	return options;
}
