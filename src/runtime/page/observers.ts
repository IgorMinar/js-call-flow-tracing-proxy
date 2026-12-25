import type { Agent, Realm } from './agent.ts';
import { replaceConstructor } from './patching.ts';
import { construct, defineProperty, getOwnPropertyDescriptor, isCallable, type Constructor } from './intrinsics.ts';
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
					args[0] = function (this: unknown, ...callbackArgs: unknown[]) {
						return agent.run(source, callback, this, callbackArgs);
					};
				}
				return construct(native, args, newTarget);
			},
		});
	}
	// Some browsers still have the old name of the same constructor.
	const oldName = getOwnPropertyDescriptor(realm.global, 'WebKitMutationObserver');
	if (oldName) {
		defineProperty(realm.global, 'WebKitMutationObserver', { ...oldName, value: realm.global.MutationObserver });
	}
}
