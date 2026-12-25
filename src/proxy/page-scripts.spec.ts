import vm from 'node:vm';
import { describe, expect, test, vi } from 'vitest';
import {
	createPageScripts,
	escapeForInlineScript,
	hasUseStrictDirective,
	prependToScript,
	removeGuard,
} from './page-scripts.ts';

const { guard, worker, serviceWorker } = createPageScripts({
	runtimeCode: 'globalThis.__ftE = () => 7;',
	config: { path: '/__ft_1', virtualClock: true, values: false },
});

describe('hasUseStrictDirective()', () => {
	test.each([
		`"use strict";run()`,
		`'use strict'`,
		`// comment\n/* another\n one */ "use strict"\nrun()`,
		`"use asm"; "use strict"; run()`,
		`"use asm"\n"use strict"\nrun()`,
		`#!/usr/bin/env node\n"use strict";`,
	])('finds it in %j', (source) => expect(hasUseStrictDirective(source)).toBe(true));

	test.each([
		`run(); "use strict"`,
		`"use strict".length`,
		`"use strict"\n.length`,
		`"use strict" + 1`,
		`"use strict", run()`,
		`"use asm"; run()`,
		`"use strict\\n";`,
		``,
	])('ignores %j', (source) => expect(hasUseStrictDirective(source)).toBe(false));
});

describe('prependToScript()', () => {
	const run = (code: string) => vm.runInNewContext(`${code}`);

	test('keeps strict mode', () => {
		const code = `"use strict"; (function () { return this === undefined; })()`;
		expect(run(prependToScript('var x;', code, 'script'))).toBe(true);
	});

	test('keeps sloppy mode', () => {
		const code = `(function () { return this === undefined; })()`;
		expect(run(prependToScript('var x;', code, 'script'))).toBe(false);
	});

	test('keeps comments that are only allowed at the start', () => {
		expect(run(prependToScript('var x;', '#!/usr/bin/env node\n1', 'script'))).toBe(1);
		expect(run(prependToScript('var x;', '--> comment\n2', 'script'))).toBe(2);
	});
});

test('escapeForInlineScript() survives an HTML parser and any encoding', () => {
	const code = `["</script>", "<!--", /[<][/]script/.source, "é😀"].join("|")`;
	const escaped = escapeForInlineScript(code);
	expect(escaped).toMatch(/^[\0-\x7f]*$/);
	expect(escaped).not.toMatch(/<\/script|<!--/);
	expect(vm.runInNewContext(escaped)).toBe(vm.runInNewContext(code));
});

describe('the guard', () => {
	const instrumented = 'const token = __ftE(1); __ftX(token); __ftR(token, 42)';

	function createRealm(extra: object = {}) {
		const requests: string[] = [];
		const realm: Record<string, unknown> = {
			origin: 'https://app.test',
			location: { href: 'https://app.test/page' },
			fetch: async (url: string, init: { body: string }) => requests.push(`${url} ${init.body}`),
			...extra,
		};
		return { context: vm.createContext(realm), requests };
	}

	test('does nothing when there are hooks', () => {
		const { context, requests } = createRealm();
		expect(vm.runInContext(`globalThis.__ftE = () => 5; ${guard} __ftE()`, context)).toBe(5);
		expect(requests).toEqual([]);
	});

	test('uses the hooks of a parent window', () => {
		const top: Record<string, unknown> = { __ftE: () => 'from the parent', __ftX: () => {}, __ftR: () => {} };
		top.parent = top;
		const { context, requests } = createRealm({ parent: { parent: top } });
		expect(vm.runInContext(`${guard} __ftE(1)`, context)).toBe('from the parent');
		expect(requests).toEqual([]);
	});

	test('installs hooks that do nothing when the parent is out of reach, and says so', () => {
		const parent = {
			get __ftE(): never {
				throw new Error('SecurityError');
			},
		};
		const { context, requests } = createRealm({ parent });
		expect(vm.runInContext(guard + instrumented, context)).toBe(42);
		expect(requests).toEqual([
			expect.stringContaining('https://app.test/__ft_1/warning The runtime is missing in https://app.test/page'),
		]);
	});

	test('loads the runtime in a worker', () => {
		const loaded: string[] = [];
		const { context, requests } = createRealm({
			importScripts: (url: string) => {
				loaded.push(url);
				vm.runInContext('globalThis.__ftE = () => 9', context);
			},
		});
		expect(vm.runInContext(`${guard} __ftE()`, context)).toBe(9);
		expect(loaded).toEqual(['https://app.test/__ft_1/runtime.js']);
		expect(requests).toEqual([]);
	});

	test('reports a runtime that failed to start', () => {
		const { worker: broken } = createPageScripts({
			runtimeCode: 'throw new Error("unsupported")',
			config: { path: '/__ft_1', virtualClock: true, values: false },
		});
		const { context, requests } = createRealm();
		expect(vm.runInContext(broken + instrumented, context)).toBe(42);
		expect(requests).toEqual([expect.stringContaining('unsupported')]);
	});
});

test('the runtime gets its configuration', () => {
	const context = vm.createContext({ WorkerGlobalScope: class {}, SharedWorkerGlobalScope: class {} });
	vm.runInContext(worker, context);
	expect(vm.runInContext('({ ...__ftConfig })', context)).toEqual({
		path: '/__ft_1',
		virtualClock: true,
		values: false,
		agent: 'sharedworker',
	});
});

test('the reserved path is hidden from the fetch listeners of a service worker', () => {
	const listeners: ((event: object) => void)[] = [];
	const context = vm.createContext({
		URL,
		addEventListener: (_: string, listener: () => void) => listeners.push(listener),
		fetch: ({ url }: { url: string }) => `response of ${url}`,
	});
	vm.runInContext(serviceWorker, context);
	const send = (url: string) => {
		const event = { request: { url }, stopImmediatePropagation: vi.fn(), respondWith: vi.fn() };
		listeners[0]?.(event);
		return {
			isHidden: event.stopImmediatePropagation.mock.calls.length > 0,
			answers: event.respondWith.mock.calls.flat(),
		};
	};
	expect(send('https://app.test/__ft_1/ws')).toEqual({ isHidden: true, answers: [] });
	expect(send('https://app.test/__ft_10/ws')).toEqual({ isHidden: false, answers: [] });
	expect(send('https://app.test/app.js')).toEqual({ isHidden: false, answers: [] });
	// The page is gone by then, so the browser would drop a request that the worker leaves to it.
	const last = 'https://app.test/__ft_1/last?agent=1';
	expect(send(last)).toEqual({ isHidden: true, answers: [`response of ${last}`] });
});

test.each(['f()', '"use strict"; f()', '#!/usr/bin/env node\nf()', ' --> comment\nf()', ''])(
	'removeGuard() undoes prependToScript() for %j',
	(code) => {
		expect(removeGuard(prependToScript(guard, code, 'script'))).toBe(code);
		expect(removeGuard(code)).toBe(code);
	},
);

test('the added code has no line breaks, so that the application keeps its line numbers', () => {
	expect(guard + worker + serviceWorker).not.toMatch(/[\n\r\u2028\u2029]/);
});
