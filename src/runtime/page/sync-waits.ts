import type { Agent, Realm } from './agent.ts';
import { replaceMethod } from './patching.ts';
import { apply, isObject, weakMapGet, weakMapSet } from './intrinsics.ts';

/**
 * Wraps the functions that make the application wait without going back to the event loop. Time passes meanwhile, and
 * Firefox runs other tasks of the page.
 */
export function installSyncWaits(agent: Agent, { global }: Realm): void {
	const { originals } = agent;
	const requests: object | undefined = global.XMLHttpRequest?.prototype;
	const isSynchronous = new WeakMap<object, boolean>();

	replaceMethod(originals, requests, 'open', (native) => ({
		open(this: unknown, ...args: unknown[]) {
			apply(native, this, args);
			if (isObject(this)) weakMapSet(isSynchronous, this, args.length > 2 && !args[2]);
		},
	}));
	replaceMethod(originals, requests, 'send', (native) => ({
		send(this: unknown, ...args: unknown[]) {
			if (!isObject(this) || !weakMapGet(isSynchronous, this)) return apply(native, this, args);
			return agent.wait(() => apply(native, this, args));
		},
	}));

	const replaceWait = (owner: object | undefined, name: string): void =>
		replaceMethod(originals, owner, name, (native) => ({
			wait(this: unknown, ...args: unknown[]) {
				return agent.wait(() => apply(native, this, args));
			},
		}));
	for (const name of ['alert', 'confirm', 'prompt', 'print']) replaceWait(global.document && global, name);
	replaceWait(global.Atomics, 'wait');
}
