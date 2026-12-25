import { describe, expect, it } from 'vitest';
import type { DiffReport, FunctionRef } from '../diff/types.ts';
import { instrument } from '../instrument/instrument.ts';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import type { Observation } from '../record/recorder.ts';
import type { Recording, TraceEvent } from '../trace/types.ts';
import { addValues, focusOf } from './explain.ts';
import { formatText } from './text.ts';

/** Values by the text of the expression. After a `|` comes the text that follows it, if there are others like it. */
type Values = Record<string, string>;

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
		Object.entries(values).map(([key, value]) => {
			const [expression = ''] = key.split('|');
			const start = source.indexOf(key.replace('|', ''));
			const fn = functions.findLast((fn) => fn.start <= start && start < fn.end)!;
			return { fn: fn.textHash, start: start - fn.start, end: start - fn.start + expression.length, value };
		});
	const explain = (a: Values[], b: Values[]) => {
		const focus = focusOf(report, [recording], [recording]);
		addValues(report, focus, { a: a.map(observe), b: b.map(observe) }, [recording]);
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
			'    `e.target` (/app.js:1:27)\n      a: #document\n      b: <wf-document>\n      starts here:',
		);
		expect(text).toContain('  next: Find out why `e.target` is #document in A, but <wf-document> in B.');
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
