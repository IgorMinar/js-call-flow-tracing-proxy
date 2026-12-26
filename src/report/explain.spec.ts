import { describe, expect, it } from 'vitest';
import type { CallReason, DiffReport, Finding, FunctionRef, ValueDifference } from '../diff/types.ts';
import { instrument } from '../instrument/instrument.ts';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import type { ObservedCall, ObservedFunction } from '../record/observed-calls.ts';
import type { Observation } from '../record/recorder.ts';
import type { Recording, TraceEvent } from '../trace/types.ts';
import { explain as explainReport, focusOf } from './explain.ts';
import { formatText } from './text.ts';

/**
 * Values by the text of the expression. After a `|` comes the text that follows it, if there are others like it. A list
 * has the calls of the function, each with a value for every step of a loop.
 */
type Values = Record<string, string | string[][]>;

/** A report that says that A and B diverge in the function `f` of a script. */
function setUp(source: string, events: TraceEvent[] = []) {
	const { functions } = instrument(source, parseWithMeriyah(source, 'script'), { kind: 'script', baseId: 0 });
	const script = { id: 0, baseId: 0, hash: 'hash', kind: 'script' as const, url: 'http://a.test/app.js', functions };
	const info = { label: 'x', url: '', options: {} } as unknown as Recording['info'];
	const agent = { id: 0, kind: 'window' as const, url: '', realms: [] };
	const recording: Recording = {
		info,
		scripts: [script],
		agents: [{ agent, events }],
		readSource: () => source,
		readSourceMap: () => undefined,
	};
	const refTo = (name: string): FunctionRef => {
		const { line, column } = functions.find((fn) => fn.name === name)!;
		return { name, location: { script: 'hash', url: script.url, line, column } };
	};
	const step = { type: 'call' as const, fn: refTo('f') };
	const mode = { label: 'x', recordings: 2, calls: 1, functions: 1, warnings: [] };
	const report: DiffReport = {
		version: 1,
		verdict: 'diverged',
		notes: [],
		a: { ...mode, url: 'http://a.test/' },
		b: { ...mode, url: 'http://b.test:80/shop' },
		findings: [{ kind: 'missing', side: 'a', in: step, path: [step], inLoop: false, contexts: 1 }],
		reorderings: [],
		repeats: [],
		noise: [],
		unmatched: { scriptsOnlyInA: [], scriptsOnlyInB: [], functionsOnlyInA: 0, functionsOnlyInB: 0 },
		transparent: [],
	};
	/** What a recording saw, in this order. */
	const observe = (values: Values): Observation[] =>
		Object.entries(values).flatMap(([key, value]) => {
			const [expression = ''] = key.split('|');
			const start = source.indexOf(key.replace('|', ''));
			const fn = functions.findLast((fn) => fn.start <= start && start < fn.end)!;
			const at = { fn: fn.textHash, start: start - fn.start, end: start - fn.start + expression.length };
			if (typeof value === 'string') return [{ ...at, value }];
			return value.flatMap((call) =>
				call.map((step, index) => ({ ...at, value: step, steps: call.slice(0, index + 1) })),
			);
		});
	const explain = (a: Values[], b: Values[]) => {
		const focus = focusOf(report, [recording], [recording]);
		explainReport(report, focus, { a: a.map(observe), b: b.map(observe), calls: { a: [], b: [] } }, [recording]);
		return report.findings[0]!.values ?? [];
	};
	return { report, recording, functions, explain };
}

describe('explaining a difference', () => {
	it('starts with the expression whose inputs are the same, and drafts a test', () => {
		const { explain, report, recording } = setUp('function f(e) { const t = e.target; if (t === document) g(); }');
		const same = { 'e|.target': 'readystatechange event', document: '#document' };
		const [first, second, ...others] = explain(
			[{ ...same, 'e.target': '#document', 't === document': 'true' }],
			[{ ...same, 'e.target': '<wf-document>', 't === document': 'false' }],
		);
		expect(first).toMatchObject({
			expression: 'e.target',
			location: { line: 1, column: 27 },
			a: ['#document'],
			b: ['<wf-document>'],
			startsHere: true,
		});
		expect(first!.test).toContain(
			'document.addEventListener("readystatechange", t.step_func_done((event) => {\n\t\tassert_equals(event.target, document);',
		);
		expect(second).toMatchObject({ expression: 't === document', a: ['true'], b: ['false'] });
		expect(others).toEqual([]);

		const text = formatText(report, { recordings: [recording] });
		expect(text).toContain(
			'    `e.target` (/app.js:1:27), in `f`\n      a: #document\n      b: <wf-document>\n      starts here:',
		);
		expect(text).toContain('  next: Find out why `e.target` is #document in A, but <wf-document> in B.');
	});

	it('says so if one version has no values of its own', () => {
		const { explain, report, recording } = setUp('function f() { g(x) }');
		// The function runs twice in B, and `2` is only in one of its runs.
		const values = explain([{ x: [['1']] }, { x: [['1']] }], [{ x: [['1'], ['3']] }, { x: [['1'], ['3'], ['2']] }]);
		expect(values).toMatchObject([{ expression: 'x', a: ['1'], b: ['3'], shared: 'a' }]);
		const text = formatText(report, { recordings: [recording] });
		expect(text).toContain('\n  values: These are from all calls of the function that the expression is in');
		expect(text).toContain('\n      a: 1 (also in b)\n      b: 3\n');
		const [other] = explain([{ x: '1' }], [{ x: '3' }]);
		expect(other).not.toHaveProperty('shared');
	});

	it("doesn't say that a value is only in one version if both have it", () => {
		const { explain, report, recording } = setUp('function f() { g(document.readyState) }');
		const at = 'document.readyState';
		explain([{ [at]: [['"loading"']] }], [{ [at]: [['"loading"'], ['"complete"']] }]);
		expect(formatText(report, { recordings: [recording] })).toContain(
			'\n  next: Find out why `document.readyState` is "complete" in B, but never in A. What it is computed from is the same.',
		);
	});

	it('says how many values are missing in a long list', () => {
		const { explain, report, recording } = setUp('function f() { g(x) }');
		const calls = Array.from({ length: 9 }, (_, index) => [`a${index}`]);
		expect(explain([{ x: calls }], [{ x: 'b' }])).toMatchObject([
			{ a: ['a0', 'a1', 'a2', 'a3', 'a4'], b: ['b'], moreValues: { a: 4, b: 0 } },
		]);
		expect(formatText(report, { recordings: [recording] })).toContain(
			'a: several values: a0; a1; a2; a3; a4; 4 more\n',
		);
	});

	it('leaves out what changes from run to run, and what only differs in the address', () => {
		const { explain, report } = setUp('function f() { g(location.href, now, id) }');
		const a = { now: '1', id: '1', 'location.href': '"http://a.test/shop"' };
		const b = { now: '3', id: '1', 'location.href': '"http://b.test/shop"' };
		// It's a coincidence that B always has the same value.
		expect(explain([a, { ...a, now: '2' }], [b, b])).toEqual([]);
		expect(report.notes).toEqual([expect.stringContaining('none of them always differ')]);
	});

	it("doesn't start at a property that code of the application has changed", () => {
		const { explain } = setUp('function f() { return state.count + document.title }');
		const same = { state: '{}', document: '#document' };
		const values = explain(
			[{ ...same, 'state.count': '1', 'document.title': '"A"' }],
			[{ ...same, 'state.count': '2', 'document.title': '"B"' }],
		);
		expect(values.map(({ expression, startsHere }) => [expression, startsHere])).toEqual([
			['document.title', true],
			['state.count', false],
		]);
		expect(values[0]!.test).toContain('assert_equals(document.title, "A");\n}, \'document.title\');');
	});

	it('follows the calls of the function', () => {
		const source =
			'function f() { if (find("p")) g() } function find(s) { return document.querySelector(s) } function other() {}';
		const { recording, report, functions, explain } = setUp(source, [
			{ type: 'enter', fn: 1 },
			{ type: 'enter', fn: 2 },
			{ type: 'exit' },
			{ type: 'exit' },
			{ type: 'enter', fn: 3 },
			{ type: 'exit' },
		]);
		const [focus] = focusOf(report, [recording], [recording]);
		expect(focus!.functions.map(({ textHash }) => textHash)).toEqual([functions[1]!.textHash, functions[2]!.textHash]);
		const same = { document: '#document', 's|) }': '"p"' };
		const [first] = explain(
			[{ ...same, 'document.querySelector(s)': '<p>', 'find("p")': '<p>' }],
			[{ ...same, 'document.querySelector(s)': 'null', 'find("p")': 'null' }],
		);
		expect(first).toMatchObject({ expression: 'document.querySelector(s)', in: { name: 'find' } });
	});

	describe('in a loop', () => {
		const source = 'function f(t) { for (; t && !find(t); ) t = t.parentNode }';
		const compareSteps = (a: string[][], b: string[][]) => {
			const { explain, report } = setUp(source);
			const [value] = explain([{ 't.parentNode': a }], [{ 't.parentNode': b }]);
			return { steps: value?.steps, text: formatText(report) };
		};

		it('compares the steps of calls that start in the same way', () => {
			const { steps, text } = compareSteps(
				[
					['<p>', '<html>', '#document', 'null'],
					['<html>', '#document', 'null'],
				],
				[
					['<html>', '<wf-document>', '#shadow-root', 'null'],
					['<li>', '<html>', '<wf-document>', '#shadow-root', 'null'],
				],
			);
			expect(steps).toEqual([
				{ from: 2, to: 2, a: '#document', b: '<wf-document>' },
				{ from: 3, to: 3, a: 'null', b: '#shadow-root' },
				{ from: 4, to: 4, b: 'null' },
			]);
			expect(text).toContain(
				[
					'    `t.parentNode` (/app.js:1:45), in `f`',
					'      a, step 2: #document',
					'      b, step 2: <wf-document>',
					'      a, step 3: null',
					'      b, step 3: #shadow-root',
					'      a, step 4: (not reached)',
					'      b, step 4: null',
				].join('\n'),
			);
		});

		it('joins neighbors with the same values', () => {
			const call = (value: string): string[] => ['<i>', ...Array<string>(7).fill(value), '<b>', value];
			const { steps, text } = compareSteps([call('X')], [call('Y')]);
			expect(steps).toEqual([
				{ from: 2, to: 8, a: 'X', b: 'Y' },
				{ from: 10, to: 10, a: 'X', b: 'Y' },
			]);
			expect(text).toContain('      a, steps 2 to 8: X\n      b, steps 2 to 8: Y\n');
		});

		it("doesn't compare calls that have nothing in common", () => {
			const { steps, text } = compareSteps(
				[
					['<a>', '1'],
					['<b>', '2'],
				],
				[
					['<c>', '3'],
					['<d>', '4'],
				],
			);
			expect(steps).toBeUndefined();
			expect(text).toContain('      a: several values: <a>; 1; <b>; 2\n');
		});

		it('says when the list of steps is not complete', () => {
			const count = (from: number): string[][] => [
				Array.from({ length: 12 }, (_, index) => `${index && from + index}`),
			];
			const { steps, text } = compareSteps(count(0), count(100));
			expect(steps).toHaveLength(8);
			expect(text).toContain('      b, step 9: 108\n      (there can be more steps that differ)\n');
		});
	});

	it("doesn't say that a loop ended if the later steps weren't recorded", () => {
		const { explain, recording, report, functions } = setUp('function f(t) { while (t) t = t.next }');
		const fn = functions[1]!;
		const at = { fn: fn.textHash, start: 26, end: 32 };
		const observe = (values: string[]): Observation[] =>
			values.map((value, index) => ({ ...at, value, steps: values.slice(0, index + 1) }));
		expect(explain([], [])).toEqual([]);
		const a = [...observe(['1', '2']), { ...at, value: '3' }];
		const observations = { a: [a], b: [observe(['1', '5', '6'])], calls: { a: [], b: [] } };
		explainReport(report, focusOf(report, [recording], [recording]), observations, [recording]);
		expect(report.findings[0]!.values![0]).toMatchObject({
			steps: [{ from: 2, to: 2, a: '2', b: '5' }],
			hasMoreSteps: true,
		});
	});

	it("doesn't draft a test that both versions pass", () => {
		const { explain } = setUp('function f() { return document.links }');
		const draft = (a: string, b: string) => explain([{ 'document.links': a }], [{ 'document.links': b }])[0]!.test;
		expect(draft('HTMLCollection(2)', 'HTMLCollection(0)')).toContain('assert_equals(document.links.length, 2);');
		expect(draft('HTMLCollection(1)', 'NodeList(1)')).toBeUndefined();
	});

	it("doesn't draft a test that needs a function of the application", () => {
		const { explain } = setUp('function f() { return find("p") } function find() {}');
		const [first] = explain([{ 'find("p")': '<p>' }], [{ 'find("p")': 'null' }]);
		expect(first).toMatchObject({ expression: 'find("p")', startsHere: false });
		expect(first).not.toHaveProperty('test');
	});
});

describe('explaining a call that only one version makes', () => {
	const SOURCE = 'function f(url) { if (url) g(); } function g() {} function h() {} f(); h();';
	const { recording, functions } = setUp(SOURCE);
	const [, f, g] = functions;
	const at = (text: string) => ({ start: SOURCE.indexOf(text), end: SOURCE.indexOf(text) + text.length });
	const location = { script: 'hash', url: 'http://a.test/app.js', line: 1, column: SOURCE.indexOf('function g') + 1 };
	const ref: FunctionRef = { name: 'g', location };
	const url = { type: 'seen' as const, start: 22, end: 25 };
	const observedG: ObservedFunction = { ref, textHash: g!.textHash };
	const callee = { type: 'seen' as const, start: 27, end: 28, value: 'function' };
	const ran: ObservedCall['steps'] = [
		{ ...callee, fn: observedG },
		{ type: 'ran', fn: observedG },
		{ type: 'seen', ...at('g()') },
	];
	const step = (fn: FunctionRef) => ({ type: 'call' as const, fn });
	const callWith = (value: string, steps: ObservedCall['steps'] = [], callers: string[] = []): ObservedCall => ({
		fn: f!.textHash,
		callers,
		steps: [{ ...url, value }, ...steps],
	});

	function reportFor(finding: Partial<Finding>, a: ObservedCall[], b: ObservedCall[], source = SOURCE): DiffReport {
		const { report, recording } = setUp(source);
		Object.assign(report.findings[0]!, { a: ref, ...finding });
		explainReport(report, [], { a: [], b: [], calls: { a: [a, a], b: [b, b] } }, [recording]);
		return report;
	}
	const reasonFor = (...args: Parameters<typeof reportFor>): Finding['reason'] =>
		reportFor(...args).findings[0]!.reason;

	it('says which condition decided, and its values', () => {
		const calls: [ObservedCall[], ObservedCall[]] = [[callWith('"http://a.test/x"', ran)], [callWith('""')]];
		const expected = { kind: 'condition', expression: 'url', a: ['"{origin}/x"'], b: ['""'] };
		expect(reasonFor({}, ...calls)).toMatchObject({ ...expected, location: { line: 1, column: 23 } });
		expect(reasonFor({ kind: 'extra', side: 'b', b: ref }, calls[1], calls[0])).toMatchObject({
			a: ['""'],
			b: ['"http://a.test/x"'],
		});
	});

	it('only looks at the calls that came through the same functions', () => {
		const path = [step({ ...ref, name: 'f', location: { ...location, column: 1 } }), step(ref)];
		const [elsewhere, here] = [[], ['hidden', g!.textHash]];
		const a = [callWith('1', ran, here), callWith('0', [], elsewhere)];
		const b = [callWith('""', [], here)];
		expect(reasonFor({ path }, a, b)).toMatchObject({ a: ['1'], b: ['""'] });
	});

	it.each<[string, Partial<Finding>]>([
		['with other code in the other version', { changed: ref }],
		['that is a result of another one', { consequenceOf: 0 }],
		['that is probably no bug', { doubt: 'timing' }],
		['about something else', { kind: 'order' }],
	])('says nothing for a finding %s', (_, finding) => {
		expect(reasonFor(finding, [callWith('1', ran)], [callWith('0')])).toBeUndefined();
	});

	it('says nothing if the values only differ in the address of the version', () => {
		const prefix = 'function f(url) { ';
		const source = `${prefix}switch (url) { case "http://a.test/x": g() } } function g() {} function h() {} f(); h();`;
		const { functions } = setUp(source);
		const [fn, called] = [functions[1]!, functions[2]!];
		const steps = (value: string, others: ObservedCall['steps'] = []): ObservedCall => {
			const start = source.indexOf('(url) { case') + 1;
			return { fn: fn.textHash, callers: [], steps: [{ type: 'seen', start, end: start + 3, value }, ...others] };
		};
		const target = { ...ref, location: { ...location, column: called.column } };
		const [start, end] = [source.indexOf('g()'), source.indexOf('g()') + 3];
		const call: ObservedCall['steps'] = [
			{ type: 'ran', fn: { ref: target, textHash: called.textHash } },
			{ type: 'seen', start, end },
		];
		const a = [steps('"http://a.test/x"', call)];
		expect(reasonFor({ a: target }, a, [steps('"http://c.test/x"')], source)).toMatchObject({ kind: 'condition' });
		expect(reasonFor({ a: target }, a, [steps('"http://b.test/x"')], source)).toBeUndefined();
	});

	it('says nothing if another function has the same text', () => {
		const source = `${SOURCE} { function f(url) { if (url) g(); } }`;
		expect(reasonFor({}, [callWith('1', ran)], [callWith('0')], source)).toBeUndefined();
	});

	it('knows the condition for a scheduled callback', () => {
		const scheduled: ObservedCall['steps'] = [
			{ type: 'scheduled', kind: 'timeout' },
			{ type: 'seen', ...at('g()') },
		];
		// The name of the called function doesn't tell anything here, but a value inside of the call does.
		const calls: [ObservedCall[], ObservedCall[]] = [[callWith('1', [callee, ...scheduled])], [callWith('0')]];
		const outer = step({ ...ref, name: 'f', location: { ...location, column: 1 } });
		const path: Finding['path'] = [{ type: 'async', cause: 'timeout' }, outer];
		expect(reasonFor({ path }, ...calls)).toMatchObject({ expression: 'url', a: ['1'], b: ['0'] });
		expect(reasonFor({ kind: 'replaced', scheduledAs: { a: 'timeout' }, path: [outer] }, ...calls)).toMatchObject({
			expression: 'url',
		});
		expect(reasonFor({ path: [{ type: 'async', cause: 'raf' }, outer] }, ...calls)).toBeUndefined();
	});

	it('only adds the note about missing values if there is no reason, either', () => {
		const note = expect.stringContaining('none of them always differ') as string;
		expect(reportFor({}, [callWith('1', ran)], [callWith('0')]).notes).toEqual([]);
		expect(reportFor({}, [callWith('1', ran)], [callWith('1', ran)]).notes).toEqual([note]);
	});

	it('says which function runs instead', () => {
		const instead: ObservedFunction = { ref: { ...ref, name: 'h' }, textHash: 'other' };
		const b = callWith('1', [
			{ ...callee, fn: instead },
			{ type: 'ran', fn: instead },
			{ type: 'seen', ...at('g()') },
		]);
		expect(reasonFor({}, [callWith('1', ran)], [b])).toMatchObject({
			kind: 'callee',
			expression: 'g',
			missingIn: 'b',
			instead: { name: 'h' },
		});
	});

	it('looks at more findings than the ones with values', () => {
		const { report } = setUp(SOURCE);
		const [first] = report.findings;
		const inside = (fn: FunctionRef): Finding => ({ ...first!, in: { type: 'call', fn }, path: [] });
		const top = { ...ref, name: 'f', location: { ...location, column: 1 } };
		report.findings = [top, top, top, ref].map(inside);
		const focus = focusOf(report, [recording], [recording]);
		expect(focus.map(({ functions, isOnlyForReason }) => [functions[0]!.fn.name, isOnlyForReason])).toEqual([
			['f', undefined],
			['g', true],
		]);
	});
});

describe('the report', () => {
	const location = { script: 'hash', url: 'http://a.test/app.js', line: 1, column: 23 };
	const textFor = (reason: CallReason, values?: ValueDifference[]): string => {
		const { report, recording } = setUp('function f(url) { if (url) g(); } function g() {}');
		Object.assign(report.findings[0]!, { reason, ...(values && { values }) });
		return formatText(report, { recordings: [recording] });
	};

	it('has the condition, and starts there', () => {
		const reason = { kind: 'condition', expression: 'url', location, a: ['"x"', '1'], b: ['""'] } as const;
		const text = textFor({ ...reason, a: [...reason.a], b: [...reason.b] });
		expect(text).toContain(
			'\n  reason: decided by `url` (/app.js:1:23): one of several values (`"x"`, `1`) in A, `""` in B\n',
		);
		expect(text).toContain(
			'\n  next: Find out why `url` is one of several values (`"x"`, `1`) in A, but `""` in B. It decides about this call.\n',
		);
		const f = { name: 'f', location: { ...location, column: 1 } };
		const value = { expression: 'g(1)', in: f, location, a: ['1'], b: ['2'], startsHere: true };
		const unrelated = '\n  next: Find out why `url` is `1` in A, but `""` in B. It decides about this call.\n';
		expect(textFor({ ...reason, a: ['1'], b: ['""'] }, [value])).toContain(unrelated);
		expect(textFor({ ...reason, a: ['1'], b: ['""'] }, [{ ...value, leadsToReason: true }])).toContain(
			'\n  next: Find out why `g(1)` is 1 in A, but 2 in B. What it is computed from is the same.\n',
		);
	});

	it.each([
		[{ from: 'browser', name: 'push' }, "the browser's `push`", ''],
		[
			{ from: 'browser', name: 'push', ofAnotherFrame: true },
			"the browser's `push` of another frame",
			' Each frame has its own functions of the browser.',
		],
		[{ from: 'script', name: 'push' }, "`push` from a script that isn't recorded", ''],
		[{ from: 'script', name: '' }, "a function without a name from a script that isn't recorded", ''],
		[{ from: 'unknown', name: '' }, 'a function of unknown origin, such as a proxy', ''],
	] as const)('says what is known about a function that is not recorded: %o', (alternative, words, note) => {
		const text = textFor({
			kind: 'callee',
			expression: 'x.push',
			location,
			missingIn: 'b',
			alternatives: [alternative],
		});
		expect(text).toContain(`, but in B, it runs another function: ${words}\n`);
		expect(text).toContain(
			`\n  next: Find out why \`x.push\` is another function in B. There, it's ${words}.${note}\n`,
		);
	});

	it('has the function that runs instead, if it is known', () => {
		const reason = { kind: 'callee', expression: 'history.push', location, missingIn: 'b' } as const;
		const instead = { name: 'patched', location: { ...location, column: 35 } };
		expect(textFor({ ...reason, instead, alternatives: [instead] })).toContain(
			'\n  reason: both versions get to the call of `history.push` (/app.js:1:23), but in B, it runs another function: `patched` (/app.js:1:35)\n',
		);
		expect(textFor({ ...reason, instead, alternatives: [instead] })).toContain(
			"\n  next: Find out why `history.push` is another function in B. There, it's `patched` (/app.js:1:35).\n",
		);
		const several = [instead, ...['x', 'y', 'z'].map((name) => ({ from: 'browser', name }) as const)];
		expect(textFor({ ...reason, alternatives: several.slice(0, 2) })).toContain(
			", but in B, it runs one of several others: `patched` (/app.js:1:35) or the browser's `x`\n",
		);
		expect(textFor({ ...reason, missingIn: 'a', alternatives: several })).toContain(
			"\n  next: Find out why `history.push` is another function in A. There, it's `patched` (/app.js:1:35), the browser's `x`, the browser's `y` or 1 more.\n",
		);
	});
});
