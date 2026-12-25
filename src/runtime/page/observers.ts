import type { Agent, Realm } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import { readOptions, type OwnChanges } from './own-changes.ts';
import { replaceConstructor, replaceMethod } from './patching.ts';
import {
	apply,
	construct,
	defineProperty,
	getOwnPropertyDescriptor,
	isCallable,
	isObject,
	type Constructor,
} from './intrinsics.ts';
import type { TurnSource } from './stack.ts';
import type { Phase } from './tasks.ts';

const OBSERVERS: Record<string, { kind: string; phase: Phase }> = {
	MutationObserver: { kind: 'mutation-observer', phase: 'microtask' },
	ResizeObserver: { kind: 'resize-observer', phase: 'frame' },
	IntersectionObserver: { kind: 'intersection-observer', phase: 'frame' },
	PerformanceObserver: { kind: 'performance-observer', phase: 'task' },
};

/** Wraps the callbacks of observers. Creating the observer is what registers the callback. */
export function installObservers(agent: Agent, realm: Realm): void {
	const { originals, stack, log } = agent;
	for (const [name, { kind: kindName, phase }] of Object.entries(OBSERVERS)) {
		const kind = log.stringId(kindName);
		replaceConstructor(originals, realm.global, name, {
			construct(native: Constructor, args: unknown[], newTarget: Constructor) {
				const callback = args[0];
				if (isCallable(callback)) {
					const source: TurnSource = { kind, reg: stack.register(kind), realm: realm.id, phase };
					args[0] = wrapCallback(agent, callback, (self, callbackArgs) =>
						agent.run(source, callback, self, callbackArgs),
					);
				}
				return construct(native, args, newTarget);
			},
		});
	}
	if (agent.dom) installObservation(agent, realm, agent.dom.ownChanges);
	// Some browsers still have the old name of the same constructor.
	const oldName = getOwnPropertyDescriptor(realm.global, 'WebKitMutationObserver');
	if (oldName) {
		defineProperty(realm.global, 'WebKitMutationObserver', { ...oldName, value: realm.global.MutationObserver });
	}
}

/** Notes what mutation observers watch, so that they don't notice the runtime's own changes. */
function installObservation({ originals }: Agent, { global }: Realm, ownChanges: OwnChanges): void {
	const { prototype } = global.MutationObserver;
	replaceMethod(originals, prototype, 'observe', (native) => ({
		observe(this: MutationObserver, ...args: unknown[]) {
			const options = args[1];
			if (isObject(options)) args[1] = readOptions(options);
			apply(native, this, args);
			// Without options, the browser throws an error.
			ownChanges.noteObserve(this, args[0] as Node, args[1] as MutationObserverInit);
		},
	}));
	replaceMethod(originals, prototype, 'disconnect', (native) => ({
		disconnect(this: MutationObserver) {
			apply(native, this, []);
			ownChanges.noteDisconnect(this);
		},
	}));
}
