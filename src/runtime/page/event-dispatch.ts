import type { Agent, Realm } from './agent.ts';
import type { EventInfo } from './event-registry.ts';
import { getterOf, replaceGetter } from './patching.ts';
import { apply, isObject, methodOf, slice, weakMapGet, weakMapSet, type Callable } from './intrinsics.ts';
import type { TurnSource } from './stack.ts';

/**
 * Calls a listener. The browser does that on an empty stack, and also while the application dispatches an event itself,
 * for example with `element.click()`.
 *
 * @param args The arguments from the browser. The first one is an event, except for `onerror`.
 */
export type Dispatch = (source: TurnSource, listener: Callable, self: unknown, args: unknown[]) => unknown;

/** Prepares a realm for events. The other modules use the result to call the application's listeners. */
export function installEventDispatch(agent: Agent, realm: Realm): Dispatch {
	const { stack, log, clock, tasks, eventRegistry, originals } = agent;
	const { global } = realm;
	const { events } = eventRegistry;
	const eventPrototype = global.Event.prototype;
	const targetOf = getterOf(eventPrototype, 'target')!;
	const typeOf = getterOf(eventPrototype, 'type')!;
	const currentEvent = getterOf(global, 'event');
	const describe = createTargetDescription(global);

	function infoOf(event: object): EventInfo {
		let info = weakMapGet(events, event);
		if (!info) weakMapSet(events, event, (info = { task: 0, time: clock ? clock.peek() : 0 }));
		return info;
	}

	/** The browser runs all listeners of an event in one task, with a microtask checkpoint after each. */
	function startRoot(event: object | undefined): void {
		const task = event && weakMapGet(events, event)?.task;
		if (task) {
			tasks.reenter(task);
			agent.startRoot('microtask');
		} else {
			agent.startRoot('task');
			if (event) infoOf(event).task = tasks.current();
		}
	}

	function targetLabel(event: object): number {
		return log.stringId(log.quietly(() => describe(targetOf(event))));
	}

	function isEvent(value: unknown): value is object {
		try {
			return isObject(value) && !!typeOf(value);
		} catch {
			return false;
		}
	}

	realm.findExternalCause = (handlerEvent) => {
		// Browsers don't set `window.event` while they call a handler in a shadow tree.
		const event = isEvent(handlerEvent) ? handlerEvent : currentEvent?.(global);
		if (!isObject(event)) return undefined;
		return { kind: log.stringId(`event:${typeOf(event)}`), label: targetLabel(event) };
	};

	if (clock) {
		// Applications compare it with `performance.now()`. Vue 2 ignores events that seem older than their listener.
		replaceGetter(originals, eventPrototype, 'timeStamp', (native) => ({
			timeStamp(this: object) {
				apply(native, this, []);
				return infoOf(this).time - realm.clockOffset;
			},
		}));
	}

	return (source, listener, self, args) => {
		if (agent.isStopped()) return;
		const event = isObject(args[0]) ? args[0] : undefined;
		const isRoot = stack.isIdle();
		if (isRoot) startRoot(event);
		else if (event && clock) infoOf(event);
		const depth = stack.beginTurn(source, isRoot && event && source.reg === 0 ? targetLabel(event) : 0);
		try {
			return apply(listener, self, args);
		} finally {
			stack.endTurn(depth);
		}
	};
}

/** Returns a function that describes an event's target, for example `button#save`. */
function createTargetDescription(global: Realm['global']): (target: unknown) => string {
	const nameOf = getterOf(global.Element?.prototype, 'localName');
	const idOf = getterOf(global.Element?.prototype, 'id');
	const typeTagOf = methodOf(Object.prototype, 'toString');

	return (target) => {
		if (!isObject(target)) return '';
		const type = slice(typeTagOf(target), 8, -1);
		if (type === 'Window') return 'window';
		if (type === 'HTMLDocument' || type === 'Document') return 'document';
		try {
			const id = idOf!(target);
			return `${nameOf!(target)}${id && `#${id}`}`;
		} catch {
			// It isn't an element.
			return type;
		}
	};
}
