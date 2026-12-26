import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import type { FunctionRef } from '../diff/types.ts';
import { enrichReport, functionsIn, RecordedSources, SourceText } from './source-maps.ts';
import {
	APP_JS,
	APP_JS_MAP,
	APP_SOURCES,
	APP_URL,
	divergedReport,
	functionRef,
	SHOP,
	testRecording,
} from './test-fixtures.ts';

const originalOf = (snippet: string, map: string = APP_JS_MAP): FunctionRef['location']['original'] => {
	const recording = testRecording([{ url: APP_URL, source: APP_JS, map }]);
	return new RecordedSources([recording]).originalOf(functionRef(recording, APP_URL, snippet));
};

describe('enrichReport', () => {
	it('adds the authored position and name to every function that has a source map', () => {
		const report = enrichReport(divergedReport(), [SHOP]);
		const originals = [...functionsIn(report)].map(({ name, location }) => {
			const { source, line, column, name: authoredName } = location.original ?? {};
			return `${name} -> ${location.original ? `${authoredName} ${source}:${line}:${column}` : 'unknown'}`;
		});
		expect([...new Set(originals)].sort()).toEqual([
			'(top level) -> unknown',
			'function 1 -> onRefresh ../src/main.ts:8:63',
			'function 2 -> pollStock ../src/main.ts:12:13',
			'i -> formatPrice ../src/cart.ts:41:14',
			'n -> sendQueue ../src/analytics.ts:8:1',
			'o -> updateStock ../src/main.ts:16:1',
			'onReady -> unknown',
			'r#load -> Cart#load ../src/cart.ts:12:8',
			'r#render -> Cart#render ../src/cart.ts:22:2',
			'r#render > function 1 -> renderInShadow ../src/cart.ts:37:1',
			'r#render > function 2 -> renderInDocument ../src/cart.ts:33:1',
			'r#total -> Cart#total ../src/cart.ts:18:6',
			'reportReady -> unknown',
			't -> trackView ../src/analytics.ts:3:8',
		]);
	});

	it('includes all functions that run instead of another one', () => {
		const report = divergedReport();
		const [finding] = report.findings;
		const alternatives = [finding!.a!, finding!.b!].map((fn, index) => ({ ...fn, name: `other${index}` }));
		const { location } = finding!.a!;
		finding!.reason = { kind: 'callee', expression: 'f', location, missingIn: 'b', alternatives };
		const names = Array.from(functionsIn(report), ({ name }) => name);
		expect(names).toEqual(expect.arrayContaining(['other0', 'other1']));
	});

	it('works with maps that a bundler makes today', async () => {
		const bundle = await rolldown({
			input: 'src/main.ts',
			plugins: [
				{
					name: 'shop',
					resolveId: (id) => `src/${id.replace(/^.*\//, '')}`,
					load: (id) => APP_SOURCES[id],
				},
			],
		});
		const { output } = await bundle.generate({ format: 'esm', minify: true, sourcemap: true });
		await bundle.close();
		const recording = testRecording([{ url: APP_URL, source: output[0].code, map: output[0].map!.toString() }]);
		const sources = new RecordedSources([recording]);
		const names = recording.scripts[0]!.functions.slice(1)
			.map(({ name, line, column }) =>
				sources.originalOf({ name, location: { script: 'hash0', url: APP_URL, line, column } }),
			)
			.map((original) => original?.name);
		expect(names.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
			'Cart#load',
			'Cart#render',
			'Cart#total',
			'Cart#total > arrow fn 1',
			'formatPrice',
			'onRefresh',
			'pollStock',
			'renderInDocument',
			'renderInShadow',
			'sendQueue',
			'trackView',
			'updateStock',
		]);
	});
});

describe('RecordedSources', () => {
	it('reads maps with a protection prefix, and maps with sections', () => {
		const expected = originalOf('render(){');
		expect(originalOf('render(){', `)]}'\n${APP_JS_MAP}`)).toEqual(expected);
		const sections = [{ offset: { line: 0, column: 0 }, map: JSON.parse(APP_JS_MAP) }];
		expect(originalOf('render(){', JSON.stringify({ version: 3, sections }))).toEqual(expected);
	});

	it('gives only the position when the map has no source code', () => {
		const map = JSON.stringify({ ...JSON.parse(APP_JS_MAP), sourcesContent: undefined });
		expect(originalOf('render(){', map)).toEqual({ source: '../src/cart.ts', line: 22, column: 2 });
	});

	it('ignores broken maps', () => {
		expect(originalOf('render(){', '<!doctype html>')).toBeUndefined();
		expect(originalOf('render(){', '{"version":3}')).toBeUndefined();
	});

	it('maps the top level of a script only when it is made from one file', () => {
		const recording = testRecording([{ url: APP_URL, source: APP_JS, map: APP_JS_MAP }]);
		expect(new RecordedSources([recording]).originalOf(functionRef(recording, APP_URL))).toBeUndefined();

		const map = JSON.stringify({
			version: 3,
			sources: ['main.ts'],
			sourcesContent: ['f()'],
			names: [],
			mappings: 'AAAA',
		});
		const single = testRecording([{ url: APP_URL, source: 'f()', map }]);
		const original = new RecordedSources([single]).originalOf(functionRef(single, APP_URL));
		expect(original).toEqual({ source: 'main.ts', line: 1, column: 1 });
	});

	it('tells the top level of a script from a function at its start', () => {
		const recording = testRecording([{ url: APP_URL, source: 'function first() {}' }]);
		const sources = new RecordedSources([recording]);
		const kindOf = (name: string): string | undefined =>
			sources.record({ name, location: { script: 'hash0', url: APP_URL, line: 1, column: 1 } })?.kind;
		expect(['first', 'arrow fn 1', '', '(top level)'].map(kindOf)).toEqual([
			'function',
			'function',
			'toplevel',
			'toplevel',
		]);
	});
});

describe('SourceText', () => {
	it('converts between offsets and positions', () => {
		const text = new SourceText('one\r\ntwo\n\nfour');
		expect(text.lineCount).toBe(4);
		expect([1, 2, 3, 4, 5].map((line) => text.line(line))).toEqual(['one', 'two', '', 'four', '']);
		for (let offset = 0; offset <= text.content.length; offset++) {
			const { line, column } = text.positionAt(offset);
			expect(text.offsetAt(line, column)).toBe(offset);
		}
	});
});
