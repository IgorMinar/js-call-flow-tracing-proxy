import { describe, expect, it } from 'vitest';
import {
	describeOriginal,
	instrumentMarkup,
	mayHaveHandlers,
	originalDocumentOf,
	prependScript,
	restoreFrames,
	scriptKindOf,
	type MarkupChanges,
} from './markup.ts';

/** Marks each piece of code that would be instrumented. */
const changes: MarkupChanges = {
	instrument: (code, kind) => `[${kind}:${code}]`,
	changeFrame: (name, value) => (name === 'srcdoc' || value.includes('blob:') ? `[${name}:${value}]` : undefined),
};
const mark = (html: string): string => instrumentMarkup(html, changes).html;

describe('instrumentMarkup', () => {
	it.each([
		['<script>a()</script>', '<script>[script:a()]</script>'],
		['<SCRIPT type="module">\na()</SCRIPT >', '<SCRIPT type="module">[module:\na()]</SCRIPT >'],
		[
			"<script type='text/javascript' data-x='>'>a()</script>x",
			"<script type='text/javascript' data-x='>'>[script:a()]</script>x",
		],
		[
			'<script nomodule type=module>a()</script><script for=window event=" onLoad() ">b()</script>',
			'<script nomodule type=module>[module:a()]</script><script for=window event=" onLoad() ">[script:b()]</script>',
		],
		['<script data-x=" src=a nomodule">a()</script>', '<script data-x=" src=a nomodule">[script:a()]</script>'],
		['<p>1<script>a</script><script>b</script>', '<p>1<script>[script:a]</script><script>[script:b]</script>'],
		['<p title=">" class=a">1<script>a</script>', '<p title=">" class=a">1<script>[script:a]</script>'],
		[
			'<template><template shadowrootmode=open></template><script>a</script></template><script>b</script>',
			'<template><template shadowrootmode=open></template><script>a</script></template><script>[script:b]</script>',
		],
		[
			'<template shadowrootmode=open><template></template><script>a</script></template>',
			'<template shadowrootmode=open><template></template><script>[script:a]</script></template>',
		],
	])('finds the scripts in %s', (html, expected) => {
		expect(mark(html)).toBe(expected);
	});

	it('finds the documents of iframes', () => {
		expect(mark(`<iframe name=a srcdoc="<script>a('>')</script>"><IFRAME SrcDoc = 'b' src='blob:c'>`)).toBe(
			`<iframe name=a srcdoc=[srcdoc:"<script>a('>')</script>"]><IFRAME SrcDoc = [srcdoc:'b'] src=[src:'blob:c']>`,
		);
		const { html } = instrumentMarkup('<script>a()</script><iframe srcdoc=b>', { changeFrame: () => '"c"' });
		expect(html).toBe('<script>a()</script><iframe srcdoc="c">');
	});

	it.each([
		'<script src="a.js"></script>',
		'<script src=a.js>ignored()</script>',
		'<script src>ignored()</script>',
		'<script type="importmap">{}</script>',
		'<script nomodule>a()</script>',
		"<script NoModule='' >a()</script>",
		'<script for="a" event="onclick">a()</script>',
		'<script type="text/template"><p>1</p></script>',
		'<script> </script>',
		'<scripts>a()</scripts>',
		'<!-- <script>a()</script> -->',
		'<style>/* <script>a()</script> */</style>',
		'<textarea><script>a()</script></textarea>',
		'<p title="<script>a()</script>">',
		'<iframe src="/a.html"></iframe>',
		'<iframe name="src=blob: srcdoc=1"></iframe>',
		'<iframes srcdoc="1">',
		'plain text',
	])('leaves %s alone', (html) => {
		expect(mark(html)).toBe(html);
	});

	it('says when the text ends inside of a script', () => {
		expect(instrumentMarkup('<script>a(', changes)).toEqual({ html: '<script>a(', isCut: true });
		expect(instrumentMarkup('<script>a()</script>', changes).isCut).toBe(false);
	});
});

describe('scriptKindOf', () => {
	const kindOf = (attributes: Record<string, string>): unknown => scriptKindOf((name) => attributes[name]);

	it('knows what browsers run', () => {
		const kindsOf = (...types: (string | null)[]): unknown[] =>
			types.map((type) => scriptKindOf((name) => (name === 'type' ? type : null)));
		expect(kindsOf(null, '', ' text/JavaScript\n', 'application/x-ecmascript')).toEqual(
			Array.from({ length: 4 }, () => 'script'),
		);
		expect(kindsOf('Module', 'module ')).toEqual(['module', 'module']);
		expect(kindsOf('importmap', 'text/plain', 'inert', 'application/json', ' ', '\xa0text/javascript')).toEqual(
			Array.from({ length: 6 }, () => undefined),
		);
	});

	it('only looks at the language without a type', () => {
		expect(kindOf({ language: 'JavaScript' })).toBe('script');
		expect(kindOf({ language: '' })).toBe('script');
		expect(kindOf({ type: '', language: 'vbscript' })).toBe('script');
		expect(kindOf({ language: 'vbscript' })).toBeUndefined();
		expect(kindOf({ language: ' ' })).toBeUndefined();
	});

	it('knows which classic scripts browsers skip', () => {
		expect(kindOf({ nomodule: '' })).toBeUndefined();
		expect(kindOf({ nomodule: '', type: 'module' })).toBe('module');
		expect(kindOf({ for: 'button', event: 'onclick' })).toBeUndefined();
		expect(kindOf({ for: 'window', event: 'onclick' })).toBeUndefined();
		expect(kindOf({ for: '', event: '' })).toBeUndefined();
		expect(kindOf({ for: 'button' })).toBe('script');
		expect(kindOf({ for: ' Window', event: 'onLoad() ' })).toBe('script');
	});
});

describe('mayHaveHandlers', () => {
	it('looks for attributes that start with `on`', () => {
		expect(mayHaveHandlers('<a onclick="x()">')).toBe(true);
		expect(mayHaveHandlers("<a class='b'onclick = x()>")).toBe(true);
		expect(mayHaveHandlers('<a class="button">one = 1</a>')).toBe(false);
	});
});

describe('a changed document', () => {
	const original = '<p title="*/">\r\né\ud83d %41</p><script>a()</script>';
	const changed = `<!doctype html><script nonce="n">${describeOriginal(original)}runtime()</script><p>changed</p>`;
	const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

	it('knows its original', () => {
		expect(originalDocumentOf(changed)).toBe(original);
		expect(originalDocumentOf(original)).toBe(original);
	});

	it('has its original in the HTML of its iframe', () => {
		const urls = new Map([['blob:changed', 'blob:original']]);
		const html = (srcdoc: string, url: string): string =>
			`<iframe class="a" srcdoc="${escape(srcdoc)}"></iframe><iframe src="${url}"></iframe><img src="blob:other">`;
		const restored = restoreFrames(html(changed, 'blob:changed').repeat(2), { escape, urls });
		expect(restored).toBe(html(original, 'blob:original').repeat(2));
	});
});

describe('prependScript', () => {
	it.each([
		['', '<p>'],
		['<!-- x --><!DOCTYPE html>', '<p>'],
		['<!doctype html>\n<HTML lang=">">\n<!-- <p> -->\n<head class=a>', '\n<title></title>'],
		['<html>\n', '<header>'],
		['<!-->', '<p><!-- x -->'],
		['<?xml version="1.0"?>\n<!doctype html></p><!x><html>', '<body>'],
	])('keeps the start of a document: %s', (start, content) => {
		expect(prependScript(start + content, 'a()', 'n')).toBe(`${start}<script nonce="n">a()</script>${content}`);
		expect(prependScript(start + content, 'a()', '')).toBe(`${start}<script>a()</script>${content}`);
	});
});
