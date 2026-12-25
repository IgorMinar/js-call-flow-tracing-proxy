// cspell:ignore axcd abcbd
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { align } from './alignment.ts';

/** Aligns texts. Letters that only differ in case are similar. */
function alignTexts(a: string[], b: string[]): [number, number][] {
	return align({
		lengthA: a.length,
		lengthB: b.length,
		isEqual: (x, y) => a[x] === b[y],
		score: (x, y) => (a[x] === b[y] ? 2 : a[x]!.toLowerCase() === b[y]!.toLowerCase() ? 1 : -1),
		keyA: (x) => a[x]!.codePointAt(0)! * 1000 + a[x]!.length,
		keyB: (y) => b[y]!.codePointAt(0)! * 1000 + b[y]!.length,
	});
}

const pairs = (a: string, b: string): string[] =>
	alignTexts(a.split(''), b.split('')).map(([x, y]) => (a[x] === b[y] ? a[x]! : `${a[x]}${b[y]}`));

describe('align', () => {
	it('finds what belongs together, in order', () => {
		expect(pairs('abcd', 'abcd')).toEqual(['a', 'b', 'c', 'd']);
		expect(pairs('abcd', 'axcd')).toEqual(['a', 'c', 'd']);
		expect(pairs('abcd', 'aBcd')).toEqual(['a', 'bB', 'c', 'd']);
		expect(pairs('abcbd', 'bd')).toEqual(['b', 'd']);
		expect(pairs('abc', '')).toEqual([]);
	});

	it('prefers equal elements to similar ones', () => {
		expect(pairs('xAay', 'xay')).toEqual(['x', 'a', 'y']);
	});

	it('only returns allowed pairs, in ascending order', () => {
		const letters = fc.array(fc.constantFrom('a', 'A', 'b', 'c', 'D'), { maxLength: 30 });
		fc.assert(
			fc.property(letters, letters, (a, b) => {
				let [lastA, lastB] = [-1, -1];
				for (const [x, y] of alignTexts(a, b)) {
					expect(x).toBeGreaterThan(lastA);
					expect(y).toBeGreaterThan(lastB);
					expect(a[x]!.toLowerCase()).toBe(b[y]!.toLowerCase());
					[lastA, lastB] = [x, y];
				}
			}),
		);
	});

	it('aligns long sequences without comparing everything with everything', () => {
		const long = Array.from({ length: 100_000 }, (_, index) => String.fromCodePoint(0x4e00 + (index % 20_000)));
		// Nothing is unique in the first one, and every second element is in the other one.
		const unique = Array.from({ length: 60_000 }, (_, index) => String.fromCodePoint(0x20000 + index));
		const halves = unique.filter((_, index) => index % 2 === 0);
		expect(alignTexts(unique, halves)).toHaveLength(30_000);
		expect(alignTexts(long, ['x', ...long, 'y']).length).toBeGreaterThan(90_000);
	});
});
