import type { RealmGlobal } from './agent.ts';
import { append, isObject, methodOf, toDomString, weakMapDelete, weakMapGet, weakMapSet } from './intrinsics.ts';
import { getterOf } from './patching.ts';

/**
 * Hides what the runtime changes in the application's elements from the application's mutation observers.
 *
 * While the runtime changes an element, the observers that would notice it watch something that never happens. They keep
 * the records that they already have. It wouldn't be enough to remove records later: the first one decides when the
 * browser calls the observers, so they would run before promise reactions that were queued earlier.
 *
 * One case isn't covered. If the application removes an element, its observers still get what happens in there until the
 * end of the task, but they forget it when they start to watch something else.
 */
export interface OwnChanges {
	/** Calls a function that changes attributes of the element. */
	hideAttributes(element: Element, change: () => void): void;
	/** Calls a function that replaces children of the element. */
	hideChildren(element: Element, change: () => void): void;
	/** Called when an observer of the application starts to watch a node, with options from `readOptions()`. */
	noteObserve(observer: MutationObserver, node: Node, options: MutationObserverInit): void;
	/** Called when it stops to watch anything. */
	noteDisconnect(observer: MutationObserver): void;
}

/** The time until an observer's `disconnect()`. After that, a node must not keep the observer alive anymore. */
interface Session {
	observer: MutationObserver | undefined;
}

interface Registration {
	readonly session: Session;
	options: MutationObserverInit;
}

/** Elements and documents have no such data themselves. */
const NOTHING = { __proto__: null, characterData: true } as MutationObserverInit;

export function createOwnChanges(global: RealmGlobal): OwnChanges {
	const observe = methodOf(global.MutationObserver.prototype, 'observe');
	const parentOf = getterOf(global.Node.prototype, 'parentNode')!;
	const sessions = new WeakMap<MutationObserver, Session>();
	const registrations = new WeakMap<Node, Registration[]>();

	function hide(element: Element, type: 'attributes' | 'childList', change: () => void): void {
		const steps: (() => void)[] = [];
		for (let node: Node | null = element; node; node = parentOf(node)) {
			const list = weakMapGet(registrations, node) ?? [];
			for (let i = 0; i < list.length; i++) blind(node, list[i]!);
		}
		try {
			change();
		} finally {
			for (let i = 0; i < steps.length; i++) steps[i]!();
		}

		function blind(node: Node, registration: Registration): void {
			const { session, options } = registration;
			if (!session.observer || !options[type] || (node !== element && !options.subtree)) return;
			observe(session.observer, node, NOTHING);
			// The change can run code of a custom element, which can change the observer.
			append(steps, () => session.observer && observe(session.observer, node, registration.options));
		}
	}

	return {
		hideAttributes: (element, change) => hide(element, 'attributes', change),
		hideChildren: (element, change) => hide(element, 'childList', change),
		noteObserve(observer, node, options) {
			let session = weakMapGet(sessions, observer);
			if (!session) weakMapSet(sessions, observer, (session = { observer }));
			const active: Registration[] = [];
			const list = weakMapGet(registrations, node) ?? [];
			let isKnown = false;
			for (let i = 0; i < list.length; i++) {
				const registration = list[i]!;
				if (registration.session === session) {
					registration.options = options;
					isKnown = true;
				}
				if (registration.session.observer) append(active, registration);
			}
			if (!isKnown) append(active, { session, options });
			weakMapSet(registrations, node, active);
		},
		noteDisconnect(observer) {
			const session = weakMapGet(sessions, observer);
			if (session) session.observer = undefined;
			weakMapDelete(sessions, observer);
		},
	};
}

const ITERATOR: typeof Symbol.iterator = Symbol.iterator;
/** In the order in which browsers read them. */
const FLAGS = [
	'attributeOldValue',
	'attributes',
	'characterData',
	'characterDataOldValue',
	'childList',
	'subtree',
] as const;

/** Copies the options of `observe()`. It reads them like a browser, because they can be read only once. */
export function readOptions(options: MutationObserverInit): MutationObserverInit {
	const copy: MutationObserverInit = { __proto__: null } as MutationObserverInit;
	const filter: unknown = options.attributeFilter;
	if (filter !== undefined) copy.attributeFilter = isObject(filter) ? copyStrings(filter) : (filter as never);
	for (let i = 0; i < FLAGS.length; i++) {
		const value: unknown = options[FLAGS[i]!];
		if (value !== undefined) copy[FLAGS[i]!] = !!value;
	}
	if (copy.attributeFilter || copy.attributeOldValue !== undefined) copy.attributes ??= true;
	return copy;
}

/** Browsers take any iterable. This one doesn't need the iterator of arrays, which the application can replace. */
function copyStrings(list: object): string[] {
	const strings: string[] = [];
	for (const item of list as Iterable<unknown>) append(strings, toDomString(item));
	const iterable: Iterable<string> = {
		[ITERATOR]() {
			let i = 0;
			return { next: () => ({ done: i >= strings.length, value: strings[i++]! }) };
		},
	};
	return iterable as string[];
}
