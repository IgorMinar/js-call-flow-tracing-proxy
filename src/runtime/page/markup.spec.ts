import { describe, expect, it } from 'vitest';
import { instrumentMarkup, mayHaveHandlers, prependScript, scriptKindOf } from './markup.ts';

/** Marks each piece of code that would be instrumented. */
const mark = (html: string): string => instrumentMarkup(html, (code, kind) => `[${kind}:${code}]`).html;

describe('instrumentMarkup', () => {
	it.each([
		['<script>a()</script>', '<script>[script:a()]</script>'],
		['<SCRIPT type="module">\na()</SCRIPT >', '<SCRIPT type="module">[module:\na()]</SCRIPT >'],
		[
			"<script type='text/javascript' data-x='>'>a()</script>x",
			"<script type='text/javascript' data-x='>'>[script:a()]</script>x",
		],
		['<p>1<script>a</script><script>b</script>', '<p>1<script>[script:a]</script><script>[script:b]</script>'],
	])('finds the scripts in %s', (html, expected) => {
		expect(mark(html)).toBe(expected);
	});

	it.each([
		'<script src="a.js"></script>',
		'<script src=a.js>ignored()</script>',
		'<script type="importmap">{}</script>',
		'<script type="text/template"><p>1</p></script>',
		'<script> </script>',
		'<scripts>a()</scripts>',
		'<!-- <script>a()</script> -->',
		'<style>/* <script>a()</script> */</style>',
		'<textarea><script>a()</script></textarea>',
		'plain text',
	])('leaves %s alone', (html) => {
		expect(mark(html)).toBe(html);
	});

	it('says when the text ends inside of a script', () => {
		expect(instrumentMarkup('<script>a(', () => 'x')).toEqual({ html: '<script>a(', isCut: true });
		expect(instrumentMarkup('<script>a()</script>', () => 'x').isCut).toBe(false);
	});
});

describe('scriptKindOf', () => {
	it('knows what browsers run', () => {
		const kindsOf = (...types: (string | null)[]): unknown[] => types.map((type) => scriptKindOf(type, null));
		expect(kindsOf(null, '', ' text/JavaScript\n', 'application/x-ecmascript')).toEqual(
			Array.from({ length: 4 }, () => 'script'),
		);
		expect(kindsOf('Module', 'module ')).toEqual(['module', 'module']);
		expect(kindsOf('importmap', 'text/plain', 'inert', 'application/json', ' ', '\xa0text/javascript')).toEqual(
			Array.from({ length: 6 }, () => undefined),
		);
	});

	it('only looks at the language without a type', () => {
		expect(scriptKindOf(null, 'JavaScript')).toBe('script');
		expect(scriptKindOf(null, '')).toBe('script');
		expect(scriptKindOf('', 'vbscript')).toBe('script');
		expect(scriptKindOf(null, 'vbscript')).toBeUndefined();
		expect(scriptKindOf(null, ' ')).toBeUndefined();
	});
});

describe('mayHaveHandlers', () => {
	it('looks for attributes that start with `on`', () => {
		expect(mayHaveHandlers('<a onclick="x()">')).toBe(true);
		expect(mayHaveHandlers("<a class='b'onclick = x()>")).toBe(true);
		expect(mayHaveHandlers('<a class="button">one = 1</a>')).toBe(false);
	});
});

describe('prependScript', () => {
	it('keeps the doctype first', () => {
		expect(prependScript('<!-- x --><!DOCTYPE html><p>', 'a()', 'n')).toBe(
			'<!-- x --><!DOCTYPE html><script nonce="n">a()</script><p>',
		);
		expect(prependScript('<p>', 'a()', '')).toBe('<script>a()</script><p>');
	});
});
