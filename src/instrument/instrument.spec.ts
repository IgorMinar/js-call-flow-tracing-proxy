import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HOOK_PREFIX } from '../runtime/protocol.ts';
import type { ScriptKind } from '../trace/types.ts';
import { instrument } from './instrument.ts';
import { toOriginalOffset } from './offsets.ts';
import { parseWithMeriyah } from './parse-meriyah.ts';
import { parseWithOxc } from './parse-oxc.ts';
import { instrumentSource } from './test-helpers.ts';

/** Instruments code without the calls for the script itself, which would only distract in most tests. */
function code(source: string, options = {}): string {
	return instrumentSource(source, 'function', options).code;
}

describe('instrument', () => {
	describe('function bodies', () => {
		it.each([
			[
				'a declaration',
				'function f(a) { g(a) }',
				'function f(a) {const __ft=__ftE(1);try{ g(a) }finally{__ftX(__ft)}}',
			],
			[
				'an expression',
				'x = function () { g() }',
				'x = function () {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}}',
			],
			[
				'a missing semicolon',
				'function f() {\n\tg()\n}',
				'function f() {const __ft=__ftE(1);try{\n\tg()\n}finally{__ftX(__ft)}}',
			],
			[
				'a comment at the end',
				'function f() { g() // x\n}',
				'function f() {const __ft=__ftE(1);try{ g() // x\n}finally{__ftX(__ft)}}',
			],
			['methods', 'x = { m() { g() } }', 'x = { m() {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}} }'],
			['getters', 'x = { get a() { g() } }', 'x = { get a() {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}} }'],
			['setters', 'x = { set a(v) { g() } }', 'x = { set a(v) {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}} }'],
			[
				'derived constructors',
				'class A extends B { constructor() { super() } }',
				'class A extends B { constructor() {const __ft=__ftE(1);try{ super() }finally{__ftX(__ft)}} }',
			],
			[
				'private methods',
				'class A { #m() { g() } }',
				'class A { #m() {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}} }',
			],
			[
				'static blocks',
				'class A { static /* { */ { g() } }',
				'class A { static /* { */ {const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}} }',
			],
			['an empty body', 'function f() {}', 'function f() {__ftN(1);}'],
			['a body with only a comment', 'function f() { /* x */ }', 'function f() {__ftN(1); /* x */ }'],
			['an empty static block', 'class A { static {} }', 'class A { static {__ftN(1);} }'],
			['an empty async function', 'async () => {}', 'async () => {__ftN(1);}'],
			[
				'a nested function',
				'function f() { return function () {} }',
				'function f() {const __ft=__ftE(1);try{ return function () {__ftN(2);} }finally{__ftX(__ft)}}',
			],
		])('wraps %s', (_, source, expected) => {
			expect(code(source)).toBe(expected);
		});

		it('keeps directives first', () => {
			expect(code('function f() { "use strict"; g() }')).toBe(
				'function f() { "use strict";;const __ft=__ftE(1);try{ g() }finally{__ftX(__ft)}}',
			);
			expect(code("function f() { 'use strict'\n'use x'\ng() }")).toBe(
				"function f() { 'use strict'\n'use x';const __ft=__ftE(1);try{\ng() }finally{__ftX(__ft)}}",
			);
			expect(code('function f() { "use strict" }')).toBe('function f() { "use strict";__ftN(1); }');
		});

		it('does not take a string in parentheses for a directive', () => {
			expect(code('function f() { ("use strict"); g() }')).toMatch(/^function f\(\) \{const __ft/);
		});
	});

	describe('arrow functions with an expression', () => {
		it.each([
			['x => x + 1', 'x => {let __ft=__ftE(1);try{return x + 1}finally{__ftX(__ft);}}'],
			['() => ({ a: 1 })', '() => {let __ft=__ftE(1);try{return ({ a: 1 })}finally{__ftX(__ft);}}'],
			[
				'a => b => a',
				'a => {let __ft=__ftE(1);try{return b => {let __ft=__ftE(2);try{return a}finally{__ftX(__ft);}}}finally{__ftX(__ft);}}',
			],
			['class A { m = () => g() }', 'class A { m = () => {let __ft=__ftE(1);try{return g()}finally{__ftX(__ft);}} }'],
			['x => // y\n\tx', 'x => // y\n\t{let __ft=__ftE(1);try{return x}finally{__ftX(__ft);}}'],
			[
				'async x => await x',
				'async x => {let __ft=__ftA(1);try{return __ftR(__ft,await __ftY(__ft,x,__ft))}finally{__ftX(__ft);}}',
			],
		])('gives %j a body', (source, expected) => {
			expect(code(source)).toBe(expected);
		});
	});

	describe('await and yield', () => {
		const inAsync = (body: string) =>
			code(`async () => { ${body} }`).slice(
				'async () => {const __ft=__ftA(1);try{ '.length,
				-' }finally{__ftX(__ft)}}'.length,
			);
		const inGenerator = (body: string) =>
			code(`function* f() { ${body} }`).slice(
				'function* f() {const __ft=__ftA(1);try{ '.length,
				-' }finally{__ftX(__ft)}}'.length,
			);

		it('leaves and re-enters the function around them', () => {
			expect(inAsync('await x')).toBe('__ftR(__ft,await __ftY(__ft,x,__ft))');
			expect(inGenerator('yield x')).toBe('__ftR(__ft,yield __ftY(__ft,x,__ft))');
			expect(inGenerator('yield* x')).toBe('__ftR(__ft,yield* __ftD(__ft,x,__ft))');
			expect(inAsync('await (await x)')).toBe(
				'__ftR(__ft,await __ftY(__ft,(__ftR(__ft,await __ftY(__ft,x,__ft))),__ft))',
			);
		});

		it('keeps a `yield` without an operand apart from `yield void 0`', () => {
			expect(inGenerator('yield')).toBe('__ftR(__ft,yield/*__ft*/__ftY(__ft,void __ft,__ft))');
			expect(inGenerator('yield void 0')).toBe('__ftR(__ft,yield __ftY(__ft,void 0,__ft))');
			expect(inGenerator('x = [yield, yield]')).toBe(
				'x = [__ftR(__ft,yield/*__ft*/__ftY(__ft,void __ft,__ft)), __ftR(__ft,yield/*__ft*/__ftY(__ft,void __ft,__ft))]',
			);
		});

		it('separates a keyword from the hook after it', () => {
			expect(inGenerator('yield/re/')).toBe('__ftR(__ft,yield/*__ft*/__ftY(__ft,/re/,__ft))');
			expect(inAsync('await[x]')).toBe('__ftR(__ft,await/*__ft*/__ftY(__ft,[x],__ft))');
			expect(inGenerator('yield/**/x')).toBe('__ftR(__ft,yield/**/__ftY(__ft,x,__ft))');
			expect(code('() => { return"x" }', { values: true })).toContain('return/*__ft*/__ftP(__ft,"x",__ftP)');
		});

		it.each([
			['function* f() { yield\n(a) }', '__ftY(__ft,void __ft,__ft))/*__ft*/;\n(a)'],
			['function* f() { yield\n// b\n[a] }', '__ftY(__ft,void __ft,__ft))/*__ft*/;\n// b\n[a]'],
			['function* f() { yield () => {}\n+a }', ',__ft))/*__ft*/;\n+a'],
			['function* f() { const a = yield\n(b) }', '__ftY(__ft,void __ft,__ft))/*__ft*/;\n(b)'],
			['function* f() { throw yield\n`a` }', '__ftY(__ft,void __ft,__ft))/*__ft*/;\n`a`'],
			['async function* f() { return a++\n(b) }', 'a++,__ftY)/*__ft*/;\n(b)'],
			['class A { a = b ? c() : () => {}\n["d"]() {} }', ';;}})()/*__ft*/;\n["d"]'],
		])('keeps the end of the statement in %j', (source, expected) => {
			expect(code(source)).toContain(expected);
		});

		it('rejects a tree in which `meriyah` misread the end of a statement', () => {
			const source = 'async () => { if (a) await a++\n(b) }';
			const options = { kind: 'function', baseId: 0 } as const;
			expect(instrument(source, parseWithOxc(source, 'function'), options).code).toContain(',__ft))/*__ft*/;\n(b)');
			expect(() => instrument(source, parseWithMeriyah(source, 'function'), options)).toThrow('misread');
		});

		it('only adds a semicolon where the next line could continue the statement', () => {
			for (const source of [
				'async () => { await a }',
				'async () => { await a; }',
				'async () => { await a\n}',
				'async () => { for (const a = await b\n;;) {} }',
				'async () => { for (var a = await b\nin c) {} }',
				'async () => { a\n(b) }',
			]) {
				expect(code(source)).not.toContain('/*__ft*/;');
			}
		});

		it('leaves an async generator while `return` waits for its operand', () => {
			expect(code('async function* f() { return x }')).toBe(
				'async function* f() {const __ft=__ftA(1);try{ return __ftY(__ft,x,__ftY) }finally{__ftX(__ft)}}',
			);
		});

		it('wraps the iterable and the body of `for await`', () => {
			expect(inAsync('for await (const x of y) g(x)')).toBe(
				'{/*__ft*/try{for await (const x of __ftW(__ft,y,__ftW)) {/*__ft*/__ftC(__ft);g(x)/*__ft*/}}finally{__ftC(__ft);/*__ft*/}}',
			);
			expect(inAsync('for await(x of[1]){}')).toBe(
				'{/*__ft*/try{for await(x of/*__ft*/__ftW(__ft,[1],__ftW)){/*__ft*/__ftC(__ft);{}/*__ft*/}}finally{__ftC(__ft);/*__ft*/}}',
			);
		});

		it('keeps the labels of `for await` inside the wrapper', () => {
			expect(inAsync('a: b: for await (x of y) continue a')).toBe(
				'{/*__ft*/try{a: b: for await (x of __ftW(__ft,y,__ftW)) {/*__ft*/__ftC(__ft);continue a/*__ft*/}}finally{__ftC(__ft);/*__ft*/}}',
			);
		});

		it('repairs the stack after the body of a loop, but only if it can wait', () => {
			expect(inAsync('for (x of y) await x\ng()')).toBe(
				'for (x of y) {/*__ft*/try{__ftR(__ft,await __ftY(__ft,x,__ft))/*__ft*/;}finally{__ftC(__ft);/*__ft*/}}\ng()',
			);
			expect(inAsync('for (x of y) async () => await x')).not.toContain('/*__ft*/try{');
		});

		it('wraps an iterable if the function can wait before it closes the iterator', () => {
			expect(inAsync('for (const [x = await 1] of y) g()')).toBe(
				'for (const [x = __ftR(__ft,await __ftY(__ft,1,__ft))] of __ftO(__ft,y,__ftO)) g()',
			);
			expect(inAsync('const [x = await 1] = y')).toBe(
				'const [x = __ftR(__ft,await __ftY(__ft,1,__ft))] = __ftO(__ft,y,__ftO)',
			);
			expect(inAsync('[x[await 1]] = y')).toBe('[x[__ftR(__ft,await __ftY(__ft,1,__ft))]] = __ftO(__ft,y,__ftO)');
			expect(inAsync('(f(), [x[await 1]] = y), f()')).toContain('= __ftO(__ft,y,__ftO)');
			expect(inAsync('z = [x[await 1]] = y')).not.toContain('__ftO');
			expect(inAsync('const [x = 1] = await y; for (const { z = 1 } of y) g()')).not.toContain('__ftO');
		});

		it('repairs the stack after `await using`', () => {
			expect(inAsync('{ await using x = y } g()')).toBe(
				'{/*__ft*/try{{ await using x = y;using __ftd=__ftUY(__ft); }}finally{__ftC(__ft);/*__ft*/}} g()',
			);
			expect(inAsync('a: for (await using x of y) continue a')).toBe(
				'{/*__ft*/try{a: for (await using x of __ftO(__ft,y,__ftO)) {/*__ft*/__ftC(__ft);;using __ftd=__ftUY(__ft);continue a/*__ft*/}}finally{__ftC(__ft);/*__ft*/}}',
			);
		});

		it('repairs the stack before the end of a block with `using`', () => {
			expect(inAsync('{ using x = y; g() }')).toBe('{ using x = y;;using __ftd=__ftUC(__ft); g() }');
			expect(code('() => { using x = y }')).not.toContain('__ftUC');
		});

		it("doesn't put a block into a `catch` block, where it could declare the parameter again", () => {
			expect(inAsync('try {} catch (e) { await using x = y }')).toBe(
				'{/*__ft*/try{try {} catch (e) {__ftK(__ft,e); await using x = y;using __ftd=__ftUY(__ft); }}finally{__ftC(__ft);/*__ft*/}}',
			);
		});
	});

	describe('try', () => {
		it('repairs the stack in `catch`, and notes it, also when the block is empty', () => {
			expect(code('() => { try { f() } catch (e) {} }')).toBe(
				'() => {const __ft=__ftE(1);try{ try { f() } catch (e) {__ftK(__ft,e);} }finally{__ftX(__ft)}}',
			);
		});

		it('gives the error a name if the code has none', () => {
			expect(code('() => { try { f() } catch { g() } }')).toContain('catch (__fte){__ftK(__ft,__fte); g() }');
			expect(code('() => { try { f() } catch ({ message }) {} }')).toContain('catch ({ message }) {__ftK(__ft);}');
			expect(code('() => { try { f() } catch (\\u0065) {} }')).toContain('{__ftK(__ft);}');
		});

		it('repairs the stack in `finally` only where the function can be suspended', () => {
			expect(code('() => { try { f() } finally { g() } }')).not.toContain('__ftC');
			expect(code('async () => { try { f() } finally { g() } }')).toContain('finally {__ftC(__ft); g() }');
			expect(code('function* f() { try { f() } finally { g() } }')).toContain('finally {__ftC(__ft); g() }');
		});
	});

	describe('initializers', () => {
		const wrapped = (id: number, expression: string) =>
			`(()=>{var __ft=__ftE(${id});try{return ${expression}}finally{__ftX(__ft);;}})()`;

		it('wraps class fields that call something', () => {
			expect(code('class A { a = f(); static b = new B; #c = f`x`; [d] = import("x") }')).toBe(
				`class A { a = ${wrapped(1, 'f()')}; static b = ${wrapped(2, 'new B')}; #c = ${wrapped(3, 'f`x`')}; [d] = ${wrapped(4, 'import(__ftI(0,"x",__ftI))')} }`,
			);
		});

		it('wraps default values of parameters, however deep they are', () => {
			expect(code('function f(a = g(), { b: [c = h()] = [] }, ...[d = i()]) {}')).toBe(
				`function f(a = ${wrapped(2, 'g()')}, { b: [c = ${wrapped(3, 'h()')}] = [] }, ...[d = ${wrapped(4, 'i()')}]) {__ftN(1);}`,
			);
		});

		it.each([
			['has no call', 'class A { a = 1 + b.c }'],
			['only creates a function that calls something', 'class A { a = [function () {}] }'],
			['is a class that gets its name from the field', 'class A { a = class { static b = 1 } }'],
		])('leaves an initializer alone that %s', (_, source) => {
			expect(code(source)).not.toContain('=>');
		});

		it('does not hide a direct eval in another function', () => {
			expect(code('class A { a = eval(b) }')).toBe('class A { a = eval(__ftV(eval,b,__ftV)) }');
		});
	});

	describe('eval', () => {
		it('passes the code through a hook', () => {
			expect(code('eval(x, y)')).toBe('eval(__ftV(eval,x,__ftV), y)');
			expect(code('(eval)(x)')).toBe('(eval)(__ftV(eval,x,__ftV))');
		});

		it('replaces `eval` where its value is read, because another name can call it', () => {
			const name = '__ftQ(0,eval,__ftQ)';
			expect(code('eval?.(x)')).toBe(`${name}?.(x)`);
			expect(code('(0, eval)(x)')).toBe(`(0, ${name})(x)`);
			expect(code('const run = eval; eval.call(null, x); f(eval)')).toBe(
				`const run = ${name}; ${name}.call(null, x); f(${name})`,
			);
			expect(code('[eval, { eval: eval }, `${eval}`]')).toBe(`[${name}, { eval: ${name} }, \`\${${name}}\`]`);
			expect(code('window.eval(x)')).toBe('__ftG(0,window,__ftG).eval(x)');
			expect(code('a.b["eval"].call(x)')).toBe('__ftG(0,a.b,__ftG)["eval"].call(x)');
			expect(code('for (const f of [eval]) f(x)')).toBe(`for (const f of [${name}]) f(x)`);
		});

		it.each([
			'eval = f; eval++; [eval, ...eval] = []; ({ eval, eval: eval } = {}); for (eval of []);',
			'window.eval = f; delete window.eval; new window.eval(x); new eval(x); ({ a: window.eval } = {});',
			'var eval = f; (eval) => 1; ({ eval() {} }); class A { eval = 1; #eval; b() { return this.#eval } }',
			'eval: for (;;) break eval',
			'({ eval })',
		])('does not touch other uses of the name: %s', (source) => {
			expect(code(source)).not.toMatch(/__ft[QG]/);
		});

		it('leaves `eval` in an optional chain, which could end before it', () => {
			expect(code('a?.b.eval(x)')).toBe('a?.b.eval(x)');
			expect(code('a?.eval(x)')).toBe('__ftG(0,a,__ftG)?.eval(x)');
		});

		it('leaves other calls alone', () => {
			for (const source of ['eval()', 'eval(...x)', 'window.evaluate(x)', 'evaluate?.(x)']) {
				expect(code(source)).toBe(source);
			}
		});
	});

	it('passes the URL of `import()` through a hook', () => {
		expect(code('import(x, y)')).toBe('import(__ftI(0,x,__ftI), y)');
	});

	it('warns about static imports of code that is in a URL', () => {
		const source = `import a from 'data:text/javascript,1'; export * from " blob:x"; import json from 'data:application/json,1' with { type: 'json' };`;
		expect(instrumentSource(source, 'module').warnings).toEqual([
			"The module that it imports from a data: URL isn't recorded.",
			"The module that it imports from a blob: URL isn't recorded.",
		]);
		expect(instrumentSource(`import './data.js'; export const x = 'data:';`, 'module').warnings).toEqual([]);
	});

	describe('`with`', () => {
		it('leaves its body alone, because the names of the hooks can mean something else in there', () => {
			const source = 'with (f()) { g(() => 1); await (function () { eval("2") })(); }';
			const { code, functions, warnings } = instrumentSource(`async () => {${source}}`, 'function');
			expect(code).toBe(`async () => {const __ft=__ftA(1);try{${source}}finally{__ftX(__ft)}}`);
			expect(functions).toHaveLength(2);
			expect(warnings).toEqual(["The functions inside of its `with` statements aren't recorded."]);
		});

		it('only warns about bodies that define something', () => {
			expect(instrumentSource('with (a) b(c)').warnings).toEqual([]);
			expect(instrumentSource('with (a) eval(c)').warnings).toHaveLength(1);
		});

		it('keeps the scope of its declarations', () => {
			expect(code('() => { with (a) { var f = 1 } function f() {} }')).toContain('using __ft');
			expect(code('() => { with (a) { eval(b) } function f() {} }')).toContain('using __ft');
		});
	});

	describe('bodies that need the scope of a function', () => {
		it.each([
			['a function shares a name with a variable', 'function f() { var g; function g() {} }'],
			['a function shares a name with a variable in a block', 'function f() { { var g } function g() {} }'],
			['a function shares a name with a function in a block', 'function f() { { function g() {} } function g() {} }'],
			['a function shares a name with a parameter', 'function f(g) { function g() {} }'],
			['a function shares a name with a destructured parameter', 'function f({ a: [g = 1] }) { function g() {} }'],
			['a function is declared twice', 'function f() { function g() {} function g() {} }'],
			['a function has a label', 'function f() { a: function g() {} }'],
			['a direct eval can see a function', 'function f() { function g() {} eval(x) }'],
			['a direct eval in a parameter can see a function', 'function f(a = eval(x)) { function g() {} }'],
		])('uses `using` when %s', (_, source) => {
			const result = code(source);
			expect(result).toContain('{using __ft=__ftU(1);');
			expect(result).not.toContain('try{');
		});

		it('uses the variant for async functions and generators', () => {
			expect(code('async function f(g) { function g() {} }')).toContain('{using __ft=__ftUA(1);');
			expect(code('function* f(g) { function g() {} }')).toContain('{using __ft=__ftUA(1);');
		});

		it('keeps `let` from redeclaring a parameter, which `try` would allow', () => {
			const source = 'function f(a) { let a }';
			// The other parser already rejects it.
			expect(() => parseWithMeriyah(source, 'script')).toThrow(SyntaxError);
			const program = parseWithMeriyah('function f(a) { let b }', 'script');
			program.body[0].body.body[0].declarations[0].id.name = 'a';
			const { code } = instrument(source, program, { kind: 'function', baseId: 0 });
			expect(code).toBe('function f(a) {using __ft=__ftU(1); let a }');
			expect(() => new Script(code)).toThrow(SyntaxError);
		});

		it('does not use the token, which is an object there', () => {
			const source = 'function f(g) { function g() {} try { g() } catch { return 1 } }';
			const result = code(source, { values: true });
			expect(result).toBe(
				'function f(g) {using __ft=__ftU(1); function g() {__ftN(2);} try { g() } catch { return 1 } }',
			);
		});

		it('uses `try` when the names only look alike', () => {
			for (const source of [
				'function f() { function g() { var g } }',
				'function f() { function g() {} x.g = 1; ({ g: 1 }) }',
				'function f() { var a; function g(a) {} }',
				'function f() { eval(x) }',
			]) {
				expect(code(source)).toContain('{const __ft=__ftE(1);try{');
			}
		});
	});

	describe('scripts', () => {
		it('marks the start and the end of a script without declaring anything', () => {
			expect(instrumentSource('var a = 1;', 'script', { baseId: 7 }).code).toBe(
				'__ftS(7);var a = 1;;/*__ft*/__ftZ(7);',
			);
		});

		it('wraps a module without `try`, because imports and exports are only allowed at the top level', () => {
			expect(instrumentSource('import "a"; export { b }; let b', 'module').code).toBe(
				'const __ft=__ftE(0);/*__ft*/import "a"; export { b }; let b;/*__ft*/__ftX(__ft);',
			);
		});

		it('lets a module with top-level `await` leave the stack', () => {
			expect(instrumentSource('await a', 'module').code).toBe(
				'const __ft=__ftA(0);/*__ft*/__ftR(__ft,await __ftY(__ft,a,__ft));/*__ft*/__ftX(__ft);',
			);
			expect(instrumentSource('for await (a of b);', 'module').code).toMatch(/^const __ft=__ftA\(0\);/);
			// This `await` belongs to another function.
			expect(instrumentSource('async () => { await a }', 'module').code).toMatch(/^const __ft=__ftE\(0\);/);
		});

		it('adds only declarations to the code of an eval, so that it keeps its completion value', () => {
			expect(instrumentSource('1 + 1', 'eval').code).toBe(
				'const __ft=__ftE(0);/*__ft*/1 + 1\n;const __ftz=__ftX(__ft);',
			);
		});

		it('treats a handler as the body of a function', () => {
			expect(instrumentSource('return go(this) // x', 'handler').code).toBe(
				'const __ft=__ftE(0,null,arguments[0]);try{return go(this) // x\n}finally{__ftX(__ft);/*__ft*/}',
			);
			expect(instrumentSource('function event() {}', 'handler').code).toMatch(
				/^using __ft=__ftU\(0,null,arguments\[0\]\);/,
			);
		});

		it('keeps things that only work at the start of a line or a file', () => {
			expect(instrumentSource('#!/usr/bin/env node\nf()').code).toBe(
				'#!/usr/bin/env node\n__ftS(0);f();/*__ft*/__ftZ(0);',
			);
			expect(instrumentSource('--> comment\nf()').code).toBe('--> comment\n__ftS(0);f();/*__ft*/__ftZ(0);');
			expect(instrumentSource('<!-- comment\nf()\n--> comment').code).toBe(
				'<!-- comment\n__ftS(0);f()\n--> comment\n;__ftZ(0);',
			);
			expect(instrumentSource('"use strict"\n--> comment\nf()').code).toBe(
				'"use strict";__ftS(0);\n--> comment\nf();/*__ft*/__ftZ(0);',
			);
			expect(instrumentSource('class A { static <!-- {\n--> {\n{ f() } }').code).toContain(
				'static <!-- {\n--> {\n{const __ft=__ftE(1);try{ f() }finally{__ftX(__ft)}}',
			);
		});

		it('keeps the number of lines, unless the last one has a comment', () => {
			const lines = (source: string, kind: ScriptKind) => instrumentSource(source, kind).code.split('\n').length;
			for (const kind of ['script', 'module'] as const) {
				expect(lines('\nf()\n', kind)).toBe(3);
				expect(lines('f() // x', kind)).toBe(2);
			}
		});

		it('does not change scripts without statements', () => {
			for (const kind of ['script', 'module', 'eval', 'handler'] as const) {
				for (const source of ['', ' ', '// x', '"use strict"']) {
					expect(instrumentSource(source, kind).code).toBe(source);
				}
			}
		});
	});

	describe('with the `values` option', () => {
		const values = true;

		it('notes returned expressions, and leaves the exit in `finally`', () => {
			expect(code('function f() { if (a) return; return a, b }', { values })).toBe(
				'function f() {const __ft=__ftE(1);try{ if (a) return; return __ftP(__ft,(/*__ft*/a, b/*__ft*/),__ftP) }finally{__ftX(__ft)}}',
			);
		});

		it('notes the value of an arrow function with an expression', () => {
			expect(code('() => ({})', { values })).toBe(
				'() => {let __ft=__ftE(1);try{return __ftP(__ft,({}),__ftP)}finally{__ftX(__ft);}}',
			);
		});

		it('notes the operand of `return` in an async generator before it waits for it', () => {
			expect(code('async function* f() { return a }', { values })).toContain(
				'return __ftY(__ft,__ftP(__ft,a,__ftP),__ftY)',
			);
			expect(code('async function* f() { return a, b }')).toContain('return __ftY(__ft,(/*__ft*/a, b/*__ft*/),__ftY)');
		});
	});

	it('numbers functions from `baseId`', () => {
		const { code, functions } = instrumentSource('() => 1; () => 2', 'script', { baseId: 40 });
		expect(code.match(/\(\d+\)/g)).toEqual(['(40)', '(41)', '(42)', '(40)']);
		expect(functions.map(({ index }) => index)).toEqual([0, 1, 2]);
	});

	it('only uses names with the reserved prefix', () => {
		const source = 'async function* f(a = g()) { try { for await (x of y) yield eval(z) } catch { return 1 } }';
		const { code } = instrumentSource(source, 'module', { values: true });
		const names = code.match(/[\w$]+/g)!.filter((name) => !source.includes(name));
		for (const name of new Set(names)) {
			expect(name).toMatch(new RegExp(`^(${HOOK_PREFIX}\\w*|const|let|var|void|finally|\\d+)$`));
		}
	});

	it('refuses code that already has trace calls', () => {
		const { code } = instrumentSource('f()');
		expect(() => instrumentSource(code)).toThrow('The script already contains trace calls');
	});

	it('refuses a script if the text after it would complete a tag', () => {
		for (const source of ['f() //</script', 'f() /*<!--*/ //<SCRIPT']) {
			expect(() => instrumentSource(source)).toThrow('The script ends with the start of a tag');
			expect(() => instrumentSource(source, 'handler')).not.toThrow();
		}
		expect(() => instrumentSource('f() //</script\n')).not.toThrow();
	});

	it('refuses syntax that it does not know', () => {
		const program = parseWithMeriyah('f()', 'script');
		program.body[0].expression.type = 'FutureExpression';
		expect(() => instrument('f()', program, { kind: 'script', baseId: 0 })).toThrow(
			'Unsupported syntax: FutureExpression',
		);
	});
});

describe('toOriginalOffset', () => {
	it('maps every character of the original code back to its place', () => {
		const source = '#!x\nasync () => { for await (a of b) c(yield1, await d) }; class E { f = g() }';
		const { code, offsets } = instrumentSource(source);
		let original = '';
		let lastOffset = 0;
		for (let offset = 0; offset <= code.length; offset++) {
			const originalOffset = toOriginalOffset(offsets, offset);
			expect(originalOffset).toBeGreaterThanOrEqual(lastOffset);
			// The last offset that maps to a character is the character itself. The ones before it are inserted text.
			if (originalOffset > lastOffset) original += code[offset - 1];
			lastOffset = originalOffset;
		}
		expect(original).toBe(source);
	});

	it('changes nothing in code without insertions', () => {
		expect(toOriginalOffset({ positions: [], inserted: [] }, 5)).toBe(5);
	});
});
