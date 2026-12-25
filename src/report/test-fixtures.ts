/** A small shop and reports about it, for the specs in this folder. */
import { type Node, parseSync, Visitor } from 'oxc-parser';
import type { DiffReport, FunctionRef, ModeSummary, PathStep } from '../diff/types.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';
import { describeFunction, findAuthoredFunctions } from './authored-functions.ts';
import type { TreeLine } from './html-data.ts';
import { SourceText, TOP_LEVEL } from './source-maps.ts';

const ANALYTICS_TS = `
const queue: string[] = [];

export function trackView(name: string): void {
	queue.push(name);
	if (queue.length === 1) requestIdleCallback(sendQueue);
}

function sendQueue(): void {
	navigator.sendBeacon('/analytics', JSON.stringify(queue.splice(0)));
}
`.trimStart();

const CART_TS = `
import { trackView } from './analytics.ts';

interface Item {
	id: string;
	price: number;
	quantity: number;
}

export class Cart {
	items: Item[] = [];

	async load(url: string): Promise<void> {
		const response = await fetch(url);
		this.items = await response.json();
		this.render();
	}

	get total(): number {
		return this.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
	}

	render(): void {
		const target = document.querySelector('#cart')!;
		if (target.getRootNode() instanceof ShadowRoot) {
			renderInShadow(target, this.total);
		} else {
			renderInDocument(target, this.total);
		}
		trackView('cart');
	}
}

function renderInDocument(target: Element, total: number): void {
	target.textContent = formatPrice(total);
}

function renderInShadow(target: Element, total: number): void {
	target.replaceChildren(document.createTextNode(formatPrice(total)));
}

export const formatPrice = (price: number): string =>
	price.toLocaleString(document.documentElement.lang, { style: 'currency', currency: 'EUR' });
`.trimStart();

const MAIN_TS = `
import { trackView } from './analytics.ts';
import { Cart, formatPrice } from './cart.ts';

trackView('home');
const cart = new Cart();
void cart.load('/api/cart');

document.querySelector('#refresh')?.addEventListener('click', function onRefresh() {
	void cart.load('/api/cart');
});

setInterval(function pollStock() {
	for (const item of cart.items) updateStock(item.id);
}, 5_000);

function updateStock(id: string): void {
	const element = document.getElementById(id);
	if (element) element.title = 'Total: ' + formatPrice(cart.total);
}
`.trimStart();

// cspell:disable
/** The three files above, bundled and minified by Rolldown. It moved some functions into the only place that calls them. */
export const APP_JS: string =
	'const e=[];function t(t){e.push(t),e.length===1&&requestIdleCallback(n)}function n(){navigator.sendBeacon(`/analytics`,JSON.stringify(e.splice(0)))}var r=class{items=[];async load(e){let t=await fetch(e);this.items=await t.json(),this.render()}get total(){return this.items.reduce((e,t)=>e+t.price*t.quantity,0)}render(){let e=document.querySelector(`#cart`);e.getRootNode()instanceof ShadowRoot?function(e,t){e.replaceChildren(document.createTextNode(i(t)))}(e,this.total):function(e,t){e.textContent=i(t)}(e,this.total),t(`cart`)}};const i=e=>e.toLocaleString(document.documentElement.lang,{style:`currency`,currency:`EUR`});t(`home`);const a=new r;a.load(`/api/cart`),document.querySelector(`#refresh`)?.addEventListener(`click`,function(){a.load(`/api/cart`)}),setInterval(function(){for(let e of a.items)o(e.id)},5e3);function o(e){let t=document.getElementById(e);t&&(t.title=`Total: `+i(a.total))}\n';

export const APP_JS_MAP: string = JSON.stringify({
	version: 3,
	file: 'app.js',
	sources: ['../src/analytics.ts', '../src/cart.ts', '../src/main.ts'],
	sourcesContent: [ANALYTICS_TS, CART_TS, MAIN_TS],
	names: [
		'queue',
		'trackView',
		'name',
		'sendQueue',
		'Cart',
		'url',
		'response',
		'sum',
		'item',
		'target',
		'total',
		'formatPrice',
		'price',
		'cart',
		'updateStock',
		'id',
		'element',
	],
	mappings:
		'AAAA,MAAMA,EAAkB,CAAC,EAEzB,SAAgBC,EAAUC,EAAoB,CAC7CF,EAAM,KAAKE,CAAI,EACXF,EAAM,SAAW,GAAG,oBAAoBG,CAAS,CACtD,CAEA,SAASA,GAAkB,CAC1B,UAAU,WAAW,aAAc,KAAK,UAAUH,EAAM,OAAO,CAAC,CAAC,CAAC,CACnE,CCDA,IAAaI,EAAb,KAAkB,CACjB,MAAgB,CAAC,EAEjB,MAAM,KAAKC,EAA4B,CACtC,IAAMC,EAAW,MAAM,MAAMD,CAAG,EAChC,KAAK,MAAQ,MAAMC,EAAS,KAAK,EACjC,KAAK,OAAO,CACb,CAEA,IAAI,OAAgB,CACnB,OAAO,KAAK,MAAM,QAAQC,EAAKC,IAASD,EAAMC,EAAK,MAAQA,EAAK,SAAU,CAAC,CAC5E,CAEA,QAAe,CACd,IAAMC,EAAS,SAAS,cAAc,OAAO,EACzCA,EAAO,YAAY,YAAa,WAatC,SAAwBA,EAAiBC,EAAqB,CAC7DD,EAAO,gBAAgB,SAAS,eAAeE,EAAYD,CAAK,CAAC,CAAC,CACnE,EAdkBD,EAAQ,KAAK,KAAK,EAQpC,SAA0BA,EAAiBC,EAAqB,CAC/DD,EAAO,YAAcE,EAAYD,CAAK,CACvC,EARoBD,EAAQ,KAAK,KAAK,EAEpCR,EAAU,MAAM,CACjB,CACD,EAUA,MAAaU,EAAeC,GAC3BA,EAAM,eAAe,SAAS,gBAAgB,KAAM,CAAE,MAAO,WAAY,SAAU,KAAM,CAAC,ECtC3FX,EAAU,MAAM,EAChB,MAAMY,EAAO,IAAIT,EACZS,EAAK,KAAK,WAAW,EAE1B,SAAS,cAAc,UAAU,CAAC,EAAE,iBAAiB,QAAS,UAAqB,CAC7EA,EAAK,KAAK,WAAW,CAC3B,CAAC,EAED,YAAY,UAAqB,CAChC,IAAK,IAAML,KAAQK,EAAK,MAAOC,EAAYN,EAAK,EAAE,CACnD,EAAG,GAAK,EAER,SAASM,EAAYC,EAAkB,CACtC,IAAMC,EAAU,SAAS,eAAeD,CAAE,EACtCC,IAASA,EAAQ,MAAQ,UAAYL,EAAYE,EAAK,KAAK,EAChE',
});
// cspell:enable

export const APP_SOURCES: Record<string, string> = {
	'src/analytics.ts': ANALYTICS_TS,
	'src/cart.ts': CART_TS,
	'src/main.ts': MAIN_TS,
};

const INLINE_JS = `
performance.mark('start');
function reportReady(state) {
	document.body.dataset.state = state;
}
document.addEventListener('readystatechange', function onReady() {
	if (document.querySelector('web-fragment')) reportReady('fragments');
});
`;

const WIDGET_JS = `// No source map
(function () {
	window.widget = { version: 3 };
})();
`;

export const APP_URL = 'https://shop.example/assets/app.js';
export const INLINE_URL = 'https://shop.example/';
export const WIDGET_URL = 'https://cdn.example.net/widget.js?key=1';

/** Describes the functions of a script in the way the instrumenter does: a method starts at its parenthesis. */
function functionRecords(source: string): FunctionRecord[] {
	const text = new SourceText(source);
	const described = new Map(findAuthoredFunctions('script.js', source).map((fn) => [fn.headEnd, fn]));
	const record = (name: string, kind: FunctionRecord['kind'], start: number, end: number): FunctionRecord => ({
		index: 0,
		name,
		kind,
		start,
		end,
		...text.positionAt(start),
		parent: -1,
		arity: 0,
		textHash: '',
		shapeHash: '',
	});
	const records = [record('', 'toplevel', 0, source.length)];
	const add = ({ start, end, body }: Node & { body: Node | null }): void => {
		const fn = body && described.get(body.start);
		if (fn) records.push(record(fn.name, fn.kind, start, end));
	};
	new Visitor({ FunctionDeclaration: add, FunctionExpression: add, ArrowFunctionExpression: add }).visit(
		parseSync('script.js', source).program,
	);
	return records.map((fn, index) => ({ ...fn, index }));
}

export interface TestScript {
	url: string;
	source: string;
	map?: string;
	inline?: ScriptRecord['inline'];
	kind?: ScriptRecord['kind'];
}

export function testRecording(scripts: readonly TestScript[], label: string = 'A'): Recording {
	const byHash = new Map(scripts.map((script, index) => [`hash${index}`, script]));
	return {
		info: {
			version: 1,
			tool: 'test',
			label,
			url: INLINE_URL,
			startedAt: '2026-12-24T12:00:00.000Z',
			durationMs: 1200,
			options: { virtualClock: true, values: true },
			agents: [],
			incomplete: false,
			warnings: [],
		},
		scripts: [...byHash].map(([hash, { url, source, inline, kind = 'script' }], id) => ({
			id,
			baseId: id * 1000,
			hash,
			kind,
			url,
			...(inline ? { inline } : {}),
			functions: functionRecords(source),
		})),
		agents: [],
		readSource: (hash) => byHash.get(hash)?.source,
		readSourceMap: (hash) => byHash.get(hash)?.map,
	};
}

export const SHOP: Recording = testRecording([
	{ url: APP_URL, source: APP_JS, map: APP_JS_MAP, kind: 'module' },
	{ url: INLINE_URL, source: INLINE_JS, inline: { line: 12, column: 11 } },
	{ url: WIDGET_URL, source: WIDGET_JS },
]);

/** A reference to the first function that starts in or after a snippet of a script. Without a snippet, the top level. */
export function functionRef(recording: Recording, url: string, snippet?: string): FunctionRef {
	const script = recording.scripts.find((candidate) => candidate.url === url)!;
	const source = recording.readSource(script.hash)!;
	const offset = snippet === undefined ? 0 : source.indexOf(snippet);
	if (offset < 0) throw new Error(`${url} doesn't contain ${snippet}`);
	const candidates = snippet === undefined ? script.functions.slice(0, 1) : script.functions.slice(1);
	const { start, end, line, column } = candidates
		.filter(({ start }) => start >= offset)
		.reduce((first, fn) => (fn.start < first.start ? fn : first));
	// The same names as in src/trace/names.ts.
	const functions = findAuthoredFunctions('script.js', source);
	const described = functions.find((fn) => fn.end === end && fn.headStart <= start && start <= fn.headEnd);
	const name = snippet === undefined ? TOP_LEVEL : describeFunction(functions, described!);
	return { name, location: { script: script.hash, url, line, column } };
}

export function call(fn: FunctionRef): PathStep {
	return { type: 'call', fn };
}

const mode = (label: string, calls: number, functions: number): ModeSummary => ({
	label,
	url: INLINE_URL,
	browser: 'chromium 159.0.8154.6',
	recordings: 5,
	calls,
	functions,
	warnings: [],
});

export function equivalentReport(): DiffReport {
	return {
		version: 1,
		verdict: 'equivalent',
		notes: [],
		a: mode('without-web-fragments', 1297, 36),
		b: mode('with-web-fragments', 1297, 36),
		findings: [],
		reorderings: [],
		repeats: [],
		noise: [],
		unmatched: { scriptsOnlyInA: [], scriptsOnlyInB: [], functionsOnlyInA: 0, functionsOnlyInB: 0 },
		transparent: [],
	};
}

export function inconclusiveReport(): DiffReport {
	return {
		...equivalentReport(),
		verdict: 'inconclusive',
		notes: ['There is only one recording of A. Record at least 3 of each version to tell real differences from noise.'],
		a: { ...mode('without-web-fragments', 1297, 36), recordings: 1, warnings: ['Events are missing at the end.'] },
	};
}

/** A report with every kind of finding. */
export function divergedReport(): DiffReport {
	const app = (snippet?: string): FunctionRef => functionRef(SHOP, APP_URL, snippet);
	const inline = (snippet?: string): FunctionRef => functionRef(SHOP, INLINE_URL, snippet);
	const script = (url: string): PathStep => ({ type: 'root', label: `script ${url}` });

	const load = [call(app('load(')), call(app()), script(APP_URL)];
	const render = [call(app('render(){')), ...load];
	const formatPrice = app('i=e=>');
	const common = { side: 'a' as const, inLoop: false, contexts: 1 };
	const timer = { inLoop: true, loop: 'timer' as const };

	return {
		...equivalentReport(),
		verdict: 'diverged',
		notes: ['The Content Security Policy of the page was relaxed to run the instrumented code.'],
		b: { ...mode('with-web-fragments', 1311, 41), warnings: ['1 script could not be instrumented.'] },
		findings: [
			{
				...common,
				kind: 'replaced',
				in: render[0]!,
				after: app('get total'),
				a: app('function(e,t){e.textContent'),
				b: app('function(e,t){e.replaceChildren'),
				path: render,
			},
			{
				...common,
				kind: 'not-fired',
				in: call(app()),
				a: app('function(){a.load'),
				path: [call(app()), script(APP_URL)],
			},
			{
				...common,
				kind: 'missing',
				in: render[0]!,
				scope: 'some-calls',
				a: app('function t(t)'),
				counts: { a: [2, 2], b: [1, 1] },
				path: render,
				consequenceOf: 0,
			},
			{
				...common,
				kind: 'extra',
				side: 'b',
				in: call(inline('function onReady')),
				changed: inline('function onReady'),
				b: inline('function reportReady'),
				path: [
					call(inline('function onReady')),
					{ type: 'async', cause: 'on:readystatechange' },
					call(inline()),
					script(INLINE_URL),
				],
			},
			{
				...common,
				kind: 'outcome',
				side: 'b',
				in: call(app('function(e,t){e.replaceChildren')),
				b: formatPrice,
				error: "TypeError: Cannot read properties of undefined (reading 'toFixed')",
				path: [call(app('function(e,t){e.replaceChildren')), ...render],
			},
			{
				...common,
				kind: 'value',
				in: call(app('function o(e)')),
				after: app('get total'),
				a: formatPrice,
				b: formatPrice,
				path: [
					call(app('function o(e)')),
					call(app('function(){for')),
					{ type: 'async', cause: 'interval' },
					call(app()),
					script(APP_URL),
				],
				contexts: 3,
			},
			{
				...common,
				...timer,
				kind: 'count',
				in: call(app('function(){for')),
				a: app('function o(e)'),
				b: app('function o(e)'),
				counts: { a: [4, 4], b: [12, 13] },
				path: [call(app('function(){for')), { type: 'async', cause: 'interval' }, call(app()), script(APP_URL)],
			},
			{
				...common,
				kind: 'order',
				in: render[0]!,
				a: app('get total'),
				b: app('function t(t)'),
				path: render,
			},
			{
				...common,
				kind: 'await',
				in: load[0]!,
				b: app('render(){'),
				a: app('render(){'),
				waitsIn: 'a',
				path: load,
			},
			{
				...common,
				...timer,
				kind: 'canceled',
				in: call(inline('function onReady')),
				a: inline('function reportReady'),
				counts: { a: [1, 1], b: [0, 0] },
				path: [{ type: 'async', cause: 'timeout' }, call(inline('function onReady')), script(INLINE_URL)],
			},
			{
				...common,
				kind: 'nested',
				side: 'b',
				in: call(app('function(){a.load')),
				a: inline('function onReady'),
				b: inline('function onReady'),
				scheduledAs: { a: 'on:readystatechange' },
				path: [call(app('function(){a.load')), call(app()), script(APP_URL)],
			},
		],
		reorderings: [
			{
				kind: 'moved',
				description: 'trackView ran in another place.',
				a: [call(app('function t(t)')), call(app()), script(APP_URL)],
				b: [call(app('function t(t)')), ...render],
			},
			{
				kind: 'scripts',
				description: 'The scripts widget.js and app.js ran in the opposite order.',
				a: [script(WIDGET_URL), script(APP_URL)],
				b: [script(APP_URL), script(WIDGET_URL)],
			},
		],
		repeats: [
			{ in: call(app('function(){for')), fn: app('function o(e)'), a: [3, 3], b: [30, 32] },
			{ in: { type: 'root', label: 'the page' }, fn: app('function(){a.load'), a: [1, 1], b: [2, 2] },
		],
		noise: [
			{
				path: [call(app('function n()')), { type: 'async', cause: 'raf' }, call(app())],
				count: 1,
			},
			{
				path: [call(app('function n()')), { type: 'async', cause: 'idle' }, call(app('function t(t)'))],
				count: 4,
			},
		],
		unmatched: {
			scriptsOnlyInA: [WIDGET_URL],
			scriptsOnlyInB: ['https://shop.example/fragments/reviews.js'],
			functionsOnlyInA: 1,
			functionsOnlyInB: 6,
		},
		transparent: ['https://shop.example/assets/web-fragments.js'],
	};
}

/** The execution trees around the first finding of `divergedReport()`. */
export function shopTrees(): { a: TreeLine[]; b: TreeLine[] } {
	const app = (snippet?: string): PathStep => call(functionRef(SHOP, APP_URL, snippet));
	const tree = (renderCall: string): TreeLine[] => [
		{ depth: 0, step: { type: 'root', label: `script ${APP_URL}` } },
		{ depth: 1, step: app() },
		{ depth: 2, step: app('function t(t)') },
		{ depth: 2, step: app('load(') },
		{ depth: 0, step: { type: 'async', cause: 'then' } },
		{ depth: 1, step: app('load(') },
		{ depth: 2, step: app('render(){') },
		{ depth: 3, step: app('get total') },
		{ depth: 4, step: app('(e,t)=>'), times: 12 },
		{ depth: 3, step: app(renderCall), differs: true },
		{ depth: 4, step: app('i=e=>') },
		{ depth: 3, step: app('function t(t)') },
		{ depth: 0, step: { type: 'async', cause: 'idle' } },
		{ depth: 1, step: app('function n()') },
	];
	return { a: tree('function(e,t){e.textContent'), b: tree('function(e,t){e.replaceChildren') };
}
