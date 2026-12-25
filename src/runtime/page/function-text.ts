import { strip } from '../../instrument/strip.ts';
import { HOOK_PREFIX } from '../protocol.ts';
import type { Agent, Realm } from './agent.ts';
import { originalOf, replaceMethod } from './patching.ts';
import { apply, includes, isObject } from './intrinsics.ts';

/**
 * Makes `toString()` return the text of a function as the application knows it: without trace calls, and with
 * `[native code]` for the functions that the runtime replaced. Some libraries look for that text, and others build the
 * code of a worker from functions.
 */
export function installFunctionText(agent: Agent, realm: Realm): void {
	const { originals, log } = agent;
	replaceMethod(originals, realm.global.Function.prototype, 'toString', (native) => ({
		toString(this: unknown) {
			const text: string = apply(native, isObject(this) ? originalOf(originals, this) : this, []);
			return includes(text, HOOK_PREFIX) ? log.quietly(() => strip(text)) : text;
		},
	}));
}
