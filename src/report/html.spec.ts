import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DiffReport } from '../diff/types.ts';
import { formatHtml, type HtmlReportOptions, type TreeLine } from './html.ts';
import { linesAroundDifference, type ReportData } from './html-data.ts';
import { formatJson } from './json.ts';
import { enrichReport } from './source-maps.ts';
import {
	APP_URL,
	call,
	divergedReport,
	equivalentReport,
	functionRef,
	SHOP,
	shopTrees,
	testRecording,
} from './test-fixtures.ts';

const recordings = [SHOP];

function dataOf(report: DiffReport, options: HtmlReportOptions = { recordings }): ReportData {
	const html = formatHtml(report, options);
	return JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]!) as ReportData;
}

describe('formatHtml', () => {
	it('allows only its own style and script', () => {
		const html = formatHtml(equivalentReport());
		const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1]!;
		const hashOf = (element: string): string => {
			const content = new RegExp(`<${element}>([^]*?)</${element}>`).exec(html)![1]!;
			return `'sha256-${createHash('sha256').update(content).digest('base64')}'`;
		};
		expect(policy.split('; ')).toEqual([
			"default-src 'none'",
			`script-src ${hashOf('script')}`,
			`style-src ${hashOf('style')}`,
			'img-src data:',
			"base-uri 'none'",
			"form-action 'none'",
		]);
		expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<style>'));
	});

	it('keeps data of the application inside of the JSON', () => {
		const text = '</script><!--<script><img src=x onerror=alert(1)>';
		const report = { ...equivalentReport(), notes: [text] };
		report.a.label = text;
		const html = formatHtml(report);
		expect(html).not.toContain('<img');
		expect(html.match(/<!--/g)).toBeNull();
		expect(html.match(/<\/script>/g)).toHaveLength(2);
		expect(dataOf(report).notes).toEqual([text]);
	});

	it('links only to web addresses', () => {
		const unsafe = ['javascript:alert(1)', 'data:text/html,x', 'JAVASCRIPT:alert(1)', 'file:///etc/passwd', 'nonsense'];
		const report = divergedReport();
		report.unmatched.scriptsOnlyInA = [...unsafe, 'https://shop.example/a.js'];
		report.findings[0]!.a!.location.url = 'javascript:alert(1)';
		const data = dataOf(report);
		expect(data.unmatched.a.map(({ href }) => href)).toEqual([
			...unsafe.map(() => undefined),
			'https://shop.example/a.js',
		]);
		expect(data.functions.filter(({ url }) => url && !url.startsWith('https://'))).toEqual([]);
	});

	it('links to an editor, and stays inside of the source folder', () => {
		const map = (source: string): string =>
			JSON.stringify({
				version: 3,
				sources: [source],
				sourcesContent: ['function a() {}'],
				names: [],
				mappings: 'AAAA',
			});
		const editorLink = (source: string, url: string, root: string): string | undefined => {
			const recording = testRecording([{ url: APP_URL, source: 'function a() {}', map: map(source) }]);
			const [first] = divergedReport().findings;
			const a = functionRef(recording, APP_URL, 'function a');
			const report = { ...divergedReport(), findings: [{ ...first!, in: call(a), a, b: a, path: [] }] };
			const data = dataOf(enrichReport(report, [recording]), { recordings: [recording], editor: { url, root } });
			return data.functions.find(({ name }) => name === 'a')!.editor;
		};
		const code = 'vscode://file{path}:{line}:{column}';
		expect(editorLink('../src/a.js', code, '/home/me/shop/')).toBe('vscode://file/home/me/shop/src/a.js:1:1');
		expect(editorLink('webpack://shop/./src/a b.js', code, 'C:\\shop')).toBe('vscode://file/C:/shop/src/a%20b.js:1:1');
		expect(editorLink('src/../../../etc/a?&line=9', 'idea://open?file={path}&line={line}', '/shop')).toBe(
			'idea://open?file=/shop/etc/a&line=1',
		);
		expect(editorLink('a.js', 'javascript:open("{path}")', '/shop')).toBeUndefined();
	});

	it('contains only the relevant parts of a large file', () => {
		const filler = `/*${'x'.repeat(1000)}*/`.repeat(500);
		const source = `function a(){b()}${filler}function b(){}${filler}`;
		const recording = testRecording([{ url: APP_URL, source }]);
		const [first] = divergedReport().findings;
		const [a, b] = ['function a', 'function b'].map((snippet) => functionRef(recording, APP_URL, snippet));
		const finding = { ...first!, in: call(a!), after: undefined, a: b!, b: undefined, path: [] };
		const report: DiffReport = { ...equivalentReport(), verdict: 'diverged', findings: [finding] };
		const { files } = dataOf(report, { recordings: [recording] });
		expect(files).toHaveLength(1);
		expect(files[0]!.isComplete).toBe(false);
		expect(files[0]!.parts.map(({ line, column, text }) => [line, column, text.length])).toEqual([
			[1, 1, source.indexOf('b()') + 3000],
			[1, source.indexOf('function b') + 1 - 3000, 6000],
		]);
	});

	it('adds authored names to the execution trees', () => {
		const { trees, functions } = dataOf(enrichReport(divergedReport(), recordings), { recordings, trees: shopTrees() });
		const names = trees!.a.steps.map((step) => (typeof step === 'string' ? step : functions[step]!.name));
		expect(names.slice(4, 11)).toEqual([
			'promise callback',
			'Cart#load',
			'Cart#render',
			'Cart#total',
			'Cart#total > arrow fn 1',
			'renderInDocument',
			'formatPrice',
		]);
		expect(trees!.a.different).toEqual([9]);
		expect(trees!.a.repeats).toEqual([[8, 12]]);
	});
});

describe('linesAroundDifference', () => {
	const line = (depth: number, label: string, differs?: boolean): TreeLine => ({
		depth,
		step: { type: 'root', label },
		...(differs ? { differs } : {}),
	});

	it('keeps the lines around the difference, and their callers', () => {
		const lines = [
			line(0, 'main'),
			line(1, 'run'),
			...Array.from({ length: 95 }, (_, index) => line(2, `before ${index}`)),
			line(2, 'here', true),
			...Array.from({ length: 95 }, (_, index) => line(2, `after ${index}`)),
		];
		const { window, isCutAtStart, isCutAtEnd } = linesAroundDifference(lines, 10);
		const labels = window.map(({ step }) => (step.type === 'root' ? step.label : ''));
		expect(labels.slice(0, 2)).toEqual(['main', 'run']);
		expect(labels.at(-1)).toBe('after 9');
		expect(labels).toContain('here');
		expect(labels.indexOf('here')).toBeGreaterThanOrEqual(10);
		expect(labels.length).toBeLessThan(35);
		expect([isCutAtStart, isCutAtEnd]).toEqual([true, true]);
	});

	it('keeps a small tree as it is', () => {
		const lines = [line(0, 'main'), line(1, 'here', true)];
		expect(linesAroundDifference(lines, 10)).toEqual({ window: lines, isCutAtStart: false, isCutAtEnd: false });
	});
});

describe('formatJson', () => {
	it('prints the report without changes', () => {
		const json = formatJson(divergedReport());
		expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(divergedReport())));
		expect(json.endsWith('}\n')).toBe(true);
	});
});
