import { rolldown, type Plugin } from 'rolldown';
import { viteModulePreloadPolyfillPlugin } from 'rolldown/experimental';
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

/** Bundles the module `app`. */
async function bundle(modules: Record<string, string>, { plugin, ...options }: BundleOptions = {}): Promise<string> {
	const files: Plugin = {
		name: 'files',
		resolveId: (id) => (id in modules ? `\0${id}` : null),
		load: (id) => modules[id.slice(1)] ?? null,
	};
	const build = await rolldown({ input: 'app', plugins: [plugin, files] });
	const { output } = await build.generate(options);
	await build.close();
	return output[0].code;
}

interface BundleOptions {
	plugin?: Plugin;
	minify?: boolean;
	format?: 'iife';
}

describe('isBundlerHelper', () => {
	it('recognizes what Rolldown adds around CommonJS modules', async () => {
		const code = await bundle({
			app: `import { add } from 'math'; import * as text from 'text'; console.log(add(1, 2), text);`,
			math: `exports.add = function add(a, b) { return a + b + "own"; };`,
			text: `module.exports = { upper: (value) => value.toUpperCase() + "own" };`,
		});
		const { helpers, others } = split(code);
		// The functions around the two modules contain them.
		const wrappers = helpers.filter((text) => text.includes('own'));
		expect(wrappers).toHaveLength(2);
		expect(helpers.length).toBeGreaterThan(wrappers.length);
		expect(others.filter((text) => text.includes('own'))).toHaveLength(2);
	});

	it.each([false, true])('recognizes what Rolldown adds around lazy modules (minified: %s)', async (minify) => {
		const app = `const load = () => import('lazy').then(({ show }) => show('own')); load();`;
		const lazy = `export const show = (text) => alert('own' + text);`;
		const { helpers, others } = split(await bundle({ app, lazy }, { minify, format: 'iife' }));
		// It runs the module when it's needed, and creates its namespace object.
		expect(helpers).toHaveLength(3);
		expect(helpers.filter((text) => /own|show/.test(text))).toEqual([]);
		// The function of the IIFE has all of them.
		expect(others.slice(1).filter((text) => /enumerable|= ?0\)\)/.test(text))).toEqual([]);
		// cspell:disable-next-line
		expect(split('var y=(e,t)=>()=>(e&&(t=e(e=0)),t),z=($,t)=>()=>($&&(t=$($=0)),t);').others).toEqual([]);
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

	it.each(['t||={}', 't||(t={})'])('recognizes how esbuild copies objects, also when it is minified (%s)', (start) => {
		// cspell:disable
		const minified = `
			var a=Object.defineProperty,b=Object.getOwnPropertySymbols,c=Object.prototype.hasOwnProperty,d=Object.prototype.propertyIsEnumerable,
			f=(e,t,n)=>t in e?a(e,t,{enumerable:!0,configurable:!0,writable:!0,value:n}):e[t]=n,
			$=(e,t)=>{for(var n in ${start})c.call(t,n)&&f(e,n,t[n]);if(b)for(var n of b(t))d.call(t,n)&&f(e,n,t[n]);return e},
			g=(e,t)=>{var n={};for(var r in e)c.call(e,r)&&t.indexOf(r)<0&&(n[r]=e[r]);if(e!=null&&b)for(var r of b(e))t.indexOf(r)<0&&d.call(e,r)&&(n[r]=e[r]);return n};`;
		// cspell:enable
		expect(split(minified)).toEqual({
			helpers: [expect.any(String), expect.any(String), expect.any(String)],
			others: [],
		});
	});

	it.each([false, true])('recognizes the polyfill that Vite adds for modulepreload (minified: %s)', async (minify) => {
		const plugin = viteModulePreloadPolyfillPlugin({}) as Plugin;
		const app = `import 'vite/modulepreload-polyfill'; addEventListener('load', () => console.log('own'));`;
		const { helpers, others } = split(await bundle({ app }, { plugin, minify }));
		expect(helpers[0]).toMatch(/^function/);
		// The callback of the MutationObserver, the function that loads a module, and the callback in it.
		expect(helpers.length).toBeGreaterThanOrEqual(4);
		expect(others).toEqual([expect.stringContaining('own')]);
	});

	it('leaves the application alone', () => {
		const own = `
			const assertUser = (user) => { if (!user) throw new TypeError('No user'); };
			const exportAll = (exports) => exports.map((name) => name);
			const run = (task) => { let result; if (task) result = task(0); return task && (result = task()); };
			const share = (key) => Object.defineProperty(window, key, { get: stores[key], enumerable: true });
			const copy = (from, to) => { for (const key in from) if (hasOwn.call(from, key)) to[key] = from[key]; return to; };
			const others = (list, names) => list.filter((name) => hasOwn.call(list, name) && names.indexOf(name) < 0);
			class Store { #items = new Set(); has(item) { return this.#items.has(item) || this.add(item); } add(item) {} }
			function require(name) { return name; }
			function preload(url) {
				const { relList } = document.createElement('link');
				if (relList && relList.supports && relList.supports('modulepreload')) return add(url);
			}`;
		expect(split(own).helpers).toEqual([]);
	});
});
