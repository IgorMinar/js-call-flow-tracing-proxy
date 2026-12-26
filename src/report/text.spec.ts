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

	it('says why a listener never ran, and why a finding is likely not a bug', () => {
		const late = formatText(reportWith({ kind: 'not-fired', tooLate: { in: 'b', event: 'load' } }));
		expect(late).toContain('\n  too late: in B, `load` had already happened when the listener was added\n');
		expect(late).toContain("\n    | \twindow.addEventListener('load', t.step_func_done());\n");
		expect(late).toMatch(/next: Open .*, and find out why B adds .* so late, or why `load` happens so early there\./);

		const race = formatText(reportWith({ doubt: 'timing' }));
		expect(race).toContain(
			'Comparing 5 recordings of A with 5 of B found only this difference, and it is likely not a bug.',
		);
		expect(race).toContain("\n  doubt: it doesn't happen when the user waits before each step, so it's a race");
		expect(formatText(reportWith({ doubt: 'extra-code' }))).toContain('\n  doubt: only B loads this script, so');
	});

	it('keeps the async hops of a very long path', () => {
		const calls = Array.from({ length: 100 }, (_, index) => call(named(`step${index}`)));
		const path = [...calls.slice(0, 50), { type: 'async', cause: 'timeout' } as const, ...calls.slice(50)];
		expect(formatText(reportWith({ path }))).toMatch(
			/\n {4}\(29 steps left out\)\n {4}step49 .*\n {4}~ setTimeout callback\n {4}step50 .*\n {4}\(45 steps left out\)\n/,
		);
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

	describe('says in one sentence what is different', () => {
		const parse = named('parse');
		const load = { ...parse, name: 'load', location: { ...parse.location, column: 9 } };
		const script = named('(top level)');
		const line = (name: string, finding: Partial<Finding>): string | undefined => {
			const text = formatText(reportWith({ in: call(load), a: undefined, b: undefined, after: undefined, ...finding }));
			return new RegExp(`^ {0,2}${name}: (.*)$`, 'm').exec(text)?.[1];
		};
		const inA = { side: 'a', a: parse } as const;
		const inB = { side: 'b', b: parse } as const;
		const canceled = (cause: string): Partial<Finding> => ({ kind: 'canceled', path: [{ type: 'async', cause }] });
		const toLoad = { kind: 'nested', a: parse, b: parse } as const;

		/** Each of them has to be true for all recordings, whatever happens elsewhere in the function. */
		it.each<[string, Partial<Finding>]>([
			['In `load`, only A calls `parse`', { ...inA, kind: 'missing' }],
			['In `load`, only B calls `parse`', { ...inB, kind: 'extra' }],
			['In `load`, only A runs the script /assets/app.js', { kind: 'missing', a: script }],
			["In `load`, A does something that B doesn't", { kind: 'missing' }],
			["In `load`, B does something that A doesn't", { kind: 'extra' }],
			['In `load`, A calls `parse`, but B calls `load`', { kind: 'replaced', a: parse, b: load }],
			['In `load`, A and B continue in different ways', { kind: 'replaced', a: parse }],
			[
				'In `load`, A calls `parse` once, but B 2 to 1,200 times',
				{ kind: 'count', a: parse, b: parse, counts: { a: [1, 1], b: [2, 1200] } },
			],
			['In `load`, A calls `parse` before `load`, but B `load` before `parse`', { kind: 'order', a: parse, b: load }],
			[
				'In `load`, only B waits for a promise before it calls `parse`',
				{ kind: 'await', a: parse, b: parse, waitsIn: 'b' },
			],
			['In `load`, only A catches an error from `parse`', { ...inA, kind: 'outcome' }],
			['In `load`, only B catches an error from `parse`', { ...inB, kind: 'outcome' }],
			['In `load`, only B catches an error', { kind: 'outcome', side: 'b', b: load }],
			[
				'In `load`, only B catches an error, right after calling `parse`',
				{ kind: 'outcome', side: 'b', b: load, after: parse },
			],
			['In `load`, `parse` returns different values', { kind: 'value', a: parse, b: parse }],
			['In `load`, A and B both schedule `parse`, but it runs only in B', { ...inB, kind: 'not-fired' }],
			['In `load`, only B cancels a setTimeout callback', { ...canceled('timeout'), side: 'b' }],
			['In `load`, only B cancels the setTimeout callback `parse`', { ...canceled('timeout'), ...inB }],
			['In `load`, only A removes an input listener', { ...canceled('on:input'), side: 'a' }],
			['In `load`, only A removes the click listener `parse`', { ...canceled('on:click'), ...inA }],
			[
				'In `load`, A runs the load listener `parse` during the call, but B runs it on its own',
				{ ...toLoad, side: 'a', scheduledAs: { b: 'on:load' } },
			],
			[
				'In `load`, B runs the load listener `parse` during the call, but A runs it on its own',
				{ ...toLoad, side: 'b', scheduledAs: { a: 'on:load' } },
			],
			[
				'In the page, only B runs the script /assets/app.js',
				{ kind: 'extra', in: { type: 'root', label: 'the page' }, side: 'b', b: script },
			],
			[
				'In an input listener, only A calls `parse`',
				{ ...inA, kind: 'missing', in: { type: 'async', cause: 'on:input' } },
			],
		])('%s', (sentence, finding) => {
			expect(line('what', finding)).toBe(sentence);
			const [, place, difference] = /^In (.*?), (.*)$/.exec(sentence)!;
			expect(line('summary', finding)).toBe(`A and B executions start to diverge in ${place}: ${difference}.`);
			if (!line('what', finding)!.startsWith('In `load`, A calls `parse` once')) {
				expect(line('what', { ...finding, scope: 'some-point' })).toBe(`At some point in ${place}, ${difference}`);
			}
		});

		const [less, same, more] = [
			[3, 4],
			[5, 5],
			[6, 7],
		] as const satisfies [number, number][];
		it.each<[Partial<Finding>, string, string]>([
			// The function runs several times.
			[{ ...inA, kind: 'missing', counts: { a: more, b: less } }, 'some-calls', 'only A calls `parse`'],
			[{ ...inA, kind: 'missing', counts: { a: same, b: same } }, 'some-calls', 'only A calls `parse`'],
			[{ ...inA, kind: 'missing', counts: { a: less, b: more } }, 'some-calls', 'only A calls `parse`'],
			[{ ...inB, kind: 'extra', counts: { a: more, b: less } }, 'some-calls', 'only B calls `parse`'],
			// It makes the call several times.
			[{ ...inA, kind: 'missing', counts: { a: more, b: less } }, 'some-point', 'A calls `parse` more often than B'],
			[{ ...inA, kind: 'missing', counts: { a: same, b: same } }, 'some-point', 'only A calls `parse`'],
			[{ ...inA, kind: 'missing', counts: { a: less, b: more } }, 'some-point', 'only A calls `parse`'],
			[{ ...inB, kind: 'extra', counts: { a: less, b: more } }, 'some-point', 'B calls `parse` more often than A'],
			[{ ...inB, kind: 'extra', counts: { a: same, b: same } }, 'some-point', 'only B calls `parse`'],
			[{ ...inB, kind: 'extra', counts: { a: more, b: less } }, 'some-point', 'only B calls `parse`'],
		])('and only claims what the numbers show: %j, %s', (finding, scope, difference) => {
			const place = difference.includes('more often')
				? 'In `load`'
				: { 'some-calls': 'In some calls of `load`', 'some-point': 'At some point in `load`' }[scope];
			expect(line('what', { ...finding, scope: scope as Finding['scope'] })).toBe(`${place}, ${difference}`);
		});

		it('and speaks of some calls only if the place is a function', () => {
			const finding = { ...inA, kind: 'missing', scope: 'some-calls' } as const;
			expect(line('what', { ...finding, in: call(script) })).toBe(
				'At some point in the script /assets/app.js, only A calls `parse`',
			);
			expect(line('what', { ...finding, in: { type: 'root', label: 'the page' } })).toBe(
				'At some point in the page, only A calls `parse`',
			);
		});

		it.each<[Finding['counts'] & {}, Partial<Finding>, counts: string, advice: string]>([
			[
				{ a: [7, 7], b: [0, 0] },
				{ ...inA, kind: 'missing' },
				'7 times in A, never in B',
				"find out why B doesn't call `parse` there.",
			],
			[
				{ a: [7, 7], b: [7, 7] },
				{ ...inA, kind: 'missing', scope: 'some-calls' },
				'7 times in A, 7 times in B',
				"find out why, in some calls, B doesn't call `parse` there.",
			],
			[
				{ a: [7, 7], b: [5, 6] },
				{ ...inA, kind: 'missing', scope: 'some-point' },
				'7 times in A, 5 to 6 times in B',
				'find out why B calls `parse` less often.',
			],
			[
				{ a: [7, 7], b: [1, 1] },
				{ ...inA, kind: 'outcome', scope: 'some-calls', error: 'Error' },
				'7 times in A, once in B, counting all errors',
				'find out why, in some calls, the error only happens in A.',
			],
			[
				{ a: [7, 7], b: [5, 5] },
				{ ...inA, kind: 'not-fired', scope: 'some-calls' },
				'7 times in A, 5 times in B',
				"find out why `parse` didn't run everywhere: it may",
			],
			[
				{ a: [7, 7], b: [1, 1] },
				{ ...canceled('on:click'), ...inA, scope: 'some-point' },
				'7 times in A, once in B, counting all click listeners',
				'find out why, at some point, only A removes the click listener `parse`.',
			],
			[
				{ a: [0, 0], b: [7, 7] },
				{ ...canceled('timeout'), side: 'b' },
				'never in A, 7 times in B, counting all setTimeout callbacks',
				'find out why only B cancels the setTimeout callback.',
			],
		])('and gives the numbers for the whole function, and advice that fits: %j', (counts, finding, text, advice) => {
			expect(line('counts', { ...finding, counts })).toBe(text);
			expect(line('next', { ...finding, counts })).toContain(`, and ${advice}`);
		});

		it('and says which functions it means if another finding has the same sentence', () => {
			const at = (column: number): FunctionRef => ({ ...parse, location: { ...parse.location, column } });
			const [first] = reportWith({ kind: 'replaced', in: call(load), a: load, b: at(1) }).findings;
			const text = formatText({ ...divergedReport(), findings: [first!, { ...first!, b: at(2) }] });
			expect(text.match(/^ {2}what: .*/gm)).toEqual([
				'  what: In `load`, A calls `load`, but B calls `parse` (/assets/app.js:1:1)',
				'  what: In `load`, A calls `load`, but B calls `parse` (/assets/app.js:1:2)',
			]);
		});
	});

	it('says how each version runs a function, if one of them schedules it', () => {
		const a = named('parse');
		const load = { ...a, name: 'load', location: { ...a.location, column: 9 } };
		const text = (finding: Partial<Finding>): string =>
			formatText(reportWith({ kind: 'replaced', in: call(load), a, b: a, ...finding }));
		expect(text({ scheduledAs: { b: 'then' } })).toContain(
			'  what: In `load`, A calls `parse` directly, but B schedules `parse` as a promise callback\n',
		);
		expect(text({ scheduledAs: { a: 'timeout', b: 'then' } })).toContain(
			'  what: In `load`, A schedules `parse` as a setTimeout callback, but B schedules `parse` as a promise callback\n',
		);
		expect(text({ scheduledAs: { a: 'on:click' }, b: load })).toContain(
			'  what: In `load`, A adds `parse` as a click listener, but B calls `load`\n',
		);
		expect(text({ scheduledAs: { b: 'then' } })).toContain('find out what decides how `parse` is called.');
	});

	it('calls the versions by the labels that the user chose', () => {
		const report = divergedReport();
		report.a.label = 'native';
		report.b.label = 'as a web fragment';
		const text = formatText(report, { recordings });
		expect(text).toContain(
			'summary: "native" and "as a web fragment" executions start to diverge in `r#render`: "native" calls `r#render > function 2`, but "as a web fragment" calls `r#render > function 1`.',
		);
		expect(text).toContain('\na: native, 5 recordings, ');
		const sentences = text.match(/^(?:summary|details| {2}(?:what|doubt|counts|next)): .*/gm)!;
		expect(sentences.filter((line) => /\b[AB]\b/.test(line))).toEqual([]);
	});

	it('says how many more findings there are, and what they likely are', () => {
		const [first] = divergedReport().findings;
		const details = (...causes: (number | undefined)[]): string => {
			const findings = causes.map((consequenceOf) => ({ ...first!, consequenceOf }));
			return /^details: (.*)$/m.exec(formatText({ ...equivalentReport(), verdict: 'diverged', findings }))![1]!;
		};
		expect(details(undefined, undefined)).toBe(
			'Comparing 5 recordings of A with 5 of B found 1 more difference: 1 likely bug.',
		);
		expect(details(undefined)).toBe('Comparing 5 recordings of A with 5 of B found only this difference.');
		expect(details(undefined, 0)).toContain('found 1 more difference: 1 likely side effect.');
		expect(details(undefined, undefined, undefined, 0, 0)).toContain(
			'found 4 more differences: 2 likely bugs and 2 likely side effects.',
		);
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
				'Find out why "before" doesn\'t load this script. If it only belongs to the framework that you are testing, hide it with --transparent /shell/index.js',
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
			expect(advice(added, script, labels)).toBe(`Find out why ${labels ? 'A' : '"before"'} doesn't load this script.`);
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
			'details: Compared 5 recordings of A with 5 of B.',
		]);
		const [all, details] = summary({});
		expect(all).toBe(
			'summary: A and B made the same calls, but some of them in a different order, and some of them more often in one version.',
		);
		expect(details).toContain('2 calls always happened more often in one of the versions.');
		expect(details).toMatch(/ A warning says what the recordings may miss\.$/);
	});
});
