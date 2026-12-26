import { describe, expect, it } from 'vitest';
import { divergedReport, equivalentReport } from '../report/test-fixtures.ts';
import { markTiming, orderByDoubt } from './doubt.ts';
import type { DiffReport, Finding, FunctionRef, PathStep } from './types.ts';

const fn = (name: string): FunctionRef => ({
	name,
	location: { script: 'x', url: 'http://a.test/x.js', line: 1, column: 1 },
});
const step = (name: string): PathStep => ({ type: 'call', fn: fn(name) });
const finding = (name: string, called: string, more: Partial<Finding> = {}): Finding => ({
	kind: 'missing',
	side: 'a',
	in: step(name),
	a: fn(called),
	path: [step(name)],
	inLoop: false,
	contexts: 1,
	...more,
});
const reportWith = (findings: Finding[], more: Partial<DiffReport> = {}): DiffReport => ({
	...divergedReport(),
	repeats: [],
	noise: [],
	findings,
	...more,
});
const shown = ({ findings }: DiffReport): unknown[] =>
	findings.map(({ a, doubt, consequenceOf }) => [a?.name, doubt, consequenceOf]);

describe('orderByDoubt()', () => {
	it('starts with likely bugs, ends with results, and keeps pointing to the same causes', () => {
		const findings = [
			finding('f', 'race', { doubt: 'timing' }),
			finding('f', 'result', { consequenceOf: 0 }),
			finding('f', 'shell', { doubt: 'extra-code' }),
			finding('f', 'bug'),
			finding('f', 'other', { consequenceOf: 3 }),
		];
		expect(shown(reportWith(orderByDoubt(findings)))).toEqual([
			['bug', undefined, undefined],
			['shell', 'extra-code', undefined],
			['race', 'timing', undefined],
			['result', undefined, 2],
			['other', undefined, 0],
		]);
	});
});

describe('markTiming()', () => {
	it('marks what is gone when the user waits, and what stays is no result of it', () => {
		const report = reportWith([
			finding('f', 'race'),
			finding('g', 'bug'),
			finding('h', 'stays', { consequenceOf: 0 }),
			finding('h', 'gone', { consequenceOf: 0 }),
		]);
		markTiming(report, reportWith([finding('g', 'bug'), finding('h', 'stays')]));
		expect(shown(report)).toEqual([
			['bug', undefined, undefined],
			['stays', undefined, undefined],
			['race', 'timing', undefined],
			['gone', 'timing', 2],
		]);
	});

	it('marks everything if nothing is left', () => {
		const report = reportWith([finding('f', 'race')]);
		markTiming(report, equivalentReport());
		expect(report.findings[0]!.doubt).toBe('timing');
	});

	it('is careful: something similar, noise at the same place, or an unclear result is no proof', () => {
		const others: Partial<DiffReport>[] = [
			{ findings: [finding('f', 'other', { kind: 'replaced', b: fn('race') })] },
			{ repeats: [{ in: step('f'), fn: fn('race'), a: [1, 1], b: [2, 2] }] },
			{ noise: [{ path: [{ type: 'async', cause: 'timeout' }, step('f')], count: 1 }] },
			{ verdict: 'inconclusive' },
		];
		for (const other of others) {
			const report = reportWith([finding('f', 'race')]);
			markTiming(report, reportWith([], other));
			expect(report.findings[0]!.doubt).toBeUndefined();
		}
	});
});
