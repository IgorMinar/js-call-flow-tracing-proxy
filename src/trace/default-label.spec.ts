import { describe, expect, it } from 'vitest';
import { defaultLabel, parseLabel, versionNames } from './default-label.ts';

describe('versionNames', () => {
	const [urlA, urlB] = ['http://localhost:3000/', 'http://localhost:4000/shop?token=secret'];

	it('says A and B unless the user chose a label', () => {
		const [a, b] = [urlA, urlB].map((url) => ({ url, label: defaultLabel(url) })) as [never, never];
		expect(versionNames(a, b)).toEqual({ a: 'A', b: 'B', short: { a: 'A', b: 'B' } });
		const before = { url: urlA, label: 'before' };
		expect(versionNames(before, b)).toEqual({ a: '"before"', b: 'B', short: { a: 'before', b: 'B' } });
	});

	it("doesn't call both versions the same", () => {
		const same = { url: urlA, label: 'proxy' };
		expect(versionNames(same, { url: urlB, label: 'proxy' })).toMatchObject({ a: 'A', b: 'B' });
		const [one, two] = ['proxy (one)', 'proxy (two)'].map((label) => ({ url: urlA, label })) as [never, never];
		expect(versionNames(one, two)).toEqual({ a: 'A', b: 'B', short: { a: 'A', b: 'B' } });
	});

	it('uses a shortcut where there is little room', () => {
		const native = { url: urlA, label: 'native' };
		expect(versionNames(native, { url: urlB, label: 'web fragment (wf)' })).toEqual({
			a: '"native"',
			b: '"web fragment"',
			short: { a: 'native', b: 'wf' },
		});
		// The same shortcut for both would say nothing.
		const [before, after] = ['before (x)', 'after (x)'].map((label) => ({ url: urlA, label })) as [never, never];
		expect(versionNames(before, after).short).toEqual({ a: 'before', b: 'after' });
	});

	it.each([
		['web fragment (wf)', { name: 'web fragment', shortcut: 'wf' }],
		['web fragment(wf)', { name: 'web fragment', shortcut: 'wf' }],
		['(wf)', { name: '(wf)' }],
		['before (the large change)', { name: 'before (the large change)' }],
		['before () after', { name: 'before () after' }],
	])('reads the label %s', (label, expected) => {
		expect(parseLabel(label)).toEqual(expected);
	});

	it("doesn't show the query", () => {
		expect(defaultLabel(urlB)).toMatch(/^localhost:4000\/shop \(query [\da-f]{4}\)$/);
	});
});
