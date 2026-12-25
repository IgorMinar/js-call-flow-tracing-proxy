import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { InstrumentOptions } from './instrument.ts';
import { drawTree, instrumentSource, runInstrumented, supportsUsing } from './test-helpers.ts';

/** Runs a script, calls its function `run`, and draws the tree of all calls. */
async function trace(source: string, options: Partial<InstrumentOptions> = {}): Promise<string> {
	const { context, runtime, functions } = runInstrumented(source, options);
	await vm.runInContext('run()', context);
	// `run` itself is a call in progress when it returns its promise. By now, everything has ended.
	expect(runtime.depth()).toBe(0);
	return drawTree(runtime, functions);
}

/** A tree without the indentation that it has in the test. */
function tree(text: string): string {
	return text
		.replace(/^\n|\n\s*$/g, '')
		.replaceAll('\n\t\t\t', '\n')
		.replace(/^\t+/, '')
		.replaceAll('\t', '  ');
}

describe('the recorded call tree', () => {
	it('nests calls in `finally`, iterators and initializers', async () => {
		const source = `
			function g() {}
			class Resource {
				field = g();
				static shared = g();
				static { g(); }
				constructor(option = g()) { g(); }
				[Symbol.iterator]() { return { next: () => ({ value: 1 }), return() { g(); return {}; } }; }
			}
			function withFinally() { try { return 1; } finally { g(); } }
			function withIterator(resource) { for (const x of resource) return g(); }
			function run() { withFinally(); withIterator(new Resource()); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
				Resource.shared (static-field)
					g
				Resource (static-block)
					g
			run
				withFinally
					g
				Resource#field (field)
					g
				Resource (param-default)
					g
				Resource (constructor)
					g
				withIterator
					Resource#[computed]
					next
					g
					return
						g
			`),
		);
	});

	it('leaves functions that throw', async () => {
		const source = `
			function g() {}
			function throws() { deeper(); }
			function deeper() { throw new Error(); }
			function run() { try { throws(); } catch { g(); } g(); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				throws
					deeper
				(caught)
				g
				g
			`),
		);
	});

	it('knows which errors were caught', async () => {
		const source = `
			const attempt = (action) => { try { action(); } catch (error) { return error; } };
			function run() {
				attempt(() => { throw 1; });
				try { throw 2; } catch {}
				try { throw { message: 3 }; } catch ({ message }) {}
				attempt(() => { throw undefined; });
			}
		`;
		const { context, runtime } = runInstrumented(source);
		vm.runInContext('run()', context);
		const caught = runtime.events.filter(([type]) => type === 'caught').map(([, , error]) => error);
		expect(caught).toEqual([[1], [2], [], [undefined]]);
	});

	it('follows generators', async () => {
		const source = `
			function g() {}
			function* inner() { yield g(); }
			function* generator() { try { g(yield); yield* inner(); yield 2; } finally { g(); } }
			function run() { const it = generator(); g(); it.next(); it.next(); it.next(); it.return(5); g(); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				g
				generator
				...generator
					g
					inner
						g
				...generator
					...inner
				...generator
				...generator
					g
				g
			`),
		);
	});

	it('separates async functions from the code that runs while they wait', async () => {
		const source = `
			function g() {}
			async function waits() {
				g();
				await null;
				g();
				try { await Promise.reject(); } catch { g(); }
			}
			async function run() { const promise = waits(); g(); await promise; }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				waits
					g
				g
			...waits
				g
			...waits
				(caught)
				g
			...run
			`),
		);
	});

	it('follows `for await` over an async generator', async () => {
		const source = `
			function g() {}
			async function* asyncGenerator() { yield g(); yield g(); }
			async function run() { for await (const x of asyncGenerator()) { g(); } g(); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				asyncGenerator
					g
			...run
				g
				...asyncGenerator
					g
			...run
				g
				...asyncGenerator
			...run
				g
			`),
		);
	});

	it('has the calls of code in a direct eval, which still sees local variables', () => {
		const source =
			'function g() {} function run(local) { return eval("const f = () => { g(); return local; }; f()"); }';
		const { context, runtime, functions } = runInstrumented(source);
		runtime.instrumentEval = (code) => {
			const dynamic = instrumentSource(code, 'eval', { baseId: functions.length });
			functions.push(...dynamic.functions);
			return dynamic.code;
		};
		expect(vm.runInContext('run(5)', context)).toBe(5);
		expect(drawTree(runtime, functions)).toBe(
			tree(`
			(script)
			run
				(eval)
					f
						g
			`),
		);
	});

	it('has the calls of an event handler', () => {
		const { context, runtime } = runInstrumented('0');
		runtime.events.length = 0;
		const { code, functions } = instrumentSource('if (event) return (() => event + 1)() // comment', 'handler');
		const handler = vm.runInContext(`(function onclick(event) {\n${code}\n})`, context);
		expect(handler(1)).toBe(2);
		expect(handler.toString()).toBe('function onclick(event) {\nif (event) return (() => event + 1)() // comment\n}');
		expect(drawTree(runtime, functions)).toBe('(handler)\n  (anonymous)');
	});

	it('notes return values before the exit', async () => {
		const source = `
			const g = (x) => x;
			function run() { try { return g(1) + 1; } finally { g(3); } }
		`;
		expect(await trace(source, { values: true })).toBe(
			tree(`
			(script)
			run
				g
					= 1
				= 2
				g
					= 3
			`),
		);
	});

	it.runIf(supportsUsing)('is the same when a body needs `using`', async () => {
		const source = `
			function g() {}
			function sync(h) { function h() { g(); } try { h(); return 1; } finally { g(); } }
			async function async(h) { function h() { g(); } await null; h(); }
			async function run() { sync(); await async(); g(); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				sync
					h
						g
					g
				async
			...async
				h
					g
			...run
				g
			`),
		);
	});

	it.runIf(supportsUsing)('nests the disposal of `using`', async () => {
		const source = `
			function g() {}
			function run() { using x = { [Symbol.dispose]() { g(); } }; return g(); }
		`;
		expect(await trace(source)).toBe(
			tree(`
			(script)
			run
				g
				[computed]
					g
			`),
		);
	});
});

describe('instrumented code', () => {
	/** The completion value of a script with and without instrumentation. */
	async function results(
		source: string,
		options: Partial<InstrumentOptions> = {},
	): Promise<[instrumented: unknown, original: unknown]> {
		const { completionValue } = runInstrumented(source, { ...options, kind: 'eval' });
		return [await completionValue, await vm.runInNewContext(source)];
	}

	it.each([false, true])('returns the same values if `values` is %s', async (values) => {
		// Minifiers write `return a, b` everywhere.
		const [instrumented, original] = await results(
			`(async () => {
				const sync = () => { return 1, 2; };
				const concise = () => (3, 4);
				const nested = (x) => { return x = [5, 6], x.push((7, 8)), x.length, x; };
				function shadowed(f) { ${supportsUsing ? 'function f() {}' : ''} return 9, 10; }
				async function waits() { return await 11, await 12; }
				function* generator() { return yield 13, 14; }
				async function* asyncGenerator() { try { return 15, Promise.resolve(16); } finally { await null; } }
				async function* waitingGenerator() { return await 17, yield 18, 19; }
				const all = async (iterator) => {
					const results = [];
					for (;;) { const { value, done } = await iterator.next(); results.push(value); if (done) return results.join(' '); }
				};
				return JSON.stringify([
					sync(), concise(), nested(), shadowed(), await waits(),
					await all(generator()), await all(asyncGenerator()), await all(waitingGenerator()),
				]);
			})()`,
			{ values },
		);
		expect(original).toBe('[2,4,[5,6,8],10,12,"13 14","16","18 19"]');
		expect(instrumented).toBe(original);
	});

	it('does not change the value of an assignment to a pattern that waits', async () => {
		const [instrumented, original] = await results(`(async () => {
			const list = [1, 2];
			let a;
			const b = [a = await 3] = list;
			const assign = async () => [a[await null]] = list;
			return [b === list, await assign() === list].join();
		})()`);
		expect(original).toBe('true,true');
		expect(instrumented).toBe(original);
	});

	it('does not change the order of microtasks', async () => {
		const [instrumented, original] = await results(`(async () => {
			const order = [];
			const log = (x) => order.push(x);
			const ticks = async () => { for (let i = 0; i < 30; i++) { await null; log(i); } };
			async function* inner() { yield 'inner'; return 'x'; }
			async function* generator() {
				try { yield 1; log(yield Promise.resolve(2)); yield* inner(); return Promise.resolve('returned'); }
				finally { await null; log('finally'); }
			}
			const loop = async () => { for await (const x of generator()) log('loop ' + x); log('end'); };
			const syncIterable = async () => { for await (const x of [Promise.resolve('a'), 'b']) log(x); };
			const manual = async () => { const it = generator(); log((await it.next()).value); log((await it.return('early')).value); };
			const rejection = async () => { try { await Promise.reject('rejected'); } catch (error) { log(error); } };
			const returnsPromise = async () => Promise.resolve('promise');
			await Promise.all([ticks(), loop(), syncIterable(), manual(), rejection(), returnsPromise().then(log)]);
			return order.join();
		})()`);
		expect(original).toContain('finally');
		expect(instrumented).toBe(original);
	});

	it('does not show the application that it takes part in iterations', async () => {
		const [instrumented, original] = await results(`(async () => {
			const order = [];
			const log = (x) => order.push(x);
			const ticks = async () => { for (let i = 0; i < 90; i++) { await null; log(i); } };
			// Notes everything that the engine does with an object, also with what it gets from it.
			const watch = (name, target) => new Proxy(target, new Proxy({}, {
				get: (_, trap) => (target, key, ...rest) => {
					// The hooks need the prototype to recognize promises. That's the only thing that shows.
					if (trap !== 'getPrototypeOf') log([name, trap, String(key)].join(' '));
					return Reflect[trap](target, key, ...rest);
				},
			}));
			const thenable = (name, value) => ({ get then() { log(name + ' get then'); return (resolve) => { log(name + ' then'); resolve(value); }; } });
			const ownConstructor = Object.defineProperty(Promise.resolve(1), 'constructor', { get() { log('constructor'); return Promise; } });
			class OtherPromise extends Promise { then(...callbacks) { log('other then'); return super.then(...callbacks); } }
			const list = () => [watch('value', { a: 1 }), thenable('thenable', { a: 2 }), ownConstructor, OtherPromise.resolve({ a: 3 }), 4];
			const iterator = (name, results) => watch(name, {
				i: 0,
				next() { return results[this.i++] ?? watch('last', { done: true }); },
				return() { return watch('closed', { done: true }); },
				throw() { return watch('thrown', { done: true }); },
			});
			const sync = (results) => watch('iterable', { [Symbol.iterator]: () => iterator('iterator', results) });
			const async = (results) => watch('async iterable', { [Symbol.asyncIterator]: () => iterator('async iterator', results) });
			const loop = async (list, end) => {
				try { for await (const { a } of list) { log('body ' + a); if (a === end) break; } } catch (error) { log(error.name); }
				log('after');
			};
			const delegate = async (generator, method) => {
				try { await generator.next(); await generator[method](7); await generator.next(); } catch (error) { log(String(error)); }
			};
			const wrapped = () => list().map((value) => watch('result', { value, done: false }));
			const steps = [
				() => loop(list()), () => loop(sync(wrapped())), () => loop(sync(wrapped()), 2), () => loop(sync(wrapped()), 3),
				() => loop(async(wrapped())), () => loop(async(wrapped()), 2), () => loop(async(list().map((value) => ({ value })))),
				() => loop(async(list())), () => loop(sync([new Proxy(Promise.resolve(), {}), 1])), () => loop([new Proxy(Promise.resolve(), {})]),
				() => loop([Promise.reject(new RangeError())]), () => loop(null), () => loop({}), () => loop(sync([1])),
			];
			// These wait before the browser goes on with the iteration, or ends it.
			const head = async (iterable) => { for (const { a = await 1 } of iterable) { log(a); if (a === 2) break; } };
			const pattern = async (iterable) => { const [a = await 1, b = await 2, ...rest] = iterable; log(rest.length); };
			const failing = async (iterable) => { try { const [a = await Promise.reject(1)] = iterable; } catch (error) { log(error.name ?? error); } };
			steps.push(
				() => head(sync(wrapped())), () => pattern(sync(wrapped())), () => pattern([]), () => pattern(sync([])),
				() => failing(sync([{}])), () => failing(null), () => failing({ [Symbol.iterator]: 1 }),
			);
			for (const method of ['next', 'return', 'throw']) {
				steps.push(() => delegate((function* () { yield* sync(wrapped()); })(), method));
				steps.push(() => delegate((async function* () { yield* sync(wrapped()); })(), method));
				steps.push(() => delegate((async function* () { yield* async(wrapped()); })(), method));
			}
			for (const step of steps) { log('step'); await Promise.all([ticks(), step()]); }
			Object.defineProperty(Promise.prototype, 'constructor', { get() { log('constructor of all'); return Promise; } });
			await loop([1, Promise.resolve({ a: 5 })]);
			await loop(async(list().map((value) => ({ value }))));
			return order.join('\\n');
		})()`);
		expect(original).toContain('body 3');
		expect(instrumented).toBe(original);
	});

	it('gives functions the same name, length and text', async () => {
		const [instrumented, original] = await results(`
			const a = (x, y = String(1), ...z) => x;
			class B { static c = () => {}; static d = class { static e = 1 }; static async *f(x) { yield x; } get g() { return 1; } }
			const functions = [a, B, B.c, B.d, B.f, Object.getOwnPropertyDescriptor(B.prototype, 'g').get, function () { 'use strict'; }];
			functions.map((f) => [f.name, f.length, f.toString()].join('|')).join('\\n');
		`);
		expect(original).toContain('async *f(x) { yield x; }');
		expect(instrumented).toBe(original);
	});

	it('keeps the completion value of an eval', async () => {
		for (const source of ['1; 2', '"use strict"; 3', 'var a = 1', 'if (true) { 4 } function f() {}', '5; ;']) {
			const [instrumented, original] = await results(source);
			expect(instrumented).toBe(original);
		}
	});

	it('keeps `this`, `arguments`, `new.target` and `super` in initializers', async () => {
		const [instrumented, original] = await results(`
			class A { name() { return 'A'; } }
			class B extends A {
				own = this.name() + super.name();
				constructor(x = [String(new.target.name), arguments.length].join()) { super(); this.x = x; }
				name() { return 'B'; }
			}
			JSON.stringify(new B());
		`);
		expect(original).toBe('{"own":"BA","x":"B,0"}');
		expect(instrumented).toBe(original);
	});

	it('keeps `arguments` tied to the parameters of sloppy functions', async () => {
		const [instrumented, original] = await results('(function (a) { arguments[0] = 2; return a; })(1)');
		expect(original).toBe(2);
		expect(instrumented).toBe(original);
	});

	it.runIf(supportsUsing)('keeps functions that share a name with a variable, a parameter or each other', async () => {
		const [instrumented, original] = await results(`
			function variable() { const before = typeof f; var f = 1; function f() {} return before + '+' + typeof f; }
			function parameter(f) { function f() {} return typeof f; }
			function twice() { function f() { return 1; } function f() { return 2; } return f(); }
			function nested() { { function f() { return 'inner'; } } function f() { return 'outer'; } return f(); }
			function evaluated() { eval('f = 1'); function f() {} return typeof f; }
			[variable(), parameter(1), twice(), nested(), evaluated()].join();
		`);
		expect(original).toBe('function+number,function,2,inner,number');
		expect(instrumented).toBe(original);
	});
});
