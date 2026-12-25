import { describe, expect, it } from 'vitest';
import type { DiffReport, Finding, FunctionRef } from '../diff/types.ts';
import { enrichReport } from './source-maps.ts';
import {
	APP_URL,
	call,
	divergedReport,
	equivalentReport,
	functionRef,
	inconclusiveReport,
	SHOP,
	testRecording,
	type TestScript,
} from './test-fixtures.ts';
import { formatText } from './text.ts';

const recordings = [SHOP];

/** The format is public API. A change to these files must be deliberate, and described in a changeset. */
describe('the text format', () => {
	it.each([
		['equivalent', enrichReport(equivalentReport(), recordings), { recordings }],
		['inconclusive', enrichReport(inconclusiveReport(), recordings), { recordings }],
		['diverged', enrichReport(divergedReport(), recordings), { recordings, maxFindings: Infinity }],
		['diverged-without-source-maps', divergedReport(), { recordings }],
		['diverged-without-recordings', divergedReport(), {}],
	])('%s', async (name, report, options) => {
		await expect(formatText(report, options)).toMatchFileSnapshot(`./snapshots/${name}.txt`);
	});
});

function reportWith(finding: Partial<Finding>, report: Partial<DiffReport> = {}): DiffReport {
	const [first] = divergedReport().findings;
	return { ...equivalentReport(), verdict: 'diverged', ...report, findings: [{ ...first!, ...finding }] };
}

function named(name: string, url: string = APP_URL): FunctionRef {
	return { name, location: { script: 'unknown', url, line: 1, column: 1 } };
}

describe('formatText', () => {
	it('says how many findings were left out, and how to see them', () => {
		const text = formatText(divergedReport(), { maxFindings: 2 });
		expect(text.match(/^#\d+ .*/gm)).toEqual(['#1 replaced, start here', '#2 not-fired']);
		expect(text).toContain(
			'\nleft out: 9 findings. Use --max-findings all to see everything, or --json for the complete data.\n',
		);
		expect(formatText(divergedReport(), { maxFindings: 10, seeAll: 'Pass all.' })).toContain(
			'\nleft out: 1 finding. Pass all.\n',
		);
		expect(formatText(divergedReport(), { maxFindings: Infinity })).not.toContain('left out');
	});

	it('shortens a very long path in the middle', () => {
		const path = Array.from({ length: 1000 }, (_, index) => call(named(`step${index}`)));
		const text = formatText(reportWith({ path }));
		expect(text).toContain('    step0 (');
		expect(text).toContain('    step19 (');
		expect(text).toContain('    (976 steps left out)\n    step996 (');
		expect(text).toContain('    step999 (');
		expect(text).not.toContain('step20 (');
	});

	it('keeps names, URLs and code of the application from forging lines, colors or the reading direction', () => {
		const name = 'a\n#9 extra\r\u001b[31m\u202e\u2028\u{e0041}\ud800';
		const report = reportWith(
			{ a: named(name, `https://shop.example/${encodeURI('\n')}`), path: [{ type: 'root', label: name }] },
			{ transparent: [name], notes: [name] },
		);
		const text = formatText(report);
		expect(text).toContain('a\\u{a}#9 extra\\u{d}\\u{1b}[31m\\u{202e}\\u{2028}\\u{e0041}\\u{d800}');
		expect(text).not.toMatch(/^#9/m);
		// Only line breaks that the report makes itself are left.
		expect(text.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cs}\u202e\u2028]/u);

		const source = 'function run() { // \u202e\n\tgo("\u001b[2J");\n}';
		const recording = testRecording([{ url: APP_URL, source }]);
		const run = functionRef(recording, APP_URL, 'function');
		const code = formatText(reportWith({ in: call(run), path: [], a: undefined, b: undefined }), {
			recordings: [recording],
		});
		expect(code).toContain('| function run() { // \\u{202e}\n');
		expect(code).toContain('| \tgo("\\u{1b}[2J");\n');
	});

	it('keeps emoji and letters of all languages', () => {
		expect(formatText(reportWith({ a: named('prix価格👩‍💻') }))).toContain('prix価格👩‍💻');
	});

	it('cuts very long names', () => {
		const text = formatText(reportWith({ a: named('x'.repeat(100_000)) }));
		expect(Math.max(...text.split('\n').map((line) => line.length))).toBeLessThan(1000);
	});

	it('points to the callee inside of minified code', () => {
		const text = formatText(divergedReport(), { recordings });
		const lines = text.split('\n');
		const caretLine = lines.findIndex((line) => line.includes('^'));
		const marked = [...lines[caretLine]!.matchAll(/\^+/g)].map(({ index }) =>
			lines[caretLine - 1]!.slice(index, index + 40),
		);
		expect(marked).toEqual([
			'function(e,t){e.replaceChildren(document',
			expect.stringMatching(/^function\(e,t\)\{e\.textContent=/),
		]);
		expect(lines[caretLine - 1]!.replace(/^.*?\| /, '')).toHaveLength(160);
	});

	it('names the error that a difference led to', () => {
		const report = divergedReport();
		const [first] = report.findings;
		const outcome = { ...first!, kind: 'outcome', error: 'TypeError: x\nis null', consequenceOf: 0 } as const;
		const text = formatText({ ...report, findings: [first!, { ...first!, consequenceOf: 0 }, outcome] });
		expect(text.match(/^ {2}(error|leads to): .*/gm)).toEqual([
			'  leads to: #3, TypeError: x\\u{a}is null',
			'  error: TypeError: x\\u{a}is null',
		]);
	});

	it('says in one sentence what is different', () => {
		const a = named('parse');
		const other = { ...a, name: 'load', location: { ...a.location, column: 9 } };
		const what = (finding: Partial<Finding>): string =>
			/^ {2}what: (.*)$/m.exec(formatText(reportWith({ a: undefined, b: undefined, ...finding })))![1]!;
		const inLoad = { kind: 'outcome', in: call(other), after: undefined } as const;
		expect(what({ ...inLoad, a })).toBe('`load` catches an error from `parse` only in A');
		expect(what({ ...inLoad, b: a })).toBe('`load` catches an error from `parse` only in B');
		expect(what({ ...inLoad, b: other })).toBe('`load` catches an error only in B');
		expect(what({ ...inLoad, b: other, after: a })).toBe(
			'`load` catches an error only in B, right after it called `parse`',
		);
		expect(what({ kind: 'count', a, b: a, counts: { a: [1, 1], b: [2, 1200] } })).toBe(
			'A calls `parse` once, but B 2 to 1,200 times',
		);
		expect(what({ kind: 'order', a, b: other })).toBe('A calls `parse` before `load`, but B `load` before `parse`');
		expect(what({ kind: 'await', a, b: a, waitsIn: 'b' })).toBe('Only B waits for a promise before it calls `parse`');
		const timeout = { type: 'async', cause: 'timeout' } as const;
		expect(what({ kind: 'canceled', b: a, path: [timeout] })).toBe('Only B cancels a setTimeout callback');
		expect(what({ kind: 'canceled', a, path: [{ ...timeout, cause: 'on:click' }] })).toBe(
			'Only A removes a click listener',
		);
		expect(what({ kind: 'not-fired', b: a })).toBe('A and B both schedule `parse`, but it runs only in B');
		expect(what({ kind: 'missing', a: named('(top level)') })).toBe('Only A runs the script /assets/app.js');
		expect(what({ kind: 'extra', after: a, b: a })).toBe('B calls `parse` more often than A');
		const nested = { kind: 'nested', in: call(other), a, b: a } as const;
		expect(what({ ...nested, side: 'a', scheduledAs: { b: 'on:load' } })).toBe(
			'A runs the load listener `parse` inside of `load`, but B runs it on its own',
		);
		expect(what({ ...nested, side: 'b', scheduledAs: { a: 'on:load' } })).toBe(
			'B runs the load listener `parse` inside of `load`, but A runs it on its own',
		);
		expect(what({ kind: 'missing' })).toBe("A does something that B doesn't");
		expect(what({ kind: 'extra' })).toBe("B does something that A doesn't");
		expect(what({ kind: 'replaced', a })).toBe('A and B continue in different ways');
	});

	it('says how each version runs a function, if one of them schedules it', () => {
		const a = named('parse');
		const load = { ...a, name: 'load', location: { ...a.location, column: 9 } };
		const text = (finding: Partial<Finding>): string =>
			formatText(reportWith({ kind: 'replaced', a, b: a, ...finding }));
		expect(text({ scheduledAs: { b: 'then' } })).toContain(
			'  what: A calls `parse` directly, but B schedules `parse` as a promise callback\n',
		);
		expect(text({ scheduledAs: { a: 'timeout', b: 'then' } })).toContain(
			'  what: A schedules `parse` as a setTimeout callback, but B schedules `parse` as a promise callback\n',
		);
		expect(text({ scheduledAs: { a: 'on:click' }, b: load })).toContain(
			'  what: A adds `parse` as a click listener, but B calls `load`\n',
		);
		expect(text({ scheduledAs: { b: 'then' } })).toContain('find out what decides how `parse` is called.');
	});

	it('does not claim that only one version makes a call, if the other one makes it in another run', () => {
		const a = named('parse');
		const what = (finding: Partial<Finding>): string =>
			/^ {2}what: (.*)$/m.exec(formatText(reportWith({ kind: 'missing', a, b: undefined, ...finding })))![1]!;
		expect(what({ counts: { a: [5, 5], b: [0, 0] } })).toBe('Only A calls `parse`');
		expect(what({ counts: { a: [5, 5], b: [5, 5] } })).toBe('In some runs, only A calls `parse`');
		expect(what({ kind: 'extra', a: undefined, b: a, counts: { a: [2, 3], b: [5, 5] } })).toBe(
			'In some runs, only B calls `parse`',
		);
	});

	it('says so if a version makes more calls in some runs, but not altogether', () => {
		const a = named('parse');
		const text = (counts?: Finding['counts']): string =>
			formatText(reportWith({ kind: 'missing', after: a, a, b: undefined, counts }));
		for (const report of [text(), text({ a: [5, 5], b: [3, 4] })]) {
			expect(report).toContain('  what: A calls `parse` more often than B\n');
			expect(report).toContain('find out why B calls `parse` less often.\n');
		}
		for (const report of [text({ a: [5, 5], b: [8, 9] }), text({ a: [4, 6], b: [5, 5] })]) {
			expect(report).toContain('  what: In some runs, A calls `parse` more often than B\n');
			expect(report).toContain('find out why B calls `parse` less often in these runs.\n');
		}
	});

	it('says how many findings are probably results of others', () => {
		const [first] = divergedReport().findings;
		const details = (...causes: (number | undefined)[]): string => {
			const findings = causes.map((consequenceOf) => ({ ...first!, consequenceOf }));
			return /^details: (.*)$/m.exec(formatText({ ...equivalentReport(), verdict: 'diverged', findings }))![1]!;
		};
		expect(details(undefined, undefined)).toBe('Found 2 differences in 5 recordings of A and 5 of B.');
		expect(details(undefined, 0)).toContain('of B. 1 of them is probably a result of another one.');
		expect(details(undefined, 0, 0)).toContain('of B. 2 of them are probably results of others.');
	});

	it('says which version the source code is from', () => {
		const url = (name: string): string => `https://${name}.example/`;
		const source = (name: string): string => `function run() {\n\t${name}();\n}\nfunction ${name}() {}`;
		const recording = testRecording(['a', 'b'].map((name) => ({ url: url(name), source: source(name) })));
		const fnIn = (version: string, name: string): FunctionRef =>
			functionRef(recording, url(version), `function ${name}`);
		const code = (finding: Partial<Finding>): string[] => {
			const report = reportWith({ path: [], a: undefined, b: undefined, ...finding });
			const text = formatText(report, { recordings: [recording] });
			return [...text.matchAll(/^ {2}(source .*)$|^ {2}> +\d+ \|\s+(.*)$/gm)].map(([, file, line]) => file ?? line!);
		};
		expect(code({ kind: 'missing', side: 'a', in: call(fnIn('a', 'run')), a: fnIn('a', 'a') })).toEqual([
			'source in a: a.example/',
			'a();',
		]);
		expect(code({ kind: 'extra', side: 'b', in: call(fnIn('b', 'run')), b: fnIn('b', 'b') })).toEqual([
			'source in b: b.example/',
			'b();',
		]);
		// Both versions schedule this callback, but only B knows it.
		expect(code({ kind: 'not-fired', side: 'a', in: call(fnIn('a', 'run')), b: fnIn('b', 'b') })).toEqual([
			'source in b: b.example/',
			'function b() {}',
		]);
	});

	describe('about a script that only one version loads', () => {
		const url = 'https://shop.example/shell/index.js?v=2';
		const map = JSON.stringify({ version: 3, sources: ['/src/shell/index.js'], names: [], mappings: 'AAAA' });

		/** What to do next if B also loads the script at `added`, and A has the script `other`. */
		function advice(added: string, other: TestScript, labels: [string, string] = ['before', 'after']): string {
			const a = testRecording([other], labels[0]);
			const b = testRecording([{ url: added, source: 'boot()' }, other], labels[1]);
			const report = reportWith(
				{ kind: 'extra', in: { type: 'root', label: 'the page' }, a: undefined, b: functionRef(b, added) },
				{ a: { ...equivalentReport().a, label: labels[0] }, b: { ...equivalentReport().b, label: labels[1] } },
			);
			return /^ {2}next: (.*)$/m.exec(formatText(report, { recordings: [a, b] }))![1]!;
		}

		it('suggests to hide it', () => {
			expect(advice(url, { url: 'https://shop.example/index.js', source: 'start()' })).toBe(
				"Find out why A doesn't load this script. If it only belongs to the framework that you are testing, hide it with --transparent /shell/index.js",
			);
		});

		const other = { url: APP_URL, source: 'start()' };
		it.each<[string, ...Parameters<typeof advice>]>([
			['the other version has a file with this URL', url, { ...other, url: 'https://cdn.example/a/shell/index.js' }],
			['the other version has a file with this path in a source map', url, { ...other, map }],
			['nobody knows which recording is from which version', url, other, ['same', 'same']],
			['it is an inline script', 'https://shop.example/', other],
			['only the query looks like a file', 'https://shop.example/cart?from=/app.js', other],
			['a shell would run a part of the path', 'https://shop.example/$(id).js', other],
		])('gives no pattern if %s', (_reason, added, script, labels) => {
			expect(advice(added, script, labels)).toBe("Find out why A doesn't load this script.");
		});
	});

	it('points at the first code of an inline script', () => {
		const url = 'https://shop.example/';
		const recording = testRecording([{ url, source: '\n\n\tstart();\n', inline: { line: 7, column: 9 } }]);
		const script = functionRef(recording, url);
		const page = { type: 'root', label: 'the page' } as const;
		const report = reportWith({ kind: 'extra', in: page, path: [page], after: undefined, a: undefined, b: script });
		expect(formatText(report, { recordings: [recording] })).toContain('\n  > 9 | \tstart();\n      | \t^^^^^\n');
	});

	it('says what an equivalent verdict leaves open', () => {
		const summary = (report: Partial<DiffReport>): string[] =>
			formatText({ ...divergedReport(), verdict: 'equivalent', findings: [], ...report })
				.split('\n')
				.slice(2, 4);
		expect(summary({ repeats: [], reorderings: [], noise: [], b: divergedReport().a })).toEqual([
			'summary: A and B made the same calls.',
			'details: Compared 5 recordings of A and 5 of B.',
		]);
		const [all, details] = summary({});
		expect(all).toBe(
			'summary: A and B made the same calls, but some of them in a different order, and some of them more often in one version.',
		);
		expect(details).toContain('2 calls always happened more often in one of the versions.');
		expect(details).toMatch(/ A warning says what the recordings may miss\.$/);
	});
});
