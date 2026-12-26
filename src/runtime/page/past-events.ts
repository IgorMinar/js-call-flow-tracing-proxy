import type { RealmGlobal } from './agent.ts';
import { mapGet, mapSet, weakMapDelete, weakMapGet, weakMapSet } from './intrinsics.ts';
import type { OwnListeners } from './own-listeners.ts';
import { getterOf } from './patching.ts';

/**
 * Remembers which events of a page's life have already happened. They usually happen only once, so a listener that is
 * added afterwards never runs. That's hard to see in a recording, because such a listener looks like any other.
 */
export interface PastEvents {
	/** Watches a window, whose browser events the runtime gets first. */
	watch(window: RealmGlobal): void;
	/** Called before the application dispatches an event itself, as frameworks do that emulate a page. */
	onDispatch(target: unknown, event: unknown): void;
	has(target: object, type: string): boolean;
	/** The window shows another document. */
	forget(window: RealmGlobal): void;
}

/** How far such an event bubbles at most, from an element that stands for `<html>`. */
const MAX_ANCESTORS = 5;

export function createPastEvents(global: RealmGlobal, ownListeners: OwnListeners): PastEvents {
	const past = new WeakMap<object, Map<string, true>>();
	const typeOf = getterOf(global.Event.prototype, 'type')!;
	const parentOf = getterOf(global.Node?.prototype, 'parentNode');

	function add(target: object, type: string): void {
		let types = weakMapGet(past, target);
		if (!types) weakMapSet(past, target, (types = new Map()));
		mapSet(types, type, true);
	}

	return {
		watch(window) {
			if (!window.document) return;
			ownListeners.add(window, 'load', () => add(window, 'load'));
			ownListeners.add(window, 'pageshow', () => add(window, 'pageshow'));
			ownListeners.add(window, 'DOMContentLoaded', () => {
				add(window, 'DOMContentLoaded');
				add(window.document, 'DOMContentLoaded');
			});
		},
		onDispatch(target, event) {
			try {
				const type: unknown = typeOf(event);
				// The event `load` doesn't bubble, and elements such as images can have it several times.
				if (type !== 'DOMContentLoaded') return;
				let node: unknown = target ?? global;
				for (let i = 0; node && i < MAX_ANCESTORS; i++) {
					add(node as object, type);
					node = parentOf?.(node);
				}
			} catch {
				// It isn't an event, which the browser complains about, or the target isn't a node.
			}
		},
		has(target, type) {
			const types = weakMapGet(past, target);
			return !!types && mapGet(types, type) === true;
		},
		forget(window) {
			weakMapDelete(past, window);
		},
	};
}
