import type { RealmGlobal } from './agent.ts';
import { append, methodOf, weakMapGet, weakMapSet } from './intrinsics.ts';

type Listener = (event: Event) => void;

/** The runtime's own listeners on windows. The application's functions for listeners know nothing about them. */
export interface OwnListeners {
	/** They're the first ones to get an event, because they are capturing and the runtime starts first. */
	add(window: RealmGlobal, type: string, listener: Listener): void;
	/** `document.open()` removes all listeners of the window. This brings them back, if they are gone. */
	restore(window: RealmGlobal): void;
}

export function createOwnListeners(global: RealmGlobal): OwnListeners {
	const addListener = methodOf(global.EventTarget.prototype, 'addEventListener');
	const added = new WeakMap<object, { type: string; listener: Listener }[]>();

	return {
		add(window, type, listener) {
			addListener(window, type, listener, true);
			const listeners = weakMapGet(added, window) ?? [];
			append(listeners, { type, listener });
			weakMapSet(added, window, listeners);
		},
		restore(window) {
			const listeners = weakMapGet(added, window) ?? [];
			for (let i = 0; i < listeners.length; i++) {
				const { type, listener } = listeners[i]!;
				addListener(window, type, listener, true);
			}
		},
	};
}
