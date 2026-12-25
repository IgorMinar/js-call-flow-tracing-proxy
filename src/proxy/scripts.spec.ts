import { describe, expect, test } from 'vitest';
import { createPageScripts } from './page-scripts.ts';
import { ScriptInstrumenter, type ScriptFile } from './scripts.ts';
import type { InstrumentRequest } from './types.ts';

const pageScripts = createPageScripts({
	runtimeCode: 'RUNTIME',
	config: { path: '/__ft', virtualClock: true, values: false },
});
const { guard, worker, serviceWorker } = pageScripts;

/** Accepts modules only as modules, like a parser. */
async function instrumentFile(source: string | Buffer, file: Partial<ScriptFile> = {}) {
	const requests: InstrumentRequest[] = [];
	const warnings: string[] = [];
	const instrumenter = new ScriptInstrumenter({
		service: {
			async instrument(request) {
				requests.push(request);
				const isValid =
					!request.source.includes('SYNTAX ERROR') &&
					(request.kind === 'module' || !/^(import |export )/.test(request.source));
				const result = { code: `/*I*/${request.source}`, baseId: 1, functions: [] };
				return isValid ? result : { ...result, code: request.source, skipped: 'syntax' };
			},
			close: async () => {},
		},
		pageScripts,
		runtimePath: '/__ft/runtime.js',
		warn: (message) => warnings.push(message),
	});
	const output = await instrumenter.instrumentFile({
		url: 'https://app.test/a.js',
		bytes: Buffer.from(source),
		contentType: 'text/javascript',
		treatment: 'script',
		kind: undefined,
		mode: 'cors',
		fallbackEncoding: undefined,
		...file,
	});
	return { output, code: output?.toString(), kinds: requests.map(({ kind }) => kind), requests, warnings };
}

describe('the kind of a script', () => {
	test.each<[string, string, Partial<ScriptFile>, string[]]>([
		['comes from the element', 'a()', { kind: 'module' }, ['module']],
		['is classic without CORS', 'a()', { kind: 'module', mode: 'no-cors' }, ['script']],
		['is classic if the page uses it as both', 'a()', { kind: 'both' }, ['script']],
		['is guessed from the text', 'import a from "a"', {}, ['module']],
		['is guessed for a preloaded module', 'export default 1', { mode: 'no-cors' }, ['module']],
		['is guessed for a minified module', 'const a=1;export{a as default}', {}, ['module']],
		['is classic if it could be both', 'a()', {}, ['script']],
		['is not guessed from a comment', '/* import a from "a" */ a("export default")', {}, ['script']],
		['is not guessed from dynamic imports', 'import("a").then(importScripts)', {}, ['script']],
	])('%s', async (_name, source, file, expected) => {
		const { kinds, code } = await instrumentFile(source, file);
		expect(kinds).toEqual(expected);
		expect(code).toBe(`${guard}/*I*/${source}`);
	});
});

test('strict scripts stay strict', async () => {
	expect((await instrumentFile('"use strict"; a()')).code).toBe(`"use strict";${guard}/*I*/"use strict"; a()`);
});

test('scripts that cannot be instrumented stay as they are, with a warning', async () => {
	const { output, warnings } = await instrumentFile('SYNTAX ERROR');
	expect(output).toBeUndefined();
	expect(warnings).toEqual(['https://app.test/a.js runs without instrumentation: syntax']);
});

test.each(['{"a": [1]}', ' [1, 2]', '"text"', '', ' \n'])('%j is not a script', async (source) => {
	const { output, requests, warnings } = await instrumentFile(source);
	expect([output, requests, warnings]).toEqual([undefined, [], []]);
});

describe('workers', () => {
	test('start with the runtime', async () => {
		expect((await instrumentFile('a()', { treatment: 'worker' })).code).toBe(`${worker}/*I*/a()`);
	});

	test('import the runtime first when they are modules', async () => {
		const { code } = await instrumentFile('import "./b.js"', { treatment: 'worker' });
		expect(code).toBe('import"/__ft/runtime.js";/*I*/import "./b.js"');
	});

	test('hide the reserved path only when they can handle requests', async () => {
		const compile = async (source: string) => (await instrumentFile(source, { treatment: 'service-worker' })).code;
		expect(await compile('a()')).toBe(`${worker}/*I*/a()`);
		expect(await compile('onfetch = a')).toBe(`${serviceWorker}/*I*/onfetch = a`);
		expect(await compile('importScripts("b.js")')).toBe(`${serviceWorker}/*I*/importScripts("b.js")`);
		expect(await compile('import "./b.js"')).toBe('import"/__ft/runtime.js?service-worker";/*I*/import "./b.js"');
	});
});

describe('the encoding of a script', () => {
	const bytes = Buffer.from('a("\xcf")', 'latin1');

	test.each<[string, Partial<ScriptFile>, string]>([
		[
			'the Content-Type header',
			{ contentType: 'text/javascript; charset=windows-1251', fallbackEncoding: 'koi8-r' },
			'a("П")',
		],
		['the element or document', { fallbackEncoding: 'windows-1251' }, 'a("П")'],
		['a guess that keeps the bytes', {}, 'a("Ï")'],
	])('comes from %s', async (_name, file, source) => {
		const { requests, output } = await instrumentFile(bytes, file);
		expect(requests[0]?.source).toBe(source);
		expect(output?.toString('latin1')).toBe(`${guard}/*I*/a("\xcf")`);
	});

	test('keeps bytes that Node.js and browsers decode differently, or that are invalid', async () => {
		const contentType = 'text/javascript; charset=euc-kr';
		const { output } = await instrumentFile(Buffer.from('a("\x8c\x63 \xff")', 'latin1'), { contentType });
		expect(output?.toString('latin1')).toBe(`${guard}/*I*/a("\x8c\x63 \xff")`);
	});

	test('is always UTF-8 for modules and workers', async () => {
		for (const file of [{ kind: 'module' }, { treatment: 'worker' }] as const) {
			const { requests } = await instrumentFile('a("é")', { ...file, contentType: 'text/javascript; charset=latin1' });
			expect(requests[0]?.source).toBe('a("é")');
		}
	});

	test('comes from a byte order mark before anything else', async () => {
		const utf8 = await instrumentFile('\ufeffa("é")', { fallbackEncoding: 'windows-1251' });
		expect(utf8.code).toBe(`\ufeff${guard}/*I*/a("é")`);
		const utf16 = await instrumentFile(Buffer.from('\ufeffa("é")', 'utf16le'));
		expect(utf16.code).toBe(`\ufeff${guard}/*I*/a("é")`);
	});
});
