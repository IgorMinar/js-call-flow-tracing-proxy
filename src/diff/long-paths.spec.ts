import { describe, expect, it } from 'vitest';
import { lengthOf, shortenPath } from './long-paths.ts';
import type { PathStep } from './types.ts';

/** `f1 f2 ~timeout f3 (4)` */
function pathOf(text: string): PathStep[] {
	return text.split(' ').map((word): PathStep => {
		if (word.startsWith('~')) return { type: 'async', cause: word.slice(1) };
		if (word.startsWith('(')) return { type: 'left-out', count: Number(word.slice(1, -1)) };
		return { type: 'root', label: word };
	});
}

function textOf(path: PathStep[]): string {
	return path
		.map((step) => {
			if (step.type === 'left-out') return `(${step.count})`;
			return step.type === 'async' ? `~${step.cause}` : step.type === 'root' ? step.label : step.fn.name;
		})
		.join(' ');
}

describe('shortenPath()', () => {
	const limits = { innermost: 2, outermost: 1, hops: 2 };

	it.each([
		['a short path', 'a b c', 'a b c'],
		['a long one', 'a b c d e f', 'a b (3) f'],
		['async hops, with the steps next to them', 'a b c d ~then e f g h', 'a b (1) d ~then e (2) h'],
		['hops next to each other', 'a b c ~then d ~timeout e f g', 'a b c ~then d ~timeout e (1) g'],
		['a hop right after the innermost steps', 'a b ~then c d e', 'a b ~then c (1) e'],
		['a hop right before the outermost step', 'a b c d ~then e', 'a b (1) d ~then e'],
		['only the innermost hops', 'a b c ~1 d ~2 e f ~3 g h', 'a b c ~1 d ~2 e (3) h'],
		['a hop that is the last of the innermost steps', 'a ~then b c d e', 'a ~then b (2) e'],
		['a path that was shortened before', 'a b c (10) d e', 'a b (12) e'],
	])('shortens %s', (_, before, after) => {
		const path = pathOf(before);
		const shortened = shortenPath(path, limits);
		expect(textOf(shortened)).toBe(after);
		expect(lengthOf(shortened)).toBe(lengthOf(path));
	});

	it('keeps what is before a hop that is the first of the outermost steps', () => {
		const path = shortenPath(pathOf('a b c d e ~await f'), { ...limits, outermost: 2 });
		expect(textOf(path)).toBe('a b (2) e ~await f');
	});
});
