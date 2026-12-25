import { createHash } from 'node:crypto';

/**
 * Checks bytes against the value of an `integrity` attribute, with the browser's rules: only the strongest algorithm
 * counts, any of its hashes may match, and a value without a known hash allows everything.
 */
export function matchesIntegrity(bytes: Uint8Array, integrity: string): boolean {
	const hashes = [...integrity.matchAll(/(?:^|\s)(sha256|sha384|sha512)-([^\s?]+)/gi)].map(
		([, algorithm = '', hash = '']) => ({ algorithm: algorithm.toLowerCase(), hash }),
	);
	const strongest = hashes
		.map(({ algorithm }) => algorithm)
		.sort()
		.at(-1);
	if (!strongest) return true;
	const actual = createHash(strongest).update(bytes).digest('base64');
	return hashes.some(({ algorithm, hash }) => {
		return algorithm === strongest && hash.replaceAll('-', '+').replaceAll('_', '/') === actual;
	});
}
