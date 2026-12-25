// cspell:ignore Bwtt

import { describe, expect, it } from 'vitest';
import type { FunctionRecord } from '../trace/types.ts';
import { hashText } from './hash.ts';
import { instrumentSource } from './test-helpers.ts';

/** The functions of a script, without the script itself. */
function functionsOf(source: string): FunctionRecord[] {
	return instrumentSource(source, 'module').functions.slice(1);
}

function namesOf(source: string): string[] {
	return functionsOf(source).map(({ name }) => name);
}

describe('function records', () => {
	it('starts with the script itself', () => {
		const source = '// first\n() => {} // last';
		expect(instrumentSource(source, 'module').functions[0]).toMatchObject({
			index: 0,
			name: '(module)',
			kind: 'toplevel',
			start: 0,
			end: source.length,
			line: 1,
			column: 1,
			parent: -1,
			arity: 0,
		});
	});

	it('names functions like the engines do, and members after their class', () => {
		expect(namesOf('function a() {} export default function () {}')).toEqual(['a', 'default']);
		expect(namesOf('const a = () => {}, b = (function () {}), c = function d() {}')).toEqual(['a', 'b', 'd']);
		expect(namesOf('a.b.c = () => {}; this.d = () => {}; e[f] = () => {}; g ||= () => {}')).toEqual([
			'a.b.c',
			'this.d',
			'e[]',
			'g',
		]);
		expect(namesOf('({ a() {}, "b-c": () => {}, 1: () => {}, [d]() {}, get e() {} })')).toEqual([
			'a',
			'b-c',
			'1',
			'[computed]',
			'e',
		]);
		expect(namesOf('class A { constructor() {} b() {} static c() {} #d() {} e = () => {}; static { } }')).toEqual([
			'A',
			'A#b',
			'A.c',
			'A.#d',
			'A#e',
			'A',
		]);
		expect(namesOf('const A = class { b() {} }; (class { c() {} })')).toEqual(['A#b', '(anonymous class)#c']);
		expect(namesOf('const { a = () => {} } = b; f(() => {})')).toEqual(['a', '']);
	});

	it('has the kind, the number of parameters and the enclosing function', () => {
		const source = `
			function outer(a, { b }, ...c) { return () => {} }
			class A { constructor(a = f()) {} get b() {} set b(v) {} c = f(); static d = f(); static {} e() {} }
		`;
		expect(functionsOf(source).map(({ kind, arity, parent }) => [kind, arity, parent])).toEqual([
			['function', 3, 0],
			['arrow', 0, 1],
			['constructor', 1, 0],
			['param-default', 0, 3],
			['get', 0, 0],
			['set', 1, 0],
			['field', 0, 0],
			['static-field', 0, 0],
			['static-block', 0, 0],
			['method', 0, 0],
		]);
	});

	it('has the position in the original source', () => {
		const source = 'a(() => 1);\r\nb(\n\tfunction () {});\rc = class { static async d() {} };\u2028(() => 2)';
		expect(functionsOf(source).map(({ start, end, line, column }) => [source.slice(start, end), line, column])).toEqual(
			[
				['() => 1', 1, 3],
				['function () {}', 3, 2],
				['static async d() {}', 4, 13],
				['() => 2', 5, 2],
			],
		);
	});

	it('starts a method after its decorators', () => {
		const source = 'class A { @b(() => 1) /* c */ d() {} }';
		expect(functionsOf(source).map(({ start, end }) => source.slice(start, end))).toEqual(['() => 1', 'd() {}']);
	});

	it('sorts functions by position, also around computed names', () => {
		const functions = functionsOf('class A { [(() => "a")()]() {} b = f(() => 1); c(d = f(() => 2)) { () => 3 } }');
		const starts = functions.map(({ start }) => start);
		expect(starts).toEqual(starts.toSorted((a, b) => a - b));
	});
});

describe('text hashes', () => {
	it('are equal for functions with the same text, wherever they are', () => {
		const [, a, b] = functionsOf('function x() { return () => { () => 1 } }; y(() => { () => 1 })').filter(
			({ kind }) => kind === 'arrow' || kind === 'function',
		);
		const inner = functionsOf('function x() { return () => { () => 1 } }; y(() => { () => 1 })');
		expect(a!.textHash).toBe(inner[1]!.textHash);
		expect(inner[3]!.textHash).toBe(inner[1]!.textHash);
		expect(b!.textHash).toBe(inner[4]!.textHash);
		expect(inner[2]!.textHash).toBe(inner[4]!.textHash);
	});

	it('change with any character, also inside nested functions', () => {
		const texts = ['() => { () => 1 }', '() => { () => 2 }', '() => { () => 1  }', '() => {  () => 1 }'];
		const hashes = texts.map((text) => functionsOf(text)[0]!.textHash);
		expect(new Set(hashes).size).toBe(texts.length);
	});
});

describe('shape hashes', () => {
	const shapeOf = (source: string) => functionsOf(source)[0]!.shapeHash;

	it.each([
		['names', 'function total(items) { return items.map(double).length }', 'function t(e){return e.map(n).length}'],
		['labels', '() => { outer: for (;;) break outer }', '()=>{a:for(;;)break a}'],
		[
			'private names',
			'() => class { #count = 0; get() { return this.#count } }',
			'()=>class{#a=0;get(){return this.#a}}',
		],
		['quotes and number formats', '() => ["a", 1000, 0x10]', "()=>['a',1e3,16]"],
		['quoted property names', '() => ({ "a": 1 })', '()=>({a:1})'],
		['shorthand properties', '({ a }) => ({ a })', '({a:e})=>({a:e})'],
		['parentheses', '() => (a, (b))', '()=>(a,b)'],
		['the contents of nested functions', '() => f(() => 1)', '() => f(() => 2)'],
		[
			'content hashes in the names of files',
			'() => [import("./help-yMaNUmvt.js"), new URL("/assets/help-4f3a9c21.css", a)]',
			'() => [import("./help-CBwtt1O_.js"), new URL("/assets/help-B7mYzpQt.css", a)]',
		],
	])('ignore %s', (_, a, b) => {
		expect(shapeOf(a)).toBe(shapeOf(b));
	});

	it.each([
		['operators', '() => a + b', '() => a - b'],
		['property names', '() => a.b', '() => a.c'],
		['property names in objects', '() => ({ a: 1 })', '() => ({ b: 1 })'],
		['computed properties', '() => a.b', '() => a[b]'],
		['literals', '() => "a"', '() => "b"'],
		['names of files', '() => import("./cart-yMaNUmvt.js")', '() => import("./help-yMaNUmvt.js")'],
		['regular expressions', '() => /a/g', '() => /a/i'],
		['templates', '() => `a${b}`', '() => `c${b}`'],
		['optional calls', '() => a?.b', '() => a.b'],
		['the kind of a function', 'async () => a', '() => a'],
		['the number of nested functions', '() => f(() => 1)', '() => f(() => 1, () => 1)'],
		['the number of parameters', '(a) => 1', '(a, b) => 1'],
		['declarations', '() => { let a }', '() => { var a }'],
		['meta properties', '() => { import.meta }', 'function f() { new.target }'],
	])('differ for different %s', (_, a, b) => {
		expect(shapeOf(a)).not.toBe(shapeOf(b));
	});
});

describe('hashText', () => {
	it('gives 16 digits, and does not change between versions, because recordings contain it', () => {
		expect(hashText('')).toMatch(/^[0-9a-f]{16}$/);
		expect(hashText('function f() {}')).toBe('d6644f07866d62f0');
	});

	it('has no collisions among many similar texts', () => {
		const hashes = new Set(Array.from({ length: 50_000 }, (_, index) => hashText(`function f${index}() {}`)));
		expect(hashes.size).toBe(50_000);
	});
});
