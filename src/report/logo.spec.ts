import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LOGO } from './logo.ts';

it('is the same in the README and in reports', () => {
	expect(readFileSync(new URL('../../docs/logo.svg', import.meta.url), 'utf8')).toBe(`${LOGO}\n`);
});
