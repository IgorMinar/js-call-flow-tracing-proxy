import type { Callable } from './intrinsics.ts';

/** A listener that was added with `addEventListener()`. */
export interface Listener {
	/** What the browser calls. */
	wrapper: Callable;
	reg: number;
	/** The listener ends when this signal is aborted. */
	signal: WeakRef<AbortSignal> | undefined;
}

/** What the runtime remembers about an event object. */
export interface EventInfo {
	/** The task in which the event was dispatched, if it was dispatched by the browser. */
	task: number;
	/** The time when it was dispatched, with a virtual clock. */
	time: number;
}

/**
 * What the runtime knows about events and listeners. The realms of an agent share it, because an application can add a
 * listener with the function of one realm and remove it with the function of another. It doesn't keep anything alive.
 */
export interface EventRegistry {
	events: WeakMap<object, EventInfo>;
	/** By target, then by event type and phase, then by the application's callback. */
	listeners: WeakMap<object, Map<string, WeakMap<object, Listener>>>;
	/** The registrations of the listeners that a signal can still remove, by signal. */
	abortable: WeakMap<object, Map<number, true>>;
	/** The application's functions, by the functions that the browser got for `onclick` and similar properties. */
	handlers: WeakMap<object, Callable>;
	/** The registrations of these properties, by target, then by event type. */
	handlerRegistrations: WeakMap<object, Map<string, number>>;
	/** The browser's accessors of these properties, by the object that has them, then by name. */
	handlerAccessors: WeakMap<object, Record<string, HandlerAccessors>>;
	/** The code of the attributes such as `onclick` that have been instrumented, by document, then by element. */
	handlerAttributes: WeakMap<object, WeakMap<object, Record<string, string>>>;
	/** Whether the application uses such attributes, so that it's worth to look for them in new elements. */
	hasHandlerAttributes: boolean;
}

export interface HandlerAccessors {
	get: Callable;
	set: Callable;
}

/** Creates an empty registry for an agent. */
export function createEventRegistry(): EventRegistry {
	return {
		events: new WeakMap(),
		listeners: new WeakMap(),
		abortable: new WeakMap(),
		handlers: new WeakMap(),
		handlerRegistrations: new WeakMap(),
		handlerAccessors: new WeakMap(),
		handlerAttributes: new WeakMap(),
		hasHandlerAttributes: false,
	};
}
