// cspell:ignore eacute

/** Checks that an application can't tell that it's being recorded. */

import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { rolldown } from 'rolldown';
import { afterEach, describe, expect, it } from 'vitest';
import { startBrowser, type BrowserName } from '../../src/record/browsers.ts';
import { record, type RecordOptions } from '../../src/record/record.ts';
import { buildExecutionTrees, type ExecutionNode } from '../../src/trace/execution.ts';
import { readRecording } from '../../src/trace/recording.ts';
import type { Recording } from '../../src/trace/types.ts';
import { serveFiles, type AppServer } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';

const BROWSERS: BrowserName[] = ['chromium', 'firefox', 'webkit'];

const sha256 = (text: string): string => `sha256-${createHash('sha256').update(text).digest('base64')}`;

/** The page puts its results here, as JSON. */
async function readResult(page: Page): Promise<unknown> {
	const root = page.locator(':root[data-result]');
	await root.waitFor({ state: 'attached' });
	return JSON.parse((await root.getAttribute('data-result')) ?? '');
}

async function minify(source: string): Promise<string> {
	const plugin = { name: 'source', resolveId: (id: string) => id, load: () => source };
	const bundle = await rolldown({ input: 'app.js', plugins: [plugin] });
	const { output } = await bundle.generate({ format: 'iife', minify: true });
	await bundle.close();
	return output[0].code;
}

/** Wraps code that ends with `return result`. */
const page = (code: string, body = ''): string =>
	`<!doctype html><title>x</title><body>${body}<script>(async () => {${code}})()
		.then((result) => { document.documentElement.dataset.result = JSON.stringify(result); })</script>`;

describe.each(BROWSERS)('An application in %s', (browser) => {
	const inFolder = useTemporaryFolder();
	const apps: AppServer[] = [];
	afterEach(async () => {
		for (const app of apps.splice(0)) await app.close();
	});

	/** Runs an application without the tool, and with it. */
	async function runBoth(
		files: Record<string, string>,
		options: Partial<RecordOptions> = {},
		start = '',
	): Promise<{ original: unknown; recorded: unknown; recording: Recording }> {
		const app = await serveFiles(files);
		apps.push(app);
		const url = app.url + start;
		const { context, close } = await startBrowser({ name: browser });
		let original: unknown;
		try {
			const page = await context.newPage();
			await page.goto(url);
			original = await readResult(page);
		} finally {
			await close();
		}
		let recorded: unknown;
		const scenario = async (page: Page): Promise<void> => {
			recorded = await readResult(page);
		};
		const out = inFolder(`recording-${apps.length}`);
		const [folder] = await record({ url, browser, scenario, out, ...options });
		return { original, recorded, recording: readRecording(folder!) };
	}

	it('sees its own markup and scripts', async () => {
		const { original, recorded, recording } = await runBoth({
			'/': page(
				`await new Promise((resolve) => addEventListener('load', resolve));
				const { scripts } = document;
				const other = await (await fetch('/other.html')).text();
				const text = await (await fetch('/late.js', { integrity: '${sha256('late()')}' })).text();
				return [other, text, scripts[0].outerHTML, scripts[1].outerHTML, scripts[2].textContent.length,
					scripts.length, document.querySelector('iframe').attributes.length,
					document.querySelector('p').outerHTML, scripts[1].integrity, document.body.childNodes.length];`,
				`<iframe srcdoc="<p id=1>&amp;amp; &eacute;</p><script>let own;</script>" onload="called(2)"></iframe>
				<p onclick="called(1)">text</p><script type="module">let own = () => {};</script>
				<script src="/early.js" integrity="${sha256('function called() {}')}"></script>`,
			),
			'/early.js': 'function called() {}',
			'/late.js': 'late()',
			'/other.html': '<p onclick="a()"></p><script>b()</script>',
		});
		expect(recorded).toEqual(original);
		expect(recording.info.warnings.filter((warning) => !warning.includes('proxy'))).toEqual([]);
	});

	it('sees its own markup in templates and shadow roots', async () => {
		const { original, recorded, recording } = await runBoth({
			'/': `<!doctype html><title>x</title><script>const calls = []; function called(by) { calls.push(by); }</script>
				<div><template shadowrootmode="open"><button onclick="called('shadow')"></button><script>called('classic')</script>
					<script type="module">called('module')</script></template></div>
				<template><button onclick="called('template')"></button><script>called('cloned')</script>
					<template><p onclick="called()"></p></template></template>
				<script type="module">
					const [host, template] = document.querySelectorAll('div, template');
					const box = document.createElement('div');
					document.body.append(box);
					box.append(template.content.cloneNode(true));
					const buttons = [host.shadowRoot, box].map((root) => root.querySelector('button'));
					for (const button of buttons) button.click();
					const result = [host.shadowRoot, template, box].map((root) => root.innerHTML);
					document.documentElement.dataset.result = JSON.stringify([...result, ...buttons.map(({ onclick }) => String(onclick)), calls]);
				</script>`,
		});
		expect(recorded).toEqual(original);
		expect(original).toContainEqual(['classic', 'module', 'cloned', 'shadow', 'template']);
		expect(callNames(recording).filter((name) => name === 'called')).toHaveLength(5);
	});

	it('sees its own documents in iframes', async () => {
		const inFrame = (name: string): string =>
			`<p title='"x"'>&amp;&eacute;</p><script>(function ${name}() { parent.add('${name}'); })()</script>`;
		const frameWith = (name: string): string =>
			`<iframe srcdoc="${inFrame(name).replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
		const inScript = (html: string): string => JSON.stringify(html).replaceAll('</', '<\\/');
		const { original, recorded, recording } = await runBoth({
			'/': page(
				`const [first, template, box] = document.querySelectorAll('iframe, template, div');
				const elements = [first, first.cloneNode(), template.content.cloneNode(true).firstChild];
				elements.push(document.createElement('iframe'), document.createElement('iframe'));
				elements[3].srcdoc = ${inScript(inFrame('byProperty'))};
				const attribute = document.createAttribute('srcdoc');
				attribute.value = elements[3].srcdoc.replaceAll('byProperty', 'byNode');
				elements[4].setAttributeNode(attribute);
				box.innerHTML = ${inScript(frameWith('inHtml'))};
				elements.push(box.firstChild);
				const observer = new MutationObserver(() => {});
				observer.observe(elements[1], { attributeOldValue: true });
				elements[1].srcdoc = 'changed';
				const result = [observer.takeRecords()[0].oldValue];
				document.body.append(...elements.slice(2, 5));
				await new Promise((resolve) => (globalThis.add = (name) => names.push(name) === 5 && resolve()));
				for (const element of elements) {
					const node = element.getAttributeNode('srcdoc');
					result.push([element.srcdoc, element.getAttribute('srcdoc'), element.getAttributeNS(null, 'srcdoc')]);
					result.push([node.value, element.outerHTML, element.attributes.length, element.cloneNode().srcdoc]);
					result.push(new XMLSerializer().serializeToString(element));
				}
				return [result, document.body.innerHTML, document.body.getHTML?.(), names.sort()];`,
				`<script>const names = []; var add = (name) => names.push(name);</script>${frameWith('inPage')}
					<template>${frameWith('inTemplate')}</template><div></div>`,
			),
		});
		expect(recorded).toEqual(original);
		const names = ['byNode', 'byProperty', 'inHtml', 'inPage', 'inTemplate'];
		expect(original).toHaveProperty([3], names);
		expect(
			callNames(recording)
				.filter((name) => names.includes(name))
				.sort(),
		).toEqual(names);
	});

	it('can load the same file as a classic script and as a module', async () => {
		const files = ['/a.js', '/b.js'];
		const { original, recorded, recording } = await runBoth({
			'/': `<!doctype html><title>x</title><script>const calls = []; const call = (by) => calls.push(by);</script>
				${files.map((file) => `<script src="${file}"></script><script type="module" src="${file}"></script>`).join('')}
				<script type="module">document.documentElement.dataset.result = JSON.stringify(calls);</script>`,
			'/a.js': `(function first() { call(this ? 'classic' : 'module'); })();`,
			'/b.js': `(function second() { call(typeof first); })();`,
		});
		expect(recorded).toEqual(original);
		const calls = callNames(recording);
		expect(['first', 'second'].map((name) => calls.filter((call) => call === name).length)).toEqual([2, 2]);
	});

	it('computes the same if it is minified and its return values are recorded', async () => {
		const code = await minify(`
			const log = [];
			function create(name) { const node = { name }; node.children = []; log.push(name); return node; }
			function connect(parent, child) { parent.children.push(child); child.parent = parent; return child; }
			const pick = (list) => { log.push('pick'); list.sort(); return list[0]; };
			function* visit(node) { log.push('visit'); yield node.name; for (const child of node.children) yield* visit(child); return log.length; }
			async function load(name) { log.push('load'); await null; log.push('loaded'); return create(name); }
			async function* names() { log.push('names'); yield 'x'; log.push('end'); return log.push('really'); }
			class Store { #size = 0; get size() { log.push('size'); return this.#size; } add(value) { this.#size += value; log.push('add'); return this; } }
			async function main() {
				const root = create('root');
				connect(root, create('child'));
				connect(root, await load('late'));
				const generated = [];
				const iterator = names();
				for (let step; !(step = await iterator.next()).done || generated.push(step.value) < 0;) generated.push(step.value);
				return [pick(['c', 'a', 'b']), ...visit(root), root.children[1].parent === root, new Store().add(2).add(3).size, generated, log];
			}
			main().then((result) => { document.documentElement.dataset.result = JSON.stringify(result); });
		`);
		// Minifiers move statements into the return value. That's what this is about.
		expect(code.match(/return [^;}]*\),/g)!.length).toBeGreaterThan(3);
		const files = { '/': '<!doctype html><title>x</title><script src="/app.js"></script>', '/app.js': code };
		const { original, recorded, recording } = await runBoth(files, { values: true });
		expect(recorded).toEqual(original);
		expect(original).toEqual(expect.arrayContaining(['a', 'root', 'child', 'late', true, 5]));
		expect(recording.info.options.values).toBe(true);
	});

	it.each([
		['XHTML', 'page.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><script src="/app.js"/></head></html>'],
		['SVG', 'image.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script href="/app.js"/></svg>'],
	])('runs in %s documents, where the runtime is missing', async (_, name, document) => {
		const app = `
			const log = [];
			function* numbers() { log.push(yield 1); return 2; }
			function* delegate() { log.push(yield* numbers()); }
			async function* pages() { yield* delegate(); return log.push('returned'); }
			(async () => {
				for await (const page of pages()) log.push(page);
				for (const [x = await 3] of [[], [4]]) log.push(x);
				{ using x = { [Symbol.dispose]: () => log.push('disposed') }; await null; log.push('using'); }
				{ await using x = { [Symbol.asyncDispose]: async () => log.push('disposed later') }; log.push('await using'); }
				document.documentElement.setAttribute('data-result', JSON.stringify(log));
			})();`;
		const { original, recorded, recording } = await runBoth({ [`/${name}`]: document, '/app.js': app }, {}, name);
		expect(original).toEqual([1, null, 2, 'returned', 3, 4, 'using', 'disposed', 'await using', 'disposed later']);
		expect(recorded).toEqual(original);
		expect(recording.info.warnings.join('\n')).toContain('The runtime is missing in ');
	});

	it('sees its own markup in scripts that run without instrumentation', async () => {
		const takeOver = `
			for (const element of document.querySelectorAll('[onclick]')) {
				const code = element.getAttribute('onclick');
				seen.push(element.outerHTML);
				element.removeAttribute('onclick');
				element.addEventListener('click', () => calls.push(eval(code)));
			}`;
		const { original, recorded, recording } = await runBoth(
			{
				'/': page(
					`for (const element of document.querySelectorAll('b')) element.click();
					return [seen, calls];`,
					`<script>const seen = [], calls = [];</script>
					<main><b onclick="1"></b><script src="/library.js"></script>
					<b onclick="2"></b><svg><script>${takeOver}</script></svg>
					<b onclick="3"></b><script>/* __ftX( */${takeOver}</script></main>`,
				),
				'/library.js': takeOver,
			},
			{ exclude: (url) => url.includes('library') },
		);
		expect(recorded).toEqual(original);
		expect(original).toHaveProperty([1], [1, 2, 3]);
		expect(recording.info.warnings.filter((warning) => warning.includes('instrument'))).toHaveLength(2);
	});

	it('can end a script with the start of a tag, and the recording says so', async () => {
		const { original, recorded, recording } = await runBoth({
			'/': page(
				`return [first, second, Array.from(document.scripts, ({ text }) => text).slice(0, 3)];`,
				`<script>var first = 1; //</script</script>
				<script>document.write('<script>var second = 2; /*<!--*/ //<script</' + 'script><p>');</script>`,
			),
		});
		expect(recorded).toEqual(original);
		expect(original).toHaveLength(3);
		expect(recording.info.warnings.filter((warning) => warning.includes('start of a tag'))).toHaveLength(2);
	});

	it('can fail, and the recording says so', async () => {
		const { recording } = await runBoth({
			'/': page(`setTimeout(() => { throw new Error('nobody catches this'); });
				Promise.reject(new Error('or this'));
				await new Promise((resolve) => setTimeout(resolve, 50));
				return 1;`),
		});
		const { errors = [] } = recording.info;
		expect(errors.toSorted((x, y) => (x.message < y.message ? 1 : -1))).toEqual([
			{ message: 'Unhandled rejection: Error: or this' },
			{ message: expect.stringContaining('nobody catches this'), url: apps[0]!.url, line: 1 },
		]);
	});

	it('can miss a script or a frame, and the recording says so once', async () => {
		const { recording } = await runBoth({
			'/': page(
				`const load = (name, properties) => new Promise((resolve) => {
					const element = Object.assign(document.createElement(name), properties);
					element.onload = element.onerror = resolve;
					document.body.append(element);
				});
				await fetch('/missing.json');
				await load('img', { src: '/missing.png' });
				await load('iframe', { src: '/missing.html' });
				await load('script', { src: '/missing.js' });
				await load('script', { src: '/missing.js' });
				return 1;`,
				'<script src="/missing.js"></script>',
			),
		});
		const { url } = apps[0]!;
		expect(recording.info.warnings.filter((warning) => warning.includes('status')).toSorted()).toEqual([
			`${url}missing.html has the status 404 Not Found`,
			`${url}missing.js has the status 404 Not Found`,
		]);
	});

	it('can check the scripts that it adds', async () => {
		const { original, recorded, recording } = await runBoth({
			'/': page(
				`const results = [];
				globalThis.report = (text) => results.push(text);
				const add = (src, integrity) => new Promise((resolve) => {
					const script = document.createElement('script');
					script.integrity = integrity;
					script.src = src;
					script.onload = () => resolve(results.push('loaded ' + src));
					script.onerror = () => resolve(results.push('blocked ' + src));
					document.body.append(script);
					results.push(script.integrity);
				});
				await add('/right.js', '${sha256('report("right")')}');
				await add('/wrong.js', '${sha256('something else')}');
				return results;`,
			),
			'/right.js': 'report("right")',
			'/wrong.js': 'report("wrong")',
		});
		expect(original).toContain('blocked /wrong.js');
		expect(recorded).toEqual(original);
		expect(recording.info.warnings.join('\n')).toContain("wrong.js failed: the script doesn't match");
	});

	it('can reload under a service worker that takes over its pages', async () => {
		const { recorded, recording } = await runBoth({
			'/': page(
				`function start() {}
				start();
				const { serviceWorker } = navigator;
				if (serviceWorker.controller) return await (await fetch('/data.txt')).text();
				const isControlled = new Promise((resolve) => { serviceWorker.oncontrollerchange = resolve; });
				await serviceWorker.register('/worker.js');
				await isControlled;
				location.reload();
				await new Promise(() => {});`,
			),
			'/worker.js': `
				addEventListener('install', () => skipWaiting());
				addEventListener('activate', (event) => event.waitUntil(clients.claim()));
				addEventListener('fetch', (event) => event.respondWith(fetch(event.request)));`,
			'/data.txt': 'data',
		});
		expect(recorded).toBe('data');
		expect(recording.info.incomplete).toBe(false);
		expect(recording.info.agents.map(({ kind }) => kind).toSorted()).toEqual(['serviceworker', 'window', 'window']);
		expect(callNames(recording).filter((name) => name === 'start')).toHaveLength(2);
	});
});

/** The names of all functions that were called, once per call. */
function callNames({ scripts, ...recording }: Recording): string[] {
	const names = new Map<number, string>();
	for (const { baseId, functions } of scripts) {
		for (const { index, name } of functions) names.set(baseId + index, name);
	}
	const calls: string[] = [];
	const visit = (node: ExecutionNode): void => {
		if (node.type === 'call') calls.push(names.get(node.fn) ?? '');
		if ('children' in node) node.children.forEach(visit);
	};
	buildExecutionTrees({ scripts, ...recording }).forEach(visit);
	return calls;
}
