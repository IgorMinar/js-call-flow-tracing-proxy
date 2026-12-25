import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { ScriptKind } from '../trace/types.ts';
import { instrument } from './instrument.ts';
import { parseWithMeriyah } from './parse-meriyah.ts';
import { parseWithOxc } from './parse-oxc.ts';
import { strip } from './strip.ts';
import { instrumentSource, runInstrumented } from './test-helpers.ts';

function readLibrary(file: string): string {
	return readFileSync(new URL(`../../node_modules/${file}`, import.meta.url), 'utf8');
}

describe('both parsers', () => {
	/** Real code: minified, bundled, and with many authors. */
	it.each<[string, ScriptKind]>([
		['meriyah/dist/meriyah.min.mjs', 'module'],
		['meriyah/dist/meriyah.umd.js', 'script'],
		['playwright-core/lib/coreBundle.js', 'script'],
	])('lead to the same code and functions for %s', (file, kind) => {
		const source = readLibrary(file);
		const options = { kind, baseId: 0 };
		const withOxc = instrument(source, parseWithOxc(source, kind), options);
		const withMeriyah = instrument(source, parseWithMeriyah(source, kind), options);
		expect(withMeriyah.code === withOxc.code).toBe(true);
		expect(JSON.stringify(withMeriyah.functions) === JSON.stringify(withOxc.functions)).toBe(true);
		expect(withOxc.functions.length).toBeGreaterThan(200);
		expect(strip(withOxc.code) === source).toBe(true);
		if (kind === 'script') expect(() => new vm.Script(withOxc.code)).not.toThrow();
	});

	// `instrumentSource()` compares the results of the parsers.
	it.each([
		'\ufefff(() => "😀", () => 1)',
		'/* 😀 é */ f(() => "\\ud800", () => 1)',
		'f(() => "\\u{1F600}\\x41\\\n", () => `a\\n${1}\r\nb`, () => 0x1fn, () => /[/]\\/(?<a>b)/dgimsuy)',
		'a?.b?.[c]?.(() => 1).d; delete a?.b; new (a?.b)(() => 1)',
		'({ __proto__: null, "a": () => 1, get: () => 2, async: () => 3, async *b() {}, [`c`]: () => 4 })',
		'let async; async = async async => async; var let_ = async () => {}',
		'label: { break label; } if (a) function b() {} else function c() {}',
		'class A { static async; static get; get; set; static static; "a" = f(); 1 = f(); accessor; }',
		'@a() class A { @b(() => 1) @c static d() {} @e accessor f = g(); }',
		'(a) = () => 1; ((b)) = function () {}; [(c)] = [() => 1]; for ((d) of []) ;',
	])('agree about %j', (source) => {
		instrumentSource(source);
	});

	it.each([parseWithOxc, parseWithMeriyah])('accept what each kind of script allows, with %o', (parse) => {
		const accepts = (source: string, kind: ScriptKind) => {
			try {
				parse(source, kind);
				return true;
			} catch (error) {
				expect(error).toBeInstanceOf(SyntaxError);
				return false;
			}
		};
		const kindsThatAccept = (source: string) =>
			(['script', 'module', 'eval', 'function', 'handler'] as const).filter((kind) => accepts(source, kind));
		expect(kindsThatAccept('import "a"')).toEqual(['module']);
		expect(kindsThatAccept('await a')).toEqual(['module']);
		expect(kindsThatAccept('return a')).toEqual(['eval', 'handler']);
		expect(kindsThatAccept('new.target')).toEqual(['eval', 'handler']);
		expect(kindsThatAccept('<!-- a')).toEqual(['script', 'eval', 'function', 'handler']);
		expect(kindsThatAccept('}{')).toEqual([]);
	});
});

it('leaves a real library working', () => {
	const source = readLibrary('meriyah/dist/meriyah.umd.js');
	const { context: instrumented, runtime } = runInstrumented(source);
	const original = vm.createContext({});
	vm.runInContext(source, original);

	// The library is a parser, so let it parse a part of itself. That also needs `toString()` to work.
	const parse = 'JSON.stringify(meriyah.parse(`(${meriyah.parse})`, { ranges: true }))';
	expect(vm.runInContext(parse, instrumented)).toBe(vm.runInContext(parse, original));
	expect(runtime.events.length).toBeGreaterThan(500);
	expect(runtime.depth()).toBe(0);
});
