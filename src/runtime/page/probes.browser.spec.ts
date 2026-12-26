import type { Page } from 'playwright-core';
import { expect, it } from 'vitest';
import { hashText } from '../../instrument/hash.ts';
import { instrument } from '../../instrument/instrument.ts';
import { parseWithMeriyah } from '../../instrument/parse-meriyah.ts';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

/** The text hash of a function that has no other function in it. */
function hashOf(source: string): string {
	const { functions } = instrument(source, parseWithMeriyah(source, 'script'), { kind: 'script', baseId: 0 });
	return functions[1]!.textHash;
}

describeInBrowsers('values', (open) => {
	const LOOK = 'function look(value) { return value; }';

	async function describeValues(values: string, body = ''): Promise<{ seen: string[]; problems: string[] }> {
		// Code from `eval()` is instrumented in the page.
		const script = `
			(0, eval)(${JSON.stringify(LOOK)});
			let calls = 0;
			const values = ${values};
			for (const value of values) if (!Object.is(look(value), value)) throw new Error('It changed a value');
			if (calls > 0) throw new Error('It called the application');
			document.documentElement.dataset.done = '';`;
		const { finish, problems } = await open({ files: pageWith(script, body), config: { focus: [hashOf(LOOK)] } });
		const agent = await finish();
		return { seen: agent.all('seen').map(({ value }) => value), problems };
	}

	it('describes values without calling the application', async () => {
		const { seen, problems } = await describeValues(
			`[
				undefined, null, true, 1.5, 2n, 'a"b', 'x'.repeat(100), Symbol('s'), [1, 2], {}, new Map(), Object.create(null),
				new (class Cart { get name() { calls++; } })(), { get id() { calls++; }, toString() { calls++; } },
				class Item { static get name() { calls++; return 'x'; } }, function add() {}, new TypeError('x'),
			]`,
		);
		expect(problems).toEqual([]);
		expect(seen).toEqual([
			'undefined',
			'null',
			'true',
			'1.5',
			'2n',
			'"a\\"b"',
			`"${'x'.repeat(80)}"… (100 characters)`,
			'Symbol(s)',
			'Array(2)',
			'{}',
			'Map',
			'Cart {}',
			'function',
			'function add',
			'TypeError',
		]);
	});

	it('describes what belongs to the document', async () => {
		const { seen, problems } = await describeValues(
			`[
				document, window, document.body, document.getElementById('save'), document.createTextNode('hi'),
				document.createDocumentFragment(), new Event('ready'), document.querySelectorAll('button'),
				document.forms, document.implementation.createHTMLDocument(''),
			]`,
			'<button id="save"></button>',
		);
		expect(problems).toEqual([]);
		expect(seen).toEqual([
			'#document',
			'window',
			'<body>',
			'<button#save>',
			'#text "hi"',
			'#document-fragment',
			'ready event',
			'NodeList(1)',
			'HTMLCollection(0)',
			'#document without a window',
		]);
	});

	it('tells the objects of another frame apart', async () => {
		const { seen, problems } = await describeValues(
			`[document.querySelector('iframe').contentDocument, frames[0].TypeError, frames[0].Array.prototype.map, new frames[0].TypeError('x'), TypeError]`,
			'<iframe></iframe>',
		);
		expect(problems).toEqual([]);
		expect(seen).toEqual([
			'#document of another frame',
			'function TypeError of another frame',
			'function map',
			'TypeError of another frame',
			'function TypeError',
		]);
	});

	it('reports the order of the values in each call', async () => {
		const loop = 'function up(node) { while (node) node = node.next; }';
		const { finish, problems } = await open({
			files: pageWith(`
				(0, eval)(${JSON.stringify(loop)});
				const list = (length) => (length > 0 ? { next: list(length - 1) } : null);
				for (const length of [3, 3, 2, 200]) up(list(length));
				document.documentElement.dataset.done = '';`),
			config: { focus: [hashOf(loop)] },
		});
		const seen = (await finish()).all('seen');
		expect(problems).toEqual([]);
		const next = seen.filter(({ probe }) => probe === seen[2]!.probe);
		// Three steps, then a call with only two, and a long one that is cut.
		expect(next.slice(0, 5).map(({ value, step, after }) => [value, step !== undefined, after])).toEqual([
			['{}', true, 0],
			['{}', true, next[0]!.step],
			['null', true, next[1]!.step],
			['null', true, next[0]!.step],
			['{}', true, next[1]!.step],
		]);
		expect(next).toHaveLength(101);
		expect(next.at(-1)).toEqual({ type: 'seen', probe: next[0]!.probe, value: '{}' });
	});

	it('puts the first values between the calls', async () => {
		const loop = 'function count(n) { for (let i = 0; i < n; i++); return helper(n); }';
		const { finish, problems } = await open({
			files: pageWith(`
				(0, eval)(${JSON.stringify(loop)});
				(0, eval)('function helper() {}');
				count(1);
				count(3000);
				document.documentElement.dataset.done = '';`),
			config: { focus: [hashOf(loop)] },
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		const calls = agent.events.filter(({ type }) => type === 'seen' || type === 'enter' || type === 'exit');
		const start = calls.findIndex(({ type }) => type === 'seen');
		const first = calls.slice(start, start + 12).map((event) => (event.type === 'seen' ? event.value : event.type));
		// `i`, `n` and `i < n` in both steps, and `n`. The call gets its value after the function returned.
		expect(first).toEqual(['0', '1', 'true', '1', '1', 'false', 'function', '1', 'enter', 'exit', 'undefined', 'exit']);
		// More than 20 different values aren't described anymore.
		expect(calls.some((event) => event.type === 'seen' && event.value === undefined)).toBe(true);
		expect(agent.all('cut')).toEqual([]);
	});

	it('says when an expression ran too often for that', async () => {
		const loop = 'function run(n) { while (n > 0) n--; }';
		const { finish } = await open({
			files: pageWith(`(0, eval)(${JSON.stringify(loop)}); run(20000); document.documentElement.dataset.done = '';`),
			config: { focus: [hashOf(loop)] },
		});
		const agent = await finish();
		// `n` and `n > 0`
		expect(agent.all('cut')).toHaveLength(2);
		expect(agent.events.filter(({ type }) => type === 'seen').length).toBeLessThan(15_000);
	});

	it("doesn't change what a call does", async () => {
		// It gets objects that notice everything, and returns what the calls returned and what the objects noticed.
		const run = `function run({ log, spy, o, key, f, tag }) {
			const results = [o.b.add(o.b.n), (o.b).add(1), o[key](2), o.b?.add(3), o.b.add?.(4), o.b.no?.(5), f(1), (0, f)(2)];
			results.push('ab'.slice(1), (5).toFixed(1), [1, 2].concat(3), tag\`x\`, spy.add(log.push('argument')), 'x'.type());
			for (const call of [() => o.b.n(log.push('a')), () => o.no(log.push('b')), () => o.no.no(log.push('c')), () => o.throws(1)]) {
				try {
					call();
				} catch (error) {
					results.push(error.name);
				}
			}
			return results;
		}`;
		const script = `
			const log = [];
			const note = (name) => (_, key, receiver) => (log.push([name, typeof key === 'symbol' ? 'symbol' : key, receiver === spy]), Reflect.get(_, key));
			const b = { n: 1, add(x) { return x + this.n; } };
			const spy = new Proxy(b, { get: note('get'), has: note('has'), getOwnPropertyDescriptor: note('property') });
			const o = {
				get b() { log.push('b'); return b; },
				get add() { log.push('add'); return (x) => x; },
				get throws() { throw new RangeError('x'); },
			};
			Object.defineProperty(String.prototype, 'type', { get() { 'use strict'; log.push(typeof this); return function () { return typeof this; }; } });
			const key = { toString() { log.push('key'); return 'add'; } };
			const f = function (x) { return [x, this === undefined || this === globalThis]; };
			const tag = ([text]) => text;
			const run = (0, eval)(${JSON.stringify(`(${run})`)});
			document.documentElement.dataset.done = JSON.stringify([run({ log, spy, o, key, f, tag }), log]);`;
		const files = pageWith(script);
		const resultOf = async (page: Page): Promise<unknown> => {
			await page.locator('html[data-done]').waitFor({ state: 'attached' });
			return JSON.parse((await page.locator('html').getAttribute('data-done'))!);
		};
		const { page: plain } = await open({ files }, '/plain/index.html');
		const { functions } = instrument(run, parseWithMeriyah(run, 'script'), { kind: 'script', baseId: 0 });
		const { page, finish, problems } = await open({
			files,
			config: { focus: functions.map(({ textHash }) => textHash) },
		});
		expect(await resultOf(page)).toEqual(await resultOf(plain));
		expect(problems).toEqual([]);
		expect((await finish()).all('seen')).not.toEqual([]);
	});

	it('knows which recorded function a call gets', async () => {
		const caller = 'function call(f, o) { f(); o.m(); o.native(); o.bound(); o.nested(); }';
		const { finish, problems } = await open({
			files: pageWith(`
				(0, eval)(${JSON.stringify(caller)});
				const f = () => {};
				const nested = (x = () => {}) => () => {};
				call(f, { m() {}, native: Object, bound: f.bind(null), nested });
				document.documentElement.dataset.done = '';`),
			config: { focus: [hashOf(caller)] },
		});
		const { events } = await finish();
		expect(problems).toEqual([]);
		const functions = events
			.filter((event) => event.type === 'seen' && event.value?.startsWith('function'))
			.slice(0, 5);
		const start = events.indexOf(functions[0]!);
		const entered = events.slice(start).flatMap((event) => (event.type === 'enter' ? [event.fn] : []));
		const [first, method, , nested] = entered;
		expect(functions.map((event) => event.type === 'seen' && event.fn)).toEqual([
			first,
			method,
			undefined,
			undefined,
			nested,
		]);
	});

	it('says what a function is that is not recorded', async () => {
		const caller = 'function call(f) { try { f(); } catch {} }';
		const { finish, problems } = await open({
			files: pageWith(
				`
				(0, eval)(${JSON.stringify(caller)});
				let calls = 0;
				const trap = () => { calls++; };
				const proxy = new Proxy(Object, { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
				const own = Object.defineProperty(() => {}, 'name', { get: trap });
				class Item { static get name() { return trap(); } }
				const frame = frames[0];
				const renamed = Object.defineProperty(open.bind(window), 'name', { value: 'other' });
				Function = new Proxy(Function, { get: trap });
				const functions = [
					// The runtime replaces the first one, but not the second one.
					addEventListener, document.querySelector, frame.EventTarget.prototype.addEventListener, frame.document.querySelector,
					Object, addEventListener.bind(window), proxy, own, Item, () => '[native code]',
					// They extend another function of the browser.
					CustomEvent, HTMLElement, TypeError, frame.CustomEvent, frame.HTMLElement, frame.TypeError,
					renamed,
				];
				for (const f of functions) call(f);
				if (calls > 0) throw new Error('It called the application');
				document.documentElement.dataset.done = '';`,
				'<iframe></iframe>',
			),
			config: { focus: [hashOf(caller)] },
		});
		const { events } = await finish();
		expect(problems).toEqual([]);
		const values = events.flatMap((event) =>
			event.type === 'seen' && event.value?.startsWith('function') ? [event.value] : [],
		);
		expect(values).toEqual([
			'function addEventListener of the browser',
			'function querySelector of the browser',
			'function addEventListener of the browser in another frame',
			'function querySelector of the browser in another frame',
			'function Object of the browser',
			'function',
			'function',
			'function',
			'function',
			'function',
			'function CustomEvent of the browser',
			'function HTMLElement of the browser',
			'function TypeError of the browser',
			'function CustomEvent of the browser in another frame',
			'function HTMLElement of the browser in another frame',
			'function TypeError of the browser in another frame',
			'function',
		]);
	});

	it('reports nothing for functions that nobody asked for', async () => {
		const { finish } = await open({
			files: pageWith(`${LOOK} look(1); document.documentElement.dataset.done = '';`),
			config: { focus: [hashText('something else')] },
		});
		expect((await finish()).all('seen')).toEqual([]);
	});
});
