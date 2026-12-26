import { describe, expect, it } from 'vitest';
import { defaultLabel, versionNames } from './default-label.ts';

describe('versionNames', () => {
	const [urlA, urlB] = ['http://localhost:3000/', 'http://localhost:4000/shop?token=secret'];

	it('says A and B unless the user chose a label', () => {
		const [a, b] = [urlA, urlB].map((url) => ({ url, label: defaultLabel(url) })) as [never, never];
		expect(versionNames(a, b)).toEqual({ a: 'A', b: 'B' });
		expect(versionNames({ url: urlA, label: 'before' }, b)).toEqual({ a: '"before"', b: 'B' });
	});

	it("doesn't call both versions the same", () => {
		const same = { url: urlA, label: 'proxy' };
		expect(versionNames(same, { url: urlB, label: 'proxy' })).toEqual({ a: 'A', b: 'B' });
	});

	it("doesn't show the query", () => {
		expect(defaultLabel(urlB)).toMatch(/^localhost:4000\/shop \(query [\da-f]{4}\)$/);
	});
});
