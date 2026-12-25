// cspell:ignore notit onfoo eacute voilà titl

import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { DocumentRecord, ScriptHints } from './documents.ts';
import { describeOriginal } from '../runtime/page/markup.ts';
import { rewriteHtml, type HtmlContext, type InlineScript } from './html.ts';

const sha256 = (text: string) => `sha256-${createHash('sha256').update(text).digest('base64')}`;
const RUNTIME = '<script nonce="P">RUNTIME</script>';

interface Options extends Partial<Omit<HtmlContext, 'document' | 'detachedScripts' | 'instrument'>> {
	policies?: string[];
	chunkSize?: number;
	instrument?: (script: InlineScript) => string | undefined;
}

async function rewrite(
	html: string | Buffer,
	{ policies = [], chunkSize = Infinity, instrument, ...options }: Options = {},
) {
	const document = new DocumentRecord('P');
	document.policies.push(...policies);
	const detachedScripts = new ScriptHints();
	const scripts: InlineScript[] = [];
	const warnings: string[] = [];
	const context: HtmlContext = {
		url: 'https://app.test/dir/page',
		type: 'document',
		encoding: 'utf-8',
		document,
		detachedScripts,
		reportOnlyPolicies: [],
		relaxation: { scriptSource: "'nonce-P'", connectSources: ['wss://app.test/__ft/'], trustedTypesPolicy: 'ft' },
		runtime: 'RUNTIME',
		guard: 'GUARD;',
		instrument: async (script) => {
			scripts.push(script);
			return instrument ? instrument(script) : `/*I*/${script.source}`;
		},
		isExcluded: (url) => url.includes('excluded'),
		warn: (message) => warnings.push(message),
		...options,
	};
	const input = Buffer.from(html);
	async function* chunks() {
		for (let start = 0; start < input.length; start += chunkSize) yield input.subarray(start, start + chunkSize);
	}
	const output: Buffer[] = [];
	for await (const chunk of rewriteHtml(chunks(), context)) output.push(chunk);
	const bytes = Buffer.concat(output);
	return { bytes, html: bytes.toString(), document, detachedScripts, scripts, warnings };
}

describe('the runtime', () => {
	test.each([
		[
			'after <head>',
			'<!doctype html><html><head><title>x</title></head>',
			`<!doctype html><html><head>${RUNTIME}<title>x</title></head>`,
		],
		[
			'before the first element',
			'<!doctype html>\n<!-- c -->\n<title>x',
			`<!doctype html>\n<!-- c -->\n${RUNTIME}<title>x`,
		],
		['before a body with a handler', '<html><body onload="a()">', `<html>${RUNTIME}<body __ft="" onload="/*I*/a()">`],
		['before the first text', '\n text <b>x</b>', `\n ${RUNTIME}text <b>x</b>`],
		['before the first script', '<script>a()</script>', `${RUNTIME}<script>/*I*/a()</script>`],
		['in an empty document', '', RUNTIME],
		['before a tag without an end', '<!doctype html><p', `<!doctype html>${RUNTIME}<p`],
		// Browsers ignore both, so the `<head>` tag still counts.
		['after end tags that mean nothing', '</p></><head class="x">', `</p></><head class="x">${RUNTIME}`],
		['before a meta policy', '<meta charset=utf-8>', `${RUNTIME}<meta charset=utf-8>`],
	])('goes %s', async (_name, input, expected) => {
		expect((await rewrite(input)).html).toBe(expected);
	});

	test.each(['<!-- <p>text', '<!doctype html', '<!-- --><!-- --', '<?xml'])(
		"doesn't become a part of the comment in %j",
		async (page) => {
			expect((await rewrite(page)).html).toBe(page);
		},
	);

	test("isn't added to fragments", async () => {
		const { html } = await rewrite('<p>x</p><script>a()</script>', { type: 'fragment' });
		expect(html).toBe('<p>x</p><script>GUARD;/*I*/a()</script>');
	});
});

test('everything that is not a script keeps its bytes, however the input is split', async () => {
	const page = Buffer.concat([
		Buffer.from(
			'<!DOCTYPE html>\r\n<HTML lang=en><head><meta charset="windows-1252">\r\n<TITLE>a &amp b &copy;</TITLE>',
		),
		Buffer.from(
			'<style>a>b{content:"\xe9"}</style></head><body class=\'x\' class="y"><p>caf\xe9 \x80 \xff &notit; &#0;<br/>',
			'latin1',
		),
		Buffer.from(
			'<table><p>misplaced</table></p><textarea>\n<script>no()</script></textarea><!-- <script>no()</script> -->',
		),
		Buffer.from(
			'<svg viewBox="0 0 1 1"><path d="M0"/><![CDATA[ <b> ]]></svg><b><i></b></i></nothing>\0<a href=x?a=1&b=2>',
		),
		Buffer.from(
			'<script type="text/template"><p></script><xmp><b></xmp><![if IE]><plaintext></body> \r \xe9',
			'latin1',
		),
	]);
	for (const chunkSize of [1, 2, 3, 7, 50, Infinity]) {
		const { bytes } = await rewrite(page, { type: 'fragment', encoding: undefined, chunkSize });
		expect(bytes.toString('latin1')).toBe(page.toString('latin1'));
	}
});

test.each([
	'a<p',
	'</>',
	'<b></>x</>',
	'<script>\r\nx',
	'<p>x<a href="y',
	'</p',
	'<!x',
	'<',
	'</',
	'<![CDATA[x',
	'<title>x</titl',
	'&am',
])('%j stays complete', async (page) => {
	for (const chunkSize of [1, 2, Infinity]) {
		expect((await rewrite(page, { type: 'fragment', chunkSize })).html).toBe(page);
	}
});

test('random pieces of markup keep their bytes, however they are split', async () => {
	const pieces =
		`< > / </ </> " ' = & &amp; <!-- --> --!> <!doctype <? ]]> <![CDATA[ <p <a <svg> </svg> <math> <title> </title>
		<textarea </textarea> <template> </template> <select> <table> <style> </style> <plaintext> <frameset> <head> </head> <body
		</p> <br/> <script> </script> <script </script a() x \0 \xa0 \xe9 \xff`.split(/\s/);
	const markup = fc
		.array(fc.constantFrom(...pieces, ' ', '\n', '\r'), { maxLength: 30 })
		.map((parts) => parts.join(''));
	await fc.assert(
		fc.asyncProperty(markup, fc.integer({ min: 1, max: 20 }), async (page, chunkSize) => {
			const input = Buffer.from(page, 'latin1');
			const { bytes } = await rewrite(input, { encoding: undefined, chunkSize });
			const { bytes: unsplit } = await rewrite(input, { encoding: undefined });
			expect(bytes).toEqual(unsplit);
			const original = bytes.toString('latin1').replace(RUNTIME, '').replaceAll('>/*I*/', '>');
			expect(original).toBe(page);
		}),
		{ numRuns: 1000, seed: 1 },
	);
});

test('a tag name can have any bytes', async () => {
	// In UTF-8, the last byte of `à` is a no-break space.
	const { html } = await rewrite('<my-voilà onclick="a()">');
	expect(html).toBe(`${RUNTIME}<my-voilà __ft="" onclick="/*I*/a()">`);
});

test('the result does not depend on how the input is split', async () => {
	const page = `<!doctype html><title>é</title><script>a("é😀")</script><body onload="b('é')"><p>text
		<iframe srcdoc="&lt;script&gt;c('é')&lt;/script&gt;"></iframe><script type=module>d()</script>end`;
	const { html } = await rewrite(page);
	for (const chunkSize of [1, 2, 3, 7, 50]) expect((await rewrite(page, { chunkSize })).html).toBe(html);

	// Text would have to be in a body, so that browsers would ignore the frames, and run the script.
	const frames = '<!doctype html>\n<frameset><script>a()</script></frameset>';
	for (const chunkSize of [1, 16, Infinity]) expect((await rewrite(frames, { chunkSize })).scripts).toEqual([]);
});

test('text is passed on without waiting for the next tag', async () => {
	const context: HtmlContext = {
		document: new DocumentRecord('P'),
		detachedScripts: new ScriptHints(),
		url: 'https://app.test/',
		type: 'fragment',
		encoding: 'utf-8',
		reportOnlyPolicies: [],
		relaxation: { scriptSource: '', connectSources: [], trustedTypesPolicy: '' },
		runtime: '',
		guard: '',
		instrument: async () => undefined,
		isExcluded: () => false,
		warn: () => {},
	};
	const { promise: never } = Promise.withResolvers<void>();
	async function* body() {
		yield Buffer.from('<p>Loading');
		yield Buffer.from(' more');
		await never;
	}
	const output = rewriteHtml(body(), context);
	let text = '';
	while (!text.endsWith('more')) text += (await output.next()).value;
	expect(text).toBe('<p>Loading more');
});

describe('inline scripts', () => {
	test('are instrumented by their type', async () => {
		const { scripts, html } = await rewrite(
			`<script>a()</script><script type="text/javascript">b()</script><script type=module>c()</script>` +
				`<script type="application/json">{}</script><script type="text/x-template">d()</script><script> </script>` +
				`<script language="JavaScript1.2">e()</script><SCRIPT TYPE="Text/JavaScript">f()</SCRIPT>`,
		);
		expect(scripts.map(({ source, kind }) => [source, kind])).toEqual([
			['a()', 'script'],
			['b()', 'script'],
			['c()', 'module'],
			['e()', 'script'],
			['f()', 'script'],
		]);
		expect(html).toContain('<script type="application/json">{}</script><script type="text/x-template">d()</script>');
	});

	test('have types with the white space of HTML', async () => {
		const { scripts } = await rewrite(
			`<script type=" ">a()</script><script type="&nbsp;text/javascript">b()</script>` +
				`<script type="\ntext/javascript ">c()</script><script type="" language="vbscript">d()</script>`,
		);
		expect(scripts.map(({ source, kind }) => [source, kind])).toEqual([
			['c()', 'script'],
			['d()', 'script'],
		]);
	});

	test('stay as they are when the browser never runs them', async () => {
		const page =
			'<script nomodule>a()</script><script for="b" event="onclick">b()</script><script nomodule src="c.js" integrity="x"></script>';
		const { html, scripts } = await rewrite(page, { type: 'fragment' });
		expect(html).toBe(page);
		expect(scripts).toEqual([]);
	});

	test('of Web Fragments are inert, and keep their real type in another attribute', async () => {
		const { scripts, html } = await rewrite(
			`<script type="inert">a()</script><script type="inert" data-script-type="module">b()</script>` +
				`<script type="inert" data-script-type="application/json">{}</script>`,
			{ policies: ["script-src 'nonce-A'"] },
		);
		expect(scripts.map(({ source, kind }) => [source, kind])).toEqual([
			['a()', 'script'],
			['b()', 'module'],
		]);
		expect(html).toContain('<script type="inert">GUARD;/*I*/a()</script>');
	});

	test('in templates have a mark, because the runtime does not see them run', async () => {
		const { html } = await rewrite(
			'<div><template shadowrootmode=open><script>a()</script><template></template><script>b()</script></template></div>' +
				'<svg><template /></svg><script>c()</script>',
		);
		expect(html).toBe(
			`${RUNTIME}<div><template shadowrootmode=open><script __ft="">/*I*/a()</script><template></template>` +
				'<script __ft="">/*I*/b()</script></template></div><svg><template /></svg><script>/*I*/c()</script>',
		);
	});

	test('know their position', async () => {
		const { scripts } = await rewrite('<title>x</title>\n  <script>a()</script>');
		expect(scripts[0]).toMatchObject({ url: 'https://app.test/dir/page', inline: { line: 2, column: 11 } });
	});

	test('keep the encoding of the document', async () => {
		const page = Buffer.from('<meta charset=windows-1251><script>a("\xcf")</script>', 'latin1');
		const { scripts, bytes } = await rewrite(page, { encoding: undefined });
		expect(scripts[0]?.source).toBe('a("П")');
		expect(bytes.toString('latin1')).toContain('<script>/*I*/a("\xcf")</script>');
	});

	test('keep their bytes when the encoding is unknown', async () => {
		const { bytes } = await rewrite(Buffer.from('<script>a("\xcf")</script>', 'latin1'), { encoding: undefined });
		expect(bytes.toString('latin1')).toContain('<script>/*I*/a("\xcf")</script>');
	});

	test('keep bytes that Node.js and browsers decode differently, or that are invalid', async () => {
		const page = Buffer.from('<script>a("\x8c\x63 \xff")</script>', 'latin1');
		const { bytes, warnings } = await rewrite(page, { encoding: 'euc-kr' });
		expect(bytes.toString('latin1')).toBe(`${RUNTIME}<script>/*I*/a("\x8c\x63 \xff")</script>`);
		expect(warnings).toEqual([]);
	});

	test('keep a byte order mark', async () => {
		const { html } = await rewrite('<script>\ufeffa()</script>', { instrument: ({ source }) => `${source};b()` });
		expect(html).toBe(`${RUNTIME}<script>\ufeffa();b()</script>`);
	});

	test('stay as they are when they cannot be instrumented, or have no end tag', async () => {
		expect((await rewrite('<script>a(</script>', { instrument: () => undefined })).html).toBe(
			`${RUNTIME}<script>a(</script>`,
		);
		expect((await rewrite('<script>a(')).html).toBe(`${RUNTIME}<script>a(`);
	});

	test('in SVG are left alone, with a warning', async () => {
		const page = '<svg><script>a() &amp;&amp; b()</script></svg>';
		const { html, warnings } = await rewrite(page, { type: 'fragment' });
		expect(html).toBe(page);
		expect(warnings).toEqual([expect.stringContaining('inside <svg>')]);
	});

	test.each([
		// Chromium, Firefox and WebKit agree. cspell:ignore mtext
		['HTML', '<div><svg></div><script>a()</script>'],
		['HTML', '<svg><p><script>a()</script>'],
		['HTML', '<select></select><frameset><script>a()</script>'],
		['HTML', '<svg><desc><div></desc><script>a()</script></svg>'],
		['SVG', '<svg><desc><svg></desc><script>a()</script>'],
		['SVG', '<table><svg><tr><td><script>a()</script>'],
		['SVG', '<select><option><svg><script>a()</script></svg></select>'],
		['MathML', '<math><mtext><svg></mtext><script>a()</script>'],
	])('belong to %s in %s', async (language, page) => {
		const { scripts, warnings } = await rewrite(page);
		expect(scripts.map(({ source }) => source)).toEqual(language === 'HTML' ? ['a()'] : []);
		// MathML has no scripts.
		expect(warnings).toEqual(language === 'SVG' ? [expect.stringContaining('inside <svg>')] : []);
	});
});

test('an inline script that is too large runs without instrumentation', async () => {
	const html = `<script>${'x'.repeat(33 * 1024 * 1024)}</script><script>small()</script>`;
	const { bytes, scripts, warnings } = await rewrite(html, { chunkSize: 1024 * 1024 });
	expect(scripts.map(({ source }) => source)).toEqual(['small()']);
	expect(bytes.length).toBeGreaterThan(html.length);
	expect(warnings).toEqual([expect.stringMatching(/^An inline script in .* larger than 32 MB\.$/)]);
});

describe('a Content Security Policy', () => {
	test('with nonces still allows and blocks the same scripts', async () => {
		const { html, scripts } = await rewrite(
			'<script nonce=A>a()</script><script nonce=B>b()</script><script>c()</script>',
			{
				policies: ["script-src 'nonce-A'"],
			},
		);
		expect(html).toBe(`${RUNTIME}<script nonce=A>/*I*/a()</script><script nonce=B>b()</script><script>c()</script>`);
		expect(scripts).toHaveLength(1);
	});

	test('with hashes allows changed scripts by a nonce', async () => {
		const { html } = await rewrite('<script>a()\r\n</script><script>b()</script>', {
			policies: [`script-src '${sha256('a()\n')}'`],
		});
		expect(html).toBe(`${RUNTIME}<script nonce="P">/*I*/a()\r\n</script><script>b()</script>`);
	});

	test('that only reports does not report changed scripts', async () => {
		const { html } = await rewrite('<script>a()</script><script>b()</script>', {
			reportOnlyPolicies: [`script-src '${sha256('a()')}'`],
		});
		expect(html).toBe(`${RUNTIME}<script nonce="P">/*I*/a()</script><script>/*I*/b()</script>`);
	});

	test('in a meta element is relaxed, and applies to what follows', async () => {
		const { html, document } = await rewrite(
			`<head><meta http-equiv=Content-Security-Policy content="script-src '${sha256('a()')}'"><script>a()</script><script>b()</script>`,
		);
		expect(html).toContain(`content="script-src '${sha256('a()')}' 'nonce-P'"`);
		expect(html).toContain('<script nonce="P">/*I*/a()</script><script>b()</script>');
		expect(document.policies).toHaveLength(1);
	});
});

describe('external scripts', () => {
	test('leave hints about their type, charset and integrity', async () => {
		const { html, document, detachedScripts } = await rewrite(
			`<base href="/base/"><script src=a.js charset=koi8-r integrity="sha256-a"></script><script type=module src=/b.js></script>` +
				`<link rel=modulepreload href=/c.js integrity=sha256-c><link rel=preload as=script href=/d.js integrity=sha256-d>` +
				`<link rel=stylesheet href=/e.css integrity=sha256-e><script type=inert src=/f.js></script>`,
		);
		expect(html).toBe(
			`${RUNTIME}<base href="/base/"><script __ft="sha256-a" src=a.js charset=koi8-r ></script><script type=module src=/b.js></script>` +
				`<link __ft="sha256-c" rel=modulepreload href=/c.js ><link __ft="sha256-d" rel=preload as=script href=/d.js >` +
				`<link rel=stylesheet href=/e.css integrity=sha256-e><script type=inert src=/f.js></script>`,
		);
		const hint = (path: string) => document.scripts.get(`https://app.test${path}`);
		expect(hint('/base/a.js')).toEqual({ kind: 'script', charset: 'koi8-r', integrity: 'sha256-a' });
		expect(hint('/b.js')).toMatchObject({ kind: 'module' });
		expect(hint('/c.js')).toEqual({ kind: 'module', integrity: 'sha256-c' });
		expect(hint('/d.js')).toEqual({ integrity: 'sha256-d' });
		expect(hint('/f.js')).toBeUndefined();
		expect(detachedScripts.get('https://app.test/f.js')).toMatchObject({ kind: 'script' });
	});

	test('can have any characters in their URL', async () => {
		const page = Buffer.from('<script src="/\xe9&#x20ac;.js"></script>', 'latin1');
		const { document } = await rewrite(page, { encoding: 'windows-1251' });
		expect(document.scripts.get('https://app.test/%D0%B9%E2%82%AC.js')).toMatchObject({ kind: 'script' });
	});

	const PAGE = '<script src=/a.js integrity="sha256-a="></script><script src=/b.js integrity="sha256-b="></script>';

	test('get a nonce when a policy allowed them by their integrity', async () => {
		const { html } = await rewrite(PAGE, { policies: ["script-src 'sha256-a='"] });
		expect(html).toBe(
			`${RUNTIME}<script __ft="sha256-a=" nonce="P" src=/a.js ></script><script __ft="sha256-b=" src=/b.js ></script>`,
		);
	});

	test('get no nonce when another policy blocks them', async () => {
		const { html } = await rewrite(PAGE, { policies: ["script-src 'sha256-a=' 'sha256-b='", "script-src 'none'"] });
		expect(html).not.toContain('nonce="P" src');
		const both = await rewrite(PAGE, { policies: ["script-src 'sha256-a='", "script-src 'self'"] });
		expect(both.html.match(/nonce="P" src=\S+/g)).toEqual(['nonce="P" src=/a.js']);
	});

	test('keep their integrity when they are excluded', async () => {
		const page = '<script src=/excluded.js integrity="sha256-a"></script>';
		expect((await rewrite(page, { type: 'fragment' })).html).toBe(page);
	});

	test('of an import map lose their integrity', async () => {
		const map = JSON.stringify({ imports: { dep: '/dep.js' }, integrity: { '/dep.js': 'sha384-x' } });
		const { html, document } = await rewrite(`<script type=importmap>${map}</script>`, {
			policies: [`script-src '${sha256(map)}'`],
		});
		expect(html).toBe(`${RUNTIME}<script nonce="P" type=importmap>{"imports":{"dep":"/dep.js"}}</script>`);
		expect(document.scripts.get('https://app.test/dep.js')).toEqual({ kind: 'module', integrity: 'sha384-x' });
	});
});

describe('event handlers', () => {
	test('are instrumented and escaped', async () => {
		const { html, scripts } = await rewrite(`<p onclick='a("é") && b()' onfoo="c()" onkeydown="">`);
		expect(html).toBe(
			`${RUNTIME}<p __ft="" onclick="/*I*/a(&quot;&#xe9;&quot;) &amp;&amp; b()" onfoo="c()" onkeydown="">`,
		);
		expect(scripts).toMatchObject([{ kind: 'handler', source: 'a("é") && b()' }]);
	});

	test('decode character references in any encoding', async () => {
		const page = Buffer.from('<p onclick="a(&quot;\xcf&eacute;&quot;)">', 'latin1');
		const { scripts } = await rewrite(page, { encoding: 'windows-1251' });
		expect(scripts[0]?.source).toBe('a("Пé")');
	});

	test('stay as they are when the browser could read something else', async () => {
		const change = async (value: string, encoding: string | undefined) => {
			const page = Buffer.from(`<p onclick="a('${value}')">`, 'latin1');
			const { bytes, warnings } = await rewrite(page, { type: 'fragment', encoding });
			return { isChanged: bytes.toString('latin1') !== page.toString('latin1'), warnings };
		};
		expect(await change('\xc7\xd1', 'euc-kr')).toEqual({ isChanged: true, warnings: [] });
		expect(await change('\x8c\x63', 'euc-kr')).toEqual({
			isChanged: false,
			warnings: [
				"An onclick attribute in https://app.test/dir/page isn't recorded, because it can't be changed in euc-kr.",
			],
		});
		expect(await change('\xe9', undefined)).toEqual({
			isChanged: false,
			warnings: [
				"An onclick attribute in https://app.test/dir/page isn't recorded, because the document doesn't declare its encoding.",
			],
		});
	});

	test('stay as they are when a policy lists hashes or nonces', async () => {
		const page = '<p onclick="a()">';
		const { html } = await rewrite(page, { policies: ["script-src 'unsafe-hashes' 'sha256-x='"] });
		expect(html).toBe(RUNTIME + page);
	});
});

test('srcdoc documents are rewritten, too', async () => {
	const { html, scripts } = await rewrite(
		`<iframe srcdoc="<p>é</p><script>a(&quot;é&quot;)</script>" name=x></iframe>`,
		{
			policies: ["script-src 'unsafe-inline'"],
		},
	);
	expect(html).toBe(
		`${RUNTIME}<iframe srcdoc="<script nonce=&quot;P&quot;>${describeOriginal('<p>é</p><script>a("é")</script>')}RUNTIME</script><p>&#xe9;</p>` +
			`<script>/*I*/a(&quot;&#xe9;&quot;)</script>" name=x></iframe>`,
	);
	expect(scripts).toMatchObject([{ url: 'about:srcdoc', source: 'a("é")' }]);
});

describe('byte order marks and encodings that are not based on ASCII', () => {
	test('a UTF-8 mark stays first', async () => {
		expect((await rewrite('\ufeff<p>', { chunkSize: 1 })).bytes.toString()).toBe(`\ufeff${RUNTIME}<p>`);
	});

	test.each([1, 5, Infinity])('UTF-16 becomes UTF-8 (chunks of %d)', async (chunkSize) => {
		const page = Buffer.from('\ufeff<p>é😀</p><script>a("é")</script>', 'utf16le');
		const { html, warnings } = await rewrite(page, { encoding: undefined, chunkSize });
		expect(html).toBe(`\ufeff${RUNTIME}<p>é😀</p><script>/*I*/a("é")</script>`);
		expect(warnings).toEqual([expect.stringContaining('utf-16le')]);
	});
});
