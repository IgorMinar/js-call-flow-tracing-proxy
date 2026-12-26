import { describe, expect, it } from 'vitest';
import { describeFunction, findAuthoredFunctions, functionAt } from './authored-functions.ts';

/** `kind name` of each function, in the order of the source. */
function functionsOf(source: string, text: string): string[] {
	const functions = findAuthoredFunctions(source, text);
	return functions
		.toSorted((x, y) => x.position - y.position || y.end - x.end)
		.map((fn) => `${fn.kind} ${describeFunction(functions, fn)}`);
}

describe('findAuthoredFunctions', () => {
	it('names functions like the recorder does', () => {
		const text = `
			function declared() {}
			const assigned = () => {};
			module.exports.total = function () {};
			const object = { method() {}, get size() { return 1; }, property: () => {} };
			class Cart {
				constructor() {}
				render() {}
				static create() {}
				#secret() {}
				onClick = () => {};
				static { setup(); }
			}
			export default function () {}
		`;
		expect(functionsOf('cart.js', text)).toEqual([
			'function declared',
			'arrow assigned',
			'function module.exports.total',
			'method method',
			'get size',
			'arrow property',
			'constructor Cart',
			'method Cart#render',
			'method Cart.create',
			'method Cart##secret',
			'field Cart#onClick',
			'arrow onClick',
			'static-block Cart',
			'function default',
		]);
	});

	it('describes anonymous functions by the function around them', () => {
		const text = 'function load() { get(() => {}); get(() => { later(function () {}); }); }\nrun(() => {});';
		expect(functionsOf('load.js', text)).toEqual([
			'function load',
			'arrow load > arrow fn 1',
			'arrow load > arrow fn 2',
			'function load > arrow fn 2 > function 1',
			'arrow arrow fn 1',
		]);
	});

	it.each([
		['cart.ts', 'function total(this: Cart, items: Item[]): number;\nfunction total(items) { return <number>items; }'],
		['cart.tsx', 'function total<T,>(items: T[]) { return <p>{items as any}</p>; }'],
		['cart.jsx', 'function total() { return <p/>; }'],
		['webpack://shop/./cart.js?1234', 'function total() { return <p/>; }'],
		[
			'Cart.vue',
			'<template><p @click="x => {}">{{ a < b }}</p></template>\n<script setup lang="ts">\nfunction total(a: number) {}\n</script>',
		],
	])('parses %s', (source, text) => {
		expect(functionsOf(source, text)).toEqual(['function total']);
		const [fn] = findAuthoredFunctions(source, text);
		expect(text.slice(fn!.position)).toMatch(/^function total[(<][a-z)T]/);
	});

	it('finds nothing in a file that is not JavaScript', () => {
		expect(findAuthoredFunctions('style.css', '.cart { color: red }')).toEqual([]);
	});

	it('handles code that is nested very deeply', () => {
		const text = `${'(() => '.repeat(300)}1${')'.repeat(300)}`;
		expect(findAuthoredFunctions('deep.js', text)).toHaveLength(300);
	});
});

describe('functionAt', () => {
	const text =
		'export async function load(url = () => "/") { class A { static async run() {} } return [1].map((x) => x); }';
	const functions = findAuthoredFunctions('load.js', text);
	const nameAt = (snippet: string, kind?: 'function' | 'method' | 'arrow'): string | undefined => {
		const fn = functionAt(functions, text.indexOf(snippet), kind);
		return fn && describeFunction(functions, fn);
	};

	it.each(['export', 'async function', 'function', 'load', '(url'])('finds a function from its head: %s', (snippet) => {
		expect(nameAt(snippet, 'function')).toBe('load');
	});

	it.each(['static async', 'async run', 'run', '() {} }'])('finds a method from its head: %s', (snippet) => {
		expect(nameAt(snippet, 'method')).toBe('A.run');
	});

	it('prefers the innermost function', () => {
		expect(nameAt('() => "/"', 'arrow')).toBe('url');
		expect(nameAt('(x) =>', 'arrow')).toBe('load > arrow fn 1');
	});

	it('finds a function that a compiler turned into another kind', () => {
		expect(nameAt('run', 'function')).toBe('A.run');
	});

	it('finds nothing in a body, because a wrong name is worse than none', () => {
		expect(nameAt('return [1]', 'function')).toBeUndefined();
	});
});
