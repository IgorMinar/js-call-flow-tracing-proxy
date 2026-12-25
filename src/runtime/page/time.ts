import type { Agent, Realm } from './agent.ts';
import { replaceConstructor, replaceGetter, replaceMethod } from './patching.ts';
import { apply, construct, floor, methodOf, type Constructor } from './intrinsics.ts';

/** Shows the virtual clock to the application. */
export function installTime(agent: Agent, realm: Realm): void {
	const { originals, clock } = agent;
	if (!clock) return;
	const { global } = realm;

	const read = (): number => {
		// Reading the clock on an empty stack doesn't happen in traced code, but it must not stop the clock forever.
		if (agent.stack.isIdle()) agent.startRoot('microtask');
		return clock.read();
	};
	const today = (): number => agent.timeOrigin + floor(read());

	replaceMethod(originals, global.Performance.prototype, 'now', (native) => ({
		now(this: unknown) {
			// The native method checks `this`.
			apply(native, this, []);
			return read() - realm.clockOffset;
		},
	}));
	replaceGetter(originals, global.Performance.prototype, 'timeOrigin', (native) => ({
		timeOrigin(this: unknown) {
			apply(native, this, []);
			return agent.timeOrigin + realm.clockOffset;
		},
	}));

	const toDateString = methodOf(global.Date.prototype, 'toString');
	replaceMethod(originals, global.Date, 'now', () => ({ now: today }));
	replaceConstructor(originals, global, 'Date', {
		construct(native: Constructor, args: unknown[], newTarget: Constructor) {
			return construct(native, args.length === 0 ? [today()] : args, newTarget);
		},
		apply: (native: Constructor) => toDateString(new native(today())),
	});
}
