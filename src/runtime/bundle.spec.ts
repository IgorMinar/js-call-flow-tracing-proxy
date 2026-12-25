import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { bundleRuntime } from './bundle.ts';

describe('bundleRuntime()', () => {
	it('returns one classic script that fits into an inline script', async () => {
		const code = await bundleRuntime();
		expect(() => new Script(code)).not.toThrow();
		expect(code).not.toMatch(/<\/script|<!--|[^\0-\x7f]/i);
		// It's part of every page. A new dependency by accident should be noticed.
		expect(code.length).toBeLessThan(210_000);
	});
});
