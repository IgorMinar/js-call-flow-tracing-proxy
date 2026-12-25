import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { describeScript } from '../trace/testing/function-table.ts';
import { isBundlerHelper } from './bundler-helpers.ts';
import { webFragments } from './presets.ts';

/** Has the same landmarks, in the same order, as `dist/elements.js` of the `web-fragments` package. */
const RUNTIME = `
	function isBoundFragment(element) { return !element.getAttribute("src"); }
	var __commonJS = (cb, mod) => function __require() {
		return mod || (0, cb[Object.keys(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
	};
	var dist_default = __commonJS({ "src/index.ts"(exports, module) {
		const createHTMLDocument = () => document.implementation.createHTMLDocument("");
		module.exports = function writableDOM(target) {
			const doc = createHTMLDocument();
			doc.write("<!DOCTYPE html><body><template>");
			return { write(chunk) { doc.write(chunk); walk(); } };
			function walk() { target.append(doc.body.firstChild.content); }
		};
	} })();
	function assert(value, message) { console.assert(value, message); }
	function reframedDomInsertion(node, insert) {
		node.querySelectorAll("wf-html, wf-head, wf-body").forEach((element) => executeElement(element));
		return insert();
	}
	function executeElement(element) { assert(element, "Expected an element"); element.after(element); }
	var initialized = Symbol("reframed:initialized");
	function monkeyPatchHistoryAPI() {
		const pushState = window.history.pushState;
		window.history.pushState = function reframedPushState(...args) {
			Reflect.apply(pushState, this, args);
			window.dispatchEvent(new PopStateEvent("reframed:navigate"));
		};
	}
	var references = Symbol("reframed:references");
	function reframed(src, options) {
		console.log("Web Fragments: reframed", src);
		options[references] = dist_default(options.target);
		return options;
	}
	var loaded = Symbol("web-fragments:loaded");
	var WebFragmentHost = class extends HTMLElement {
		get [loaded]() { return this.ready; }
		async connectedCallback() {
			if (!this.getAttribute("fragment-id")) throw new Error("The <web-fragment-host> is missing fragment-id attribute!");
			const options = { target: this, insert: reframedDomInsertion, bound: isBoundFragment(this) };
			this.ready = reframed(this.getAttribute("src"), options);
		}
		disconnectedCallback() { this.ready = undefined; }
	};
	var WebFragment = class extends HTMLElement {
		async connectedCallback() {
			const id = this.getAttribute("fragment-id");
			if (!id) throw new Error("The <web-fragment> is missing fragment-id attribute!");
			this.append(document.createElement("web-fragment-host"));
			this.#dispatchLoadEvents(this.firstElementChild);
		}
		async #dispatchLoadEvents(host) {
			await customElements.whenDefined("web-fragment-host");
			host[loaded].then(() => this.dispatchEvent(new Event("load")));
		}
	};
	export function initializeWebFragments() {
		if (!window[initialized]) monkeyPatchHistoryAPI();
		window[initialized] = true;
		window.customElements.define("web-fragment", WebFragment);
		window.customElements.define("web-fragment-host", WebFragmentHost);
	}
`;

/** Has the landmarks of the module that the newest version loads for iframes in a fragment. */
const NESTED_IFRAMES = `
	let unpatched;
	const PREFIX = "wf-iframe-";
	let counter = 0;
	const placeholders = new WeakMap();
	const roots = new WeakSet();
	function isNamedIframe(node) { return node.nodeName === "IFRAME" && !!node.getAttribute("name"); }
	function isPlaceholder(node) { return node.nodeName === "SLOT" && placeholders.has(node); }
	function prepareNestedIframes(node, root) {
		roots.add(root);
		if (isNamedIframe(node)) return { replacement: createPlaceholder(node) };
		node.querySelectorAll("iframe[name], slot").forEach((element) => isPlaceholder(element) || createPlaceholder(element));
		return null;
	}
	function createPlaceholder(iframe) {
		const placeholder = document.createElement("slot");
		placeholder.name = \`\${PREFIX}\${++counter}\`;
		placeholders.set(iframe, { iframe, placeholder });
		return placeholder;
	}
	function syncProjectedIframes(root) {
		root.querySelectorAll(\`slot[name^="\${PREFIX}"]\`).forEach((slot) => attach(slot, root));
	}
	function attach(slot, root) { unpatched.appendChild.call(root, slot); }
	export function createNestedIframes(root, context) {
		unpatched = context.unpatchedNodeProto;
		patchReferenceNodeMethods();
		return {
			prepare: (node) => prepareNestedIframes(node, root),
			projectExisting: () => syncProjectedIframes(root),
			destroy: () => roots.delete(root),
		};
	}
	function placeholderInParent(node, parent) {
		if (node?.nodeName !== "IFRAME") return undefined;
		const placeholder = placeholders.get(node)?.placeholder;
		return placeholder && placeholder.parentNode === parent ? placeholder : undefined;
	}
	function syncRootOf(node) {
		const root = unpatched.getRootNode.call(node);
		if (roots.has(root)) syncProjectedIframes(root);
	}
	let isPatched = false;
	function patchReferenceNodeMethods() {
		if (isPatched) return;
		isPatched = true;
		const { insertBefore, removeChild, replaceChild } = Node.prototype;
		Node.prototype.insertBefore = function (node, child) {
			return insertBefore.call(this, node, placeholderInParent(child, this) ?? child);
		};
		Node.prototype.removeChild = function (child) {
			removeChild.call(this, placeholderInParent(child, this) ?? child);
			syncRootOf(this);
			return child;
		};
		Node.prototype.replaceChild = function (node, child) {
			replaceChild.call(this, node, placeholderInParent(child, this) ?? child);
			syncRootOf(this);
			return child;
		};
	}
`;

/** The newest version, whose last function is longer, and which loads a module if a fragment needs it. */
const NEWEST_RUNTIME = `${RUNTIME.slice(0, RUNTIME.lastIndexOf('export function initializeWebFragments')).replace(
	'	var loaded = Symbol(',
	`
	async function enableNestedIframes(root) {
		const { createNestedIframes } = await import("nested-iframes");
		root[references].nestedIframes = createNestedIframes(root, { unpatchedNodeProto: Node.prototype });
		root[references].nestedIframes.projectExisting();
	}
	reframed.enableNestedIframes = enableNestedIframes;
	$&`,
)}
	var elements = [["web-fragment", WebFragment], ["web-fragment-host", WebFragmentHost]];
	export function initializeWebFragments() {
		const definedElsewhere = elements.filter(([name, constructor]) => {
			const registered = window.customElements.get(name);
			return registered && registered !== constructor;
		});
		if (definedElsewhere.length) {
			const names = definedElsewhere.map(([name]) => \`<\${name}>\`).join(" and ");
			console.warn(\`WebFragments: this copy of web-fragments didn't register its elements, because the page already defines \${names}.\`);
			return;
		}
		for (const [name, constructor] of elements) window.customElements.define(name, constructor);
	}`;

const APP_BEFORE = `
	export function appStart(items) { return items.map((item) => ({ item, id: "before" })); }
	export class AppStore { load() { return fetch("/api").then((response) => response.json()); } }
`;

const APP = `
	import { appStart, AppStore } from 'before';
	import { initializeWebFragments } from 'web-fragments';
	import { AppAfter } from 'after';
	function mount(id) {
		const element = document.createElement("web-fragment");
		element.setAttribute("fragment-id", id);
		document.body.append(element);
	}
	initializeWebFragments();
	globalThis.app = [appStart(["app"]), new AppStore(), new AppAfter(), mount];
	mount("cart");
`;

const APP_AFTER = `
	export class AppAfter { load() { return [1, 2].map((number) => number + 1).concat("after"); } }
`;

/** Returns the code of each file. A bundle in the format `iife` has all of it in one file. */
async function build(runtime: string, minify: boolean, format: 'esm' | 'iife'): Promise<string[]> {
	const modules: Record<string, string> = {
		app: APP,
		before: APP_BEFORE,
		after: APP_AFTER,
		'web-fragments': runtime,
		'nested-iframes': NESTED_IFRAMES,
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
	const { output } = await bundle.generate({ format, minify });
	await bundle.close();
	return output.flatMap((file) => (file.type === 'chunk' ? [file.code] : []));
}

/** The source of the functions that a comparison with the preset hides, and of the ones that it doesn't. */
function applyPreset(
	source: string,
	readSource = (): string | undefined => source,
): { hidden: string[]; visible: string[] } {
	const script = describeScript(source, 'https://example.test/assets/index-4f3a9c21.js');
	const rule = webFragments();
	const { hidden = [], visible = [] } = Object.groupBy(script.functions, (fn) =>
		rule(script, fn, { readSource, authoredPath: () => undefined }) || isBundlerHelper(script, fn, source)
			? 'hidden'
			: 'visible',
	);
	const sourceOf = ({ start, end }: (typeof hidden)[0]): string => source.slice(start, end);
	return { hidden: hidden.map(sourceOf), visible: visible.map(sourceOf) };
}

describe('webFragments', () => {
	const versions = [
		['an older one', RUNTIME],
		['the newest', NEWEST_RUNTIME],
	] as const;
	const bundles = [
		[false, 'esm'],
		[true, 'esm'],
		[false, 'iife'],
		[true, 'iife'],
	] as const;
	it.each(versions.flatMap(([version, runtime]) => bundles.map((bundle) => [version, ...bundle, runtime] as const)))(
		'finds the runtime in the bundle of an application (version: %s, minified: %s, format: %s)',
		async (_, minify, format, runtime) => {
			const [main = '', ...others] = await build(runtime, minify, format);
			for (const file of others) expect(applyPreset(file).visible).toEqual([]);
			const { hidden, visible } = applyPreset(main);
			const isApp = (text: string): boolean =>
				/before|after\b(?!\()|\/api|\.json\(\)|\+ ?1|"cart"|body\.append/.test(text);
			// The functions around everything, which are the top level and the function of an IIFE, have both.
			const functions = visible.slice(format === 'iife' ? 2 : 1);
			expect(functions.length).toBeGreaterThanOrEqual(5);
			expect(functions.filter((text) => !isApp(text))).toEqual([]);
			// Minifiers inline some of the functions.
			expect(hidden.length).toBeGreaterThanOrEqual(15);
			expect(hidden.filter(isApp)).toEqual([]);
		},
	);

	it('hides the module for nested iframes, but not the code of the application next to it', () => {
		expect(applyPreset(NESTED_IFRAMES).visible).toEqual([]);
		const own = 'function own(items) { return items.length; }';
		const [other, last] = [own.replace('own', 'other'), own.replace('own', 'last')];
		const { visible } = applyPreset([own, NESTED_IFRAMES, other, RUNTIME, last].join('\n'));
		expect(visible.slice(1)).toEqual([own, other, last]);
	});

	it.each([
		'()=>{window.customElements.define("web-fragment",A),window.customElements.define("web-fragment-host",B),start()}',
		'function(t){const n=new Map;n.get(t),globalThis.n=[t.isOpen,t.placeholder??t.getRootNode().host]}',
	])('does not hide a function of the application next to the runtime: %s', (own) => {
		expect(applyPreset(`${RUNTIME}\nconst own = ${own};`).visible.slice(1)).toEqual([own]);
	});

	it('hides all of a script that has nothing else', () => {
		expect(applyPreset(RUNTIME).visible).toEqual([]);
	});

	it('hides all of the published package, with the helpers of its bundler', () => {
		const helpers = `
			var __typeError = (msg) => {
				throw TypeError(msg);
			};
			var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);`;
		expect(applyPreset(`${helpers}${RUNTIME}`).hidden).toContain(`${helpers}${RUNTIME}`);
		expect(applyPreset(`${helpers}${RUNTIME}function start() { initializeWebFragments(); }`).hidden).not.toContain(
			`${helpers}${RUNTIME}`,
		);
	});

	it('hides the newest version, whose last function is longer', () => {
		expect(applyPreset(NEWEST_RUNTIME).visible).toEqual([]);
		const { hidden, visible } = applyPreset(`${NEWEST_RUNTIME} function start() { initializeWebFragments(); }`);
		expect(hidden.some((text) => text.startsWith('function initializeWebFragments'))).toBe(true);
		expect(visible).toHaveLength(2);

		const initializer = NEWEST_RUNTIME.lastIndexOf('export function initializeWebFragments');
		const inlined = NEWEST_RUNTIME.slice(initializer).replace(
			/^[^{]*\{/,
			`function start() { ${'prepare(); '.repeat(100)}`,
		);
		expect(applyPreset(NEWEST_RUNTIME.slice(0, initializer) + inlined).visible).toContain(inlined);
	});

	it.each([
		'function isBoundFragment(element) {\n\treturn !element.getAttribute("src");\n}',
		'function e(e){return!e.getAttribute(`src`)}',
		"(e) => !e.getAttribute('src')",
		'e=>!e.getAttribute("src")',
	])('hides isBoundFragment(), but no similar function of the application: %s', (fn) => {
		const runtime = RUNTIME.replace(/^\tfunction isBoundFragment.*$/m, '');
		const around = (first: string): string => `var first = ${first};${runtime}`;
		expect(applyPreset(around(fn)).visible).toEqual([]);
		const isPending = fn.replace(/(\w+)(\.getAttribute\(.*?\))/, '$1$2 && $1.dataset.src !== undefined');
		expect(applyPreset(around(isPending)).visible).toContain(isPending);
	});

	it('hides the files of the package, whatever is in them', () => {
		const script = describeScript('export function isBound() {}', 'https://example.test/app.js');
		const isHidden = (url: string, path?: string): boolean =>
			script.functions.every((fn) =>
				webFragments()({ ...script, url }, fn, { readSource: () => undefined, authoredPath: () => path }),
			);
		expect(isHidden('http://localhost/node_modules/web-fragments/dist/is-bound-a1b2.js?v=1')).toBe(true);
		expect(isHidden('http://localhost/node_modules/.vite/deps/web-fragments.js?v=4f3a9c21')).toBe(true);
		expect(isHidden('http://localhost/assets/a.js', '../node_modules/web-fragments/dist/elements.js')).toBe(true);
		expect(isHidden('http://localhost/assets/a.js', '../../packages/web-fragments/src/elements/index.ts')).toBe(true);
		// An application can also have this name.
		expect(isHidden('http://localhost/web-fragments/app.js', '/home/me/web-fragments/src/app.ts')).toBe(false);
		expect(isHidden('http://localhost/app.js?from=/node_modules/web-fragments/dist/')).toBe(false);
	});

	it('hides a script that only starts the runtime', () => {
		const start = "import { initializeWebFragments } from './elements.js';\ninitializeWebFragments();";
		expect(applyPreset(`// The shell.\n${start}`).visible).toEqual([]);
		expect(applyPreset('import{initializeWebFragments as e}from"./elements.js";e();').visible).toEqual([]);
		expect(applyPreset(`${start} startApplication();`).hidden).toEqual([]);
	});

	it('recognizes the names of functions when the source is not available', () => {
		const { hidden, visible } = applyPreset(RUNTIME, () => undefined);
		expect(hidden.some((source) => source.startsWith('function reframed('))).toBe(true);
		expect(hidden.length).toBeGreaterThan(visible.length);
	});

	it('does not hide an application that only uses the elements', () => {
		const { hidden } = applyPreset(`
			class Shell { render() { return '<web-fragment fragment-id="cart"></web-fragment>'; } }
			function patch() { document.querySelector("web-fragment-host").shadowRoot.querySelector("wf-html, wf-head, wf-body"); }
			customElements.whenDefined("web-fragment-host").then(() => new Shell());
			function countFrames() { return document.querySelectorAll("iframe[name], slot").length; }
			function survivePageTranslation() {
				const { insertBefore, removeChild, replaceChild } = Node.prototype;
				Node.prototype.insertBefore = function (node, child) {
					return insertBefore.call(this, node, child?.parentNode === this ? child : null);
				};
			}
		`);
		expect(hidden).toEqual([]);
	});
});
