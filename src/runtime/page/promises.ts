import type { Agent, Realm } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import { replaceMethod } from './patching.ts';
import { apply, isCallable, type Callable } from './intrinsics.ts';
import type { TurnSource } from './stack.ts';

/**
 * Wraps `then()`, which the browser also uses for `catch()`, `finally()`, `Promise.all()` and similar. `await` doesn't
 * use it. The instrumented code takes care of that.
 */
export function installPromises(agent: Agent, realm: Realm): void {
	const { originals, stack, log } = agent;
	const kind = log.stringId('then');

	const createReaction = (source: TurnSource, handler: Callable): Callable =>
		wrapCallback(agent, handler, (_, args) => agent.run(source, handler, undefined, args));

	replaceMethod(originals, realm.global.Promise.prototype, 'then', (native) => ({
		// oxlint-disable-next-line unicorn/no-thenable -- This object only holds the method. Nobody awaits it.
		then(this: unknown, ...args: unknown[]) {
			const onFulfilled = args[0];
			const onRejected = args[1];
			if (isCallable(onFulfilled) || isCallable(onRejected)) {
				const source: TurnSource = { kind, reg: stack.register(kind), realm: realm.id, phase: 'microtask' };
				if (isCallable(onFulfilled)) args[0] = createReaction(source, onFulfilled);
				if (isCallable(onRejected)) args[1] = createReaction(source, onRejected);
			}
			return apply(native, this, args);
		},
	}));
}
