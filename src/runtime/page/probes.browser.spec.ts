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

	it('reports nothing for functions that nobody asked for', async () => {
		const { finish } = await open({
			files: pageWith(`${LOOK} look(1); document.documentElement.dataset.done = '';`),
			config: { focus: [hashText('something else')] },
		});
		expect((await finish()).all('seen')).toEqual([]);
	});
});
