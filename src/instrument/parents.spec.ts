import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { FunctionRecord } from '../trace/types.ts';
import { runInstrumented, supportsUsing } from './test-helpers.ts';
import type { TestEvent } from './test-runtime.ts';

/** The functions on the stack at each call of `probe()`, from the outermost to the innermost. */
type Stacks = string[];

/** Runs a script without instrumentation, and asks V8 for the stacks. */
async function nativeStacks(source: string): Promise<Stacks> {
	const context = vm.createContext({});
	const stacks: Stacks = [];
	vm.runInContext(
		`Error.prepareStackTrace = (_, frames) => {
			// The functions that wait for the current one aren't on the stack.
			const end = frames.findIndex((frame) => frame.isAsync());
			const names = frames.slice(0, end < 0 ? undefined : end).map((frame) => frame.getFileName() === 'test.js' && frame.getFunctionName());
			return names.filter(Boolean).reverse();
		};`,
		context,
	);
	const NativeError = vm.runInContext('Error', context) as ErrorConstructor;
	context['probe'] = (label: string) => {
		stacks.push([...(new NativeError().stack as unknown as string[]), label].join(' > '));
	};
	vm.runInContext(source, context, { filename: 'test.js' });
	await vm.runInContext('run()', context);
	return stacks;
}

/** Runs a script with instrumentation, and gets the stacks from its events. */
async function tracedStacks(source: string): Promise<Stacks> {
	const { context, runtime, functions } = runInstrumented(`const probes = []; ${source}`);
	const probes: { label: string; position: number }[] = [];
	context['probe'] = (label: string) => probes.push({ label, position: runtime.events.length });
	await vm.runInContext('run()', context);
	expect(runtime.depth()).toBe(0);
	return probes.map(({ label, position }) =>
		[...stackAfter(runtime.events.slice(0, position), functions), label].join(' > '),
	);
}

function stackAfter(events: TestEvent[], functions: FunctionRecord[]): string[] {
	const stack: string[] = [];
	for (const [type, id] of events) {
		if (type === 'enter' || type === 'resume') stack.push(functions[id]!.name);
		if (type === 'exit' || type === 'suspend') stack.pop();
	}
	return stack;
}

const ITERABLES = `
	const values = (list, methods) => ({
		[Symbol.iterator]: () => ({ next: function next() { probe('next'); return { value: list[0], done: list.shift() === undefined }; }, ...methods }),
	});
	const asyncValues = (list) => ({ [Symbol.asyncIterator]: () => ({ next: async function next() { probe('next'); return { value: list[0], done: list.shift() === undefined }; } }) });
`;

/** Every program has a function \`run\`. */
const PROGRAMS: Record<string, string> = {
	'yield* with next(), return() and throw()': `
		function* inner() { try { probe('a'); yield 1; probe('b'); yield 2; } catch { probe('c'); } finally { probe('d'); } }
		function* outer() { probe('e'); yield* inner(); probe('f'); }
		function run() {
			for (const end of ['next', 'return', 'throw']) { const it = outer(); it.next(); it[end](); it.next(); probe('g'); }
		}`,
	'yield* with an iterator that is no generator': `
		function* outer(methods) { try { yield* values([1, 2], methods); } catch { probe('a'); } finally { probe('b'); } }
		function run() {
			const methods = { return: function close() { probe('c'); return {}; }, throw: function fail() { probe('d'); return { done: true }; } };
			for (const name of ['return', 'throw']) {
				for (const given of [methods, { return: methods.return }, {}]) { const it = outer(given); it.next(); it[name](); probe('e'); }
			}
		}`,
	'yield* in an async generator': `
		async function* inner() { try { probe('a'); yield 1; await null; probe('b'); yield 2; } finally { await null; probe('c'); } }
		async function* outer() { yield* inner(); probe('d'); yield* values([1, Promise.resolve(2)]); probe('e'); }
		async function run() { for await (const x of outer()) probe('f'); for await (const x of outer()) break; probe('g'); }`,
	'calls in the head of for await': `
		const item = () => Object.defineProperty({}, 'name', { get: function getName() { probe('getter'); } });
		const wait = async () => { for (let i = 0; i < 20; i++) await null; };
		const key = function key() { probe('key'); return 'name'; };
		async function loop(list) {
			for await (const { name = probe('default'), [key()]: x, other: { a = probe('nested') } = {} } of list) probe('body');
			probe('after');
		}
		async function* generate() { yield item(); yield {}; }
		async function run() {
			await loop([item(), {}, Promise.resolve({}), wait().then(() => item())]);
			await loop(generate());
			await loop(values([{}, {}]));
			await loop(asyncValues([{}, item()]));
		}`,
	'exits from nested loops': `
		function* list() { try { yield 1; yield 2; yield 3; } finally { probe('close'); } }
		async function* asyncList() { try { yield 1; yield 2; } finally { await null; probe('close async'); } }
		async function exit(how) {
			outer: for (const { a = probe('head') } of list()) {
				inner: for await (const y of how < 4 ? asyncList() : [1, 2]) {
					if (how === 0) continue outer;
					if (how === 1) break outer;
					if (how === 2) return probe('return');
					if (how === 3) throw how;
					if (how === 4) break inner;
					if (how === 5) continue inner;
				}
				probe('after inner');
			}
			probe('after outer');
		}
		async function run() {
			for (let how = 0; how < 6; how++) {
				const promise = exit(how);
				probe('caller');
				try { await promise; } catch { probe('caught'); }
			}
		}`,
	'loops that end while the function is away': `
		function* source() { try { yield 1; yield 2; } finally { probe('close'); } }
		function* map() { for (const x of source()) yield x; }
		async function reject() { for (const x of source()) await Promise.reject(x); }
		async function run() { for (const x of map()) break; try { await reject(); } catch { probe('caught'); } }`,
	'loops that end with a `return` that waits': `
		function* source() { try { yield 1; yield 2; } finally { probe('close'); } }
		async function* first() { for (const x of source()) return x; }
		async function* nested() { for (const x of source()) for (const y of source()) { yield y; return probe('value'); } }
		async function run() { for await (const x of first()); for await (const x of nested()); probe('end'); }`,
	'patterns that wait': `
		const items = (...list) => {
			const open = function open() { probe('open'); return iterator; };
			const iterator = {
				next: function next() { probe('next'); return { value: list[0], done: list.shift() === undefined }; },
				return: function close() { probe('close'); return {}; },
			};
			return { [Symbol.iterator]: open };
		};
		async function rejected() { const [a = probe('default'), b = await Promise.reject(1)] = items(); }
		async function assigned() { let a; [a = await 1, a = probe('default')] = items(); probe('after'); [a[await null]] = items(1); }
		async function nested() { const { a: [b = await Promise.reject(1)] = items() } = {}; }
		async function head() { for (const { a = await Promise.reject(1) } of items({})) probe('body'); }
		async function* body() { for (const { a = await 1 } of items({}, {})) { yield a; } }
		function* pattern() { const [a = yield 1] = items(); }
		function* loop() { for (const { a = yield 1 } of items({})) probe('body'); }
		async function run() {
			for (const start of [rejected, assigned, nested, head]) {
				const promise = start();
				probe('caller');
				await promise.catch(() => {});
				probe('next one');
			}
			for await (const x of body()) break;
			for (const generate of [pattern, loop]) for (const x of generate()) break;
			probe('end');
		}`,
	'iterators that throw': `
		async function loop(methods) { for await (const x of values([1, 2], methods)) break; }
		async function run() {
			const fail = function fail() { probe('fail'); throw 1; };
			for (const methods of [{ next: fail }, { return: fail }]) {
				const promise = loop(methods);
				probe('caller');
				await promise.catch(() => {});
				probe('after');
			}
		}`,
};

const PROGRAMS_WITH_USING: Record<string, string> = {
	using: `
		const resource = () => ({ [Symbol.dispose]: function dispose() { probe('dispose'); } });
		function* generator() { using a = resource(); { using b = resource(); yield 1; } }
		function* loop() { for (using a of [resource(), resource()]) yield 1; }
		async function rejects() { using a = resource(); await Promise.reject(1); }
		async function run() {
			for (const x of generator()) break;
			for (const x of loop()) break;
			await rejects().catch(() => {});
			probe('end');
		}`,
	// Only the disposers themselves aren't in the function, so there's no probe in them.
	'await using': `
		const resource = (error) => ({ async [Symbol.asyncDispose]() { if (error) throw error; } });
		async function blocks(how) {
			outer: for (let i = 0; i < 2; probe('update'), i++) {
				{ await using a = resource(); await using b = null; using c = null; probe('block'); }
				if (how) { await using a = resource(how === 1); if (how === 2) continue outer; if (how === 3) return; }
				probe('after');
			}
			try { probe('try'); } catch {} finally { await using a = resource(); probe('finally'); }
			probe('end of blocks');
		}
		async function loop() {
			const list = [resource(), resource()];
			const next = function next() { probe('next'); return { value: list[0], done: list.shift() === undefined }; };
			for (await using x of { [Symbol.iterator]: () => ({ next }) }) probe('body');
			probe('after loop');
		}
		async function body() { await using a = resource(); probe('function'); }
		async function run() {
			for (const [start, how] of [[blocks, 0], [blocks, 1], [blocks, 2], [blocks, 3], [loop], [body]]) {
				const promise = start(how);
				probe('caller');
				try { await promise; } catch { probe('caught'); }
			}
		}`,
};

describe('the parents of calls are the ones on the stack of the engine', () => {
	it.each(Object.entries(PROGRAMS))('%s', async (_title, program) => {
		const stacks = await nativeStacks(ITERABLES + program);
		expect(stacks.length).toBeGreaterThan(2);
		expect(await tracedStacks(ITERABLES + program)).toEqual(stacks);
	});

	it.runIf(supportsUsing).each(Object.entries(PROGRAMS_WITH_USING))('%s', async (_title, program) => {
		const stacks = await nativeStacks(program);
		expect(stacks.length).toBeGreaterThan(2);
		expect(await tracedStacks(program)).toEqual(stacks);
	});
});
