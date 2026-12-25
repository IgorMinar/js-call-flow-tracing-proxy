// cspell:ignore Bwtt

import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import type { FunctionIndex } from '../trace/labels.ts';
import { describeScript } from '../trace/testing/function-table.ts';
import { writeTrace } from '../trace/testing/written-recording.ts';
import type { Recording, ScriptRecord } from '../trace/types.ts';
import { matchFunctions } from './functions.ts';

/** Gives the scripts ids, like the recorder does. */
function recordingOf(...scripts: ScriptRecord[]): Recording {
	let baseId = 1;
	return {
		...writeTrace(),
		scripts: scripts.map((script, id) => {
			const result = { ...script, id, baseId };
			baseId += script.functions.length;
			return result;
		}),
	};
}

/** Lists the matched functions of two recordings, as pairs of names. */
function matchedNames(a: Recording, b: Recording): [string, string][] {
	const { indexes } = matchFunctions([[a], [b]]);
	const names = (recording: Recording, index: number): Map<number, string> =>
		new Map(
			recording.scripts.flatMap((script) =>
				script.functions.map(({ index: position, kind, name }) => [
					indexes[index]!.labelOf(script.baseId + position),
					(kind !== 'toplevel' && name) || `${script.url.split('/').at(-1)}#${position}`,
				]),
			),
		);
	const namesB = names(b, 1);
	return [...names(a, 0)].flatMap(([label, name]) => (namesB.has(label) ? [[name, namesB.get(label)!]] : []));
}

const script = (url: string, source: string): ScriptRecord => describeScript(source, `https://example.test/${url}`);

describe('matchFunctions', () => {
	it('matches functions by content, whatever the URL is', () => {
		const a = script('a.js', 'function one() { return 1 } function two() { return "two" }');
		const b = script('chunks/b.js', 'function two() { return "two" } function three() { return [] }');
		expect(matchedNames(recordingOf(a), recordingOf(b))).toEqual([
			['a.js#0', 'b.js#0'],
			['two', 'two'],
		]);
	});

	it('matches functions with other variable names', () => {
		const a = script('a.js', 'function add(first, second) { return first + second.length }');
		const b = script('b.js', 'function x(e, t) { return e + t.length }');
		expect(matchedNames(recordingOf(a), recordingOf(b))).toContainEqual(['add', 'x']);
	});

	it('does not match functions that call something else', () => {
		const a = script('a.js', 'function save(cart) { return cart.save() }');
		const b = script('b.js', 'function load(cart) { return cart.load() }\nfunction other() {}');
		expect(matchedNames(recordingOf(a), recordingOf(b))).toEqual([]);
	});

	it('tells equal functions apart by their parents and their order', () => {
		const source = (names: string[]): string =>
			names.map((name) => `function ${name}() { return { on: () => {}, off: () => {}, id: "${name[0]}" } }`).join('\n');
		const a = recordingOf(script('a.js', source(['first', 'second'])));
		const b = recordingOf(script('b.js', source(['second', 'first'])));
		const { indexes } = matchFunctions([[a], [b]]);
		// 0 is the top level, then come `first`, its two callbacks, `second`, and its two callbacks.
		const labels = (index: number): number[] => [1, 2, 3, 4, 5, 6].map((fn) => indexes[index]!.labelOf(1 + fn));
		const [f, f1, f2, s, s1, s2] = labels(0);
		expect(labels(1)).toEqual([s, s1, s2, f, f1, f2]);
	});

	it('matches a changed function between two functions that did not change', () => {
		const source = (body: string): string =>
			`function a() { return "a" } function b() { ${body} } function c() { return "c" }`;
		const a = script('a.js', source('return render("old")'));
		const b = script('b.js', source('log(); return render("new")'));
		expect(matchedNames(recordingOf(a), recordingOf(b))).toContainEqual(['b', 'b']);
	});

	it('matches a changed function that has gained or lost nested functions', () => {
		const source = (body: string): string => `
			function a() { return "a" }
			function b() { ${body} }
			const c = () => "c";`;
		const a = script('a.js', source('setTimeout(() => render(), 10)'));
		const b = script('b.js', source('clearTimeout(1)'));
		expect(matchedNames(recordingOf(a), recordingOf(b))).toContainEqual(['b', 'b']);
	});

	it('matches what is in a function around the whole script', () => {
		const source = (body: string): string => `(function () {
			function save() { return "saved" }
			${body}
		})()`;
		const a = script('a.js', source('save();'));
		const b = script('b.js', source('const log = () => save(); log();'));
		expect(matchedNames(recordingOf(a), recordingOf(b))).toEqual([
			['a.js#0', 'b.js#0'],
			['a.js#1', 'b.js#1'],
			['save', 'save'],
		]);
	});

	it('matches changed functions by name if the scripts have kept their names', () => {
		const source = (...names: string[]): string => `
			function first() { return "first" }
			function second() { return "second" }
			${names.map((name) => `function ${name}() { return ${name}Of(this) }`).join('\n')}`;
		const a = recordingOf(script('a.js', source('open', 'close').replace('openOf(this)', 'openOf(this, "a")')));
		const b = recordingOf(script('b.js', source('close', 'open', 'toggle').replace('closeOf(', 'closeOf("b", ')));
		const names = matchedNames(a, b);
		expect(names).toHaveLength(5);
		expect(names).toContainEqual(['open', 'open']);
		expect(names).toContainEqual(['close', 'close']);
	});

	it('does not take another function for a changed one if the scripts have kept their names', () => {
		const source = (name: string): string => `
			function first() { return "first" }
			function ${name}() { return ${name}Of(this) }
			function last() { return "last" }`;
		const a = recordingOf(script('a.js', source('open')));
		const b = recordingOf(script('b.js', source('close').replace('this', 'this, 1')));
		expect(matchedNames(a, b)).toEqual([
			['a.js#0', 'b.js#0'],
			['first', 'first'],
			['last', 'last'],
		]);
	});

	it('matches lazy routes whose files have other content hashes', () => {
		const routes = (...files: string[]): string =>
			`const routes = [${files.map((file) => `{ load() { return import('./${file}.js') } }`).join()}];`;
		const [a, b] = [
			recordingOf(script('a.js', routes('home-yMaNUmvt', 'cart-B4f_x1Lk', 'help-CBwtt1O_'))),
			recordingOf(script('b.js', routes('cart-Zk3mLq-P', 'home-Tq81xmAb', 'help-WWqpLoKs'))),
		];
		const { indexes } = matchFunctions([[a], [b]]);
		const labels = indexes.map((index) => [2, 3, 4].map((id) => index.labelOf(id)));
		expect(labels[1]).toEqual([labels[0]![1], labels[0]![0], labels[0]![2]]);
	});

	it('matches several changed functions in a row only if they are of the same kind', () => {
		const list = (...items: string[]): string => `const list = [${items.join()}, () => "end"];`;
		const pairs = (...items: string[]): number =>
			matchedNames(
				recordingOf(script('a.js', list('() => a + 1', '() => b + 2', '(c) => c'))),
				recordingOf(script('b.js', list(...items))),
			).length;
		// The top level and the last function match in any case.
		expect(pairs('() => a - 10', '() => b * 20', '(c) => [c]')).toBe(5);
		expect(pairs('() => a - 10', '(c) => [c]', '() => b * 20')).toBe(2);
		expect(pairs('() => a - 10', '() => b * 20')).toBe(2);
	});

	it('matches scripts that have nothing in common but their address only if there is no doubt', () => {
		const data = (value: number): ScriptRecord => ({
			...script('page', `window.data${value} = ${value}`),
			inline: { line: 3, column: 1 },
		});
		expect(matchedNames(recordingOf(data(1)), recordingOf(data(2)))).toEqual([['page#0', 'page#0']]);
		expect(matchedNames(recordingOf(data(1)), recordingOf(data(2), data(3)))).toEqual([]);
	});

	it('matches an inline script that is different for each request in any number of recordings', () => {
		const request = (id: string, mode: string): Recording =>
			recordingOf(
				script(`${mode}?${id}`, `state["${id}"] = [() => save(), () => load(), () => load()]`),
				script(`${mode}?${id}`, `data["${id}"] = { time: 1 }`),
			);
		const a = ['x1', 'x2', 'x3', 'x4'].map((id) => request(id, 'page'));
		const b = ['y1', 'y2', 'y3'].map((id) => request(id, 'other'));
		const { indexes } = matchFunctions([a, b]);
		// The top level and the three functions of the first script, and the top level of the second one.
		const labels = indexes.map((index) => [1, 2, 3, 4, 5].map((id) => index.labelOf(id)));
		expect(new Set(labels[0]).size).toBe(5);
		expect(labels.slice(1, 4)).toEqual([labels[0], labels[0], labels[0]]);
		// The address of the second script is another one, and nothing else says that it's the same.
		expect(labels.slice(4).map((list) => list.slice(0, 4))).toEqual(b.map(() => labels[0]!.slice(0, 4)));
		expect(new Set(labels.slice(4).map((list) => list[4])).size).toBe(1);
	});

	describe('if the modes have a function in different files', () => {
		/** A script with functions that have no name, and other data for each request. */
		const request = (url: string, id: number, ...names: string[]): ScriptRecord =>
			script(url, [`id(${id})`, ...names.map((name) => `add(() => ${name}())`)].join(';\n'));
		/** The labels of all functions except the top levels. */
		const labelsOf = (index: FunctionIndex, { scripts }: Recording): number[] =>
			scripts.flatMap(({ functions, baseId }) => functions.slice(1).map((fn) => index.labelOf(baseId + fn.index)));
		const a = recordingOf(request('main.js', 1, 'start', 'shared'), request('chunk.js', 1, 'other', 'last'));

		it('matches it, although some recordings end before the file is there', () => {
			const main = request('main-b.js', 1, 'start');
			const b = recordingOf(main, request('chunk-b.js', 1, 'other', 'last', 'shared'));
			const withMore = recordingOf(main, request('chunk-b.js', 2, 'other', 'last', 'shared', 'more'));
			const { indexes } = matchFunctions([[a], [recordingOf(main), b, withMore]]);
			const [start, shared, other, last] = labelsOf(indexes[0]!, a);
			expect(labelsOf(indexes[2]!, b)).toEqual([start, other, last, shared]);
			expect(labelsOf(indexes[3]!, withMore).slice(0, 4)).toEqual([start, other, last, shared]);
		});

		it('matches the others in any number of recordings, although the file is different for each request', () => {
			const b = [1, 2, 3].map((id) => recordingOf(request('main-b.js', id, 'start', 'pause', 'stop')));
			const { indexes } = matchFunctions([[a], b]);
			const [first, ...others] = b.map((recording, position) => labelsOf(indexes[position + 1]!, recording));
			expect(first![0]).toBe(labelsOf(indexes[0]!, a)[0]);
			expect(others).toEqual([first, first]);
		});
	});

	it('gives the same script the same labels in all recordings', () => {
		const a = script('a.js', 'function one() { return 1 }');
		const b = script('b.js', 'function two() { return "2" }');
		const { indexes, sources } = matchFunctions([[recordingOf(a, b), recordingOf(b, a)], [recordingOf(b)]]);
		expect(indexes[0]!.labelOf(2)).toBe(indexes[1]!.labelOf(4));
		expect(indexes[0]!.labelOf(4)).toBe(indexes[2]!.labelOf(2));
		expect(sources.map((functions) => functions.size)).toEqual([4, 2]);
	});
});

describe('matchFunctions with minified builds', () => {
	/** Bundles real packages with another entry, so that names, order and module wrappers are different. */
	async function build(entry: string): Promise<{ script: ScriptRecord; origins: string[] }> {
		const bundle = await rolldown({
			input: 'entry',
			platform: 'browser',
			external: [/^node:/],
			logLevel: 'silent',
			plugins: [
				{
					name: 'entry',
					resolveId: (id) => (id === 'entry' ? `${import.meta.dirname}/entry.js` : null),
					load: (id) => (id === `${import.meta.dirname}/entry.js` ? entry : null),
				},
			],
		});
		const { output } = await bundle.generate({ format: 'esm', sourcemap: true, minify: true });
		await bundle.close();
		const { code, map } = output[0];
		const described = describeScript(code, 'https://example.test/app.js');
		const sourceMap = new TraceMap(JSON.stringify(map));
		const origins = described.functions.map(({ line, column }) => {
			const {
				source,
				line: sourceLine,
				column: sourceColumn,
			} = originalPositionFor(sourceMap, { line, column: column - 1 });
			return `${source}:${sourceLine}:${sourceColumn}`;
		});
		return { script: described, origins };
	}

	it('makes no wrong matches, and misses few functions', async () => {
		const [a, b] = await Promise.all([
			build(`
				import { parse } from 'meriyah';
				import { Parser } from 'parse5';
				import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
				globalThis.used = [parse('1'), Parser, TraceMap, originalPositionFor];
			`),
			build(`
				import { eachMapping, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
				import { Parser } from 'parse5';
				import { parse } from 'meriyah';
				const log = (map) => eachMapping(map, (mapping) => console.log(mapping));
				globalThis.used = [Parser, log, parse('2'), TraceMap, originalPositionFor];
			`),
		]);
		expect(a.script.hash).not.toBe(b.script.hash);
		const { indexes } = matchFunctions([[recordingOf(a.script)], [recordingOf(b.script)]]);
		const originByLabel = new Map(b.origins.map((origin, index) => [indexes[1]!.labelOf(1 + index), origin]));

		const wrong: string[] = [];
		let correct = 0;
		let missed = 0;
		a.origins.forEach((origin, index) => {
			// Some functions have no position of their own. The source map can't tell what's right for them.
			const isUnique = [a, b].every(({ origins }) => origins.filter((other) => other === origin).length === 1);
			if (!isUnique) return;
			const matched = originByLabel.get(indexes[0]!.labelOf(1 + index));
			if (matched === undefined) missed++;
			else if (matched === origin) correct++;
			else wrong.push(`${origin} is not ${matched}`);
		});
		expect(wrong).toEqual([]);
		expect(correct).toBeGreaterThan(450);
		expect(missed / (correct + missed)).toBeLessThan(0.02);
	});
});
