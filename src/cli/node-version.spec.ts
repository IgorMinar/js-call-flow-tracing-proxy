import { expect, it } from 'vitest';
import { SUPPORTED_NODE } from '../tool.ts';
import { isInRange } from './node-version.ts';

it.each([
	['20.19.0', false],
	['22.9.0', false],
	['22.21.0', true],
	['22.100.1', true],
	['23.11.0', false],
	['24.10.9', false],
	['24.11.0', true],
	['26.0.0', true],
	['28.1.0', true],
])('knows whether Node.js %s is supported', (version, expected) => {
	expect(isInRange(version, '^22.21.0 || ^24.11.0 || >=26.0.0')).toBe(expected);
});

it('understands package.json', () => {
	expect(isInRange(process.versions.node, SUPPORTED_NODE)).toBe(true);
	expect(isInRange('20.19.0', SUPPORTED_NODE)).toBe(false);
});
