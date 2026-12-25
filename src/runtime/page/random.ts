import type { Agent, Realm } from './agent.ts';
import { replaceMethod } from './patching.ts';
import { imul } from './intrinsics.ts';

/** Makes `Math.random()` return the same numbers in each recording, if the configuration has a seed. */
export function installRandom(agent: Agent, realm: Realm): void {
	const { randomSeed } = agent.config;
	if (randomSeed === undefined) return;

	// Mulberry32 (https://github.com/bryc/code, public domain).
	let state = randomSeed | 0;
	const random = (): number => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
	replaceMethod(agent.originals, realm.global.Math, 'random', () => ({ random }));
}
