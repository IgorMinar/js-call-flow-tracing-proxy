import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { describeScript } from '../trace/testing/function-table.ts';
import { isBundlerHelper } from './bundler-helpers.ts';

/** The source of the functions that are helpers, and of the ones that aren't. */
function split(source: string): { helpers: string[]; others: string[] } {
	const script = describeScript(source, 'https://example.test/app.js');
	const textOf = ({ start, end }: { start: number; end: number }): string => source.slice(start, end);
	const { helpers = [], others = [] } = Object.groupBy(
		script.functions.filter(({ kind }) => kind !== 'toplevel'),
		(fn) => (isBundlerHelper(script, fn, source) ? 'helpers' : 'others'),
	);
	return { helpers: helpers.map(textOf), others: others.map(textOf) };
}

describe('isBundlerHelper', () => {
	it('recognizes what Rolldown adds around CommonJS modules', async () => {
		const modules: Record<string, string> = {
			app: `import { add } from 'math'; import * as text from 'text'; console.log(add(1, 2), text);`,
			math: `exports.add = function add(a, b) { return a + b + "own"; };`,
			text: `module.exports = { upper: (value) => value.toUpperCase() + "own" };`,
		};
		const bundle = await rolldown({
			input: 'app',
			plugins: [
				{
					name: 'modules',
					resolveId: (id) => (id in modules ? `\0${id}` : null),
					load: (id) => modules[id.slice(1)] ?? null,
				},
			],
		});
		const { output } = await bundle.generate();
		await bundle.close();
		const { helpers, others } = split(output[0].code);
		// The functions around the two modules contain them.
		const wrappers = helpers.filter((text) => text.includes('own'));
		expect(wrappers).toHaveLength(2);
		expect(helpers.length).toBeGreaterThan(wrappers.length);
		expect(others.filter((text) => text.includes('own'))).toHaveLength(2);
	});

	it('recognizes what esbuild adds to classes, also when it is minified', () => {
		// cspell:disable
		const minified = `
			var a=Object.defineProperty,b=e=>{throw TypeError(e)},c=(e,t,r)=>t in e?a(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,
			d=(e,t,r)=>c(e,typeof t!="symbol"?t+"":t,r),f=(e,t,r)=>t.has(e)||b("Cannot "+r),
			g=(e,t,r)=>(f(e,t,"read from private field"),r?r.call(e):t.get(e)),
			h=(e,t,r)=>t.has(e)?b("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r);`;
		// cspell:enable
		expect(split(minified).others).toEqual([]);
		expect(split('var __publicField = (obj, key, value) => { obj[key] = value; };').others).toEqual([]);
	});

	it('leaves the application alone', () => {
		const own = `
			const assertUser = (user) => { if (!user) throw new TypeError('No user'); };
			const exportAll = (exports) => exports.map((name) => name);
			class Store { #items = new Set(); has(item) { return this.#items.has(item) || this.add(item); } add(item) {} }
			function require(name) { return name; }`;
		expect(split(own).helpers).toEqual([]);
	});
});
