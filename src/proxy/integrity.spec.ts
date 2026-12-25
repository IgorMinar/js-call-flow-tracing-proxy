import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { matchesIntegrity } from './integrity.ts';

const bytes = Buffer.from('a()');
const hash = (algorithm: string, content: string | Buffer = bytes): string =>
	`${algorithm}-${createHash(algorithm).update(content).digest('base64')}`;

test.each([
	['one hash', hash('sha256'), true],
	['another hash', hash('sha256', 'b()'), false],
	['one of several hashes', `${hash('sha384', 'b()')} ${hash('sha384')}`, true],
	['only a weaker hash that matches', `${hash('sha256')} ${hash('sha512', 'b()')}`, false],
	['options', `${hash('sha512')}?option`, true],
	['nothing', '', true],
	['an unknown algorithm, which browsers ignore', 'md5-abc', true],
])('%s', (_name, integrity, expected) => {
	expect(matchesIntegrity(bytes, integrity)).toBe(expected);
});
