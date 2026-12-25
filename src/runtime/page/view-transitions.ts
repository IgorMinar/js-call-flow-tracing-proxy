import type { Agent, Realm } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import { apply, isCallable, isObject } from './intrinsics.ts';
import { replaceMethod } from './patching.ts';
import type { TurnSource } from './stack.ts';

/** Wraps the callback of `startViewTransition()`, which the browser calls later, after it captured the old state. */
export function installViewTransitions(agent: Agent, realm: Realm): void {
	const { originals, stack, log } = agent;
	const { global } = realm;
	const kind = log.stringId('view-transition');
	// Some browsers also have it for a single element.
	for (const owner of [global.Document?.prototype, global.Element?.prototype]) {
		replaceMethod(originals, owner, 'startViewTransition', (native) => ({
			startViewTransition(this: unknown, ...args: unknown[]) {
				const options = args[0];
				const isOptions = isObject(options) && !isCallable(options);
				const update: unknown = isOptions ? (options as { update?: unknown }).update : options;
				if (!isCallable(update)) return apply(native, this, args);
				const source: TurnSource = { kind, reg: stack.register(kind), realm: realm.id, phase: 'task' };
				const callback = wrapCallback(agent, update, (self, callbackArgs) =>
					agent.run(source, update, self, callbackArgs),
				);
				args[0] = isOptions ? { __proto__: options, update: callback } : callback;
				return apply(native, this, args);
			},
		}));
	}
}
