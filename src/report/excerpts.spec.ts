import { describe, expect, it } from 'vitest';
import { excerpt, findCalls } from './excerpts.ts';
import { SourceText } from './source-maps.ts';

describe('excerpt', () => {
	const options = { before: 1, after: 1, width: 40 };

	it('shows the lines around a range, and marks it', () => {
		const text = new SourceText('one();\nif (two) three();\nfour();\nfive();\n');
		const ranges = [
			{ offset: text.content.indexOf('three'), length: 5 },
			{ offset: text.content.indexOf('one'), length: 3 },
		];
		expect(excerpt(text, ranges, options)).toEqual([
			{ line: 1, parts: ['', 'one', '();'] },
			{ line: 2, parts: ['if (two) ', 'three', '();'] },
			{ line: 3, parts: ['four();'] },
		]);
	});

	it('leaves out the empty line at the end of a file', () => {
		const text = new SourceText('one();\n');
		expect(excerpt(text, [{ offset: 0, length: 3 }], options)).toEqual([{ line: 1, parts: ['', 'one', '();'] }]);
	});

	it.each([0, 5, 500, 994])('cuts a minified line around offset %i', (offset) => {
		const line = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(4, 'f')};`).join('');
		const parts = excerpt(new SourceText(line), [{ offset, length: 4 }], options)[0]!.parts;
		expect(parts[1]).toBe(line.slice(offset, offset + 4));
		expect(parts.join('')).toHaveLength(40);
		expect(parts[0]!.startsWith('…')).toBe(offset > 10);
		expect(parts[2]!.endsWith('…')).toBe(offset < 990);
	});
});

describe('findCalls', () => {
	const calls = (text: string, name: string): string[] =>
		findCalls(text, 0, text.length, name).map(({ offset }) => text.slice(0, offset));

	it('finds calls by the last part of the name', () => {
		expect(calls('this.cart.render(x)', 'Cart#render')).toEqual(['this.cart.']);
		expect(calls('a?.$load?.(1); $load`x`', '$load')).toEqual(['a?.', 'a?.$load?.(1); ']);
	});

	it('leaves out declarations and other names', () => {
		expect(calls('function load() {} preload(); loader(); load;', 'load')).toEqual([]);
		expect(calls('load(1)', 'main > arrow fn 1')).toEqual([]);
		expect(calls('(1)', '')).toEqual([]);
	});
});
