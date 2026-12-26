import { describe, expect, it } from 'vitest';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import { instrumentSource } from '../instrument/test-helpers.ts';
import { leadsTo } from './value-flow.ts';

describe('finding out whether a value decides about a condition', () => {
	/** In the code, `/*1*\/` comes right before the value, and `/*2*\/` right before and after the condition. */
	it.each([
		['the condition', 'function f(x) { if (/*2*/ /*1*/x > 1 /*2*/) g() }', true],
		['a part of it', 'function f(x) { if (/*2*/x && /*1*/x.y/*2*/) g() }', true],
		['the value of a variable', 'function f(x) { const y = /*1*/x.y; if (/*2*/y/*2*/) g() }', true],
		[
			'a value that another variable passes on',
			'function f(x) { const { y } = /*1*/x.y; let z; z = y; if (/*2*/z/*2*/) g() }',
			true,
		],
		['an argument for the function', 'function f(x, y) { if (/*2*/y/*2*/) g() } f(1, /*1*/z.y)', true],
		['a default value', 'function f(x = /*1*/z.y) { if (/*2*/x/*2*/) g() }', true],
		['a value in a loop', 'function f(l) { for (const x of /*1*/l.y) if (/*2*/x/*2*/) g() }', true],
		['something else', 'function f(x) { h(/*1*/x.y); if (/*2*/x/*2*/) g() }', false],
		['another argument', 'function f(x, y) { if (/*2*/y/*2*/) g() } f(/*1*/z.y, 1)', false],
		[
			'a variable of another function',
			'function f(y) { if (/*2*/y/*2*/) g() } function h() { const y = /*1*/z.y }',
			false,
		],
		['a property with the same name', 'function f(x) { const y = /*1*/z.y; if (/*2*/x.y/*2*/) g() }', false],
	])('knows %s', (_, source, expected) => {
		const fn = instrumentSource(source).functions.find(({ name }) => name === 'f')!;
		const program = parseWithMeriyah(source, 'script');
		const start = source.indexOf('/*2*/') + 5;
		const text = source.slice(start, source.indexOf('/*2*/', start));
		const condition = { start: start + text.search(/[xyz]/), end: start + text.trimEnd().length };
		expect(leadsTo(program, fn, source.indexOf('/*1*/') + 5, condition)).toBe(expected);
	});
});
