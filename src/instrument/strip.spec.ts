import { inspect } from 'node:util';
import { runInNewContext, Script } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ScriptKind } from '../trace/types.ts';
import { PROLOGUES, TEXTS, withId, withName } from './insertions.ts';
import { isInstrumented, strip } from './strip.ts';
import { instrumentSource } from './test-helpers.ts';

describe('strip', () => {
	it('removes each text that the instrumenter can insert', () => {
		for (const text of [...Object.values(PROLOGUES), ...Object.values(TEXTS)]) {
			expect(strip(`a${withName(withId(text, 123), '$error1')}b`)).toBe('ab');
		}
	});

	// `instrumentSource()` checks that strip() returns the original.
	it.each<[string, ScriptKind]>([
		['try { a() } catch {}', 'module'],
		['try { a() } catch {}', 'eval'],
		['try { return a() } catch {}', 'handler'],
		[';a()', 'module'],
		[';;a()', 'eval'],
		['"use strict";;a()', 'script'],
		['() => { "use strict";;a() }', 'script'],
		['function* f() { yield/**/a; yield void 0; yield }', 'script'],
		['async () => { (await a) }', 'script'],
		['async () => { f(await a) }', 'script'],
		['() => () => () => { return () => {} }', 'script'],
		['a()\n;', 'script'],
		['a()\n;', 'module'],
		['a()\n;', 'handler'],
	])('tells the original code of %j apart from inserted text', (source, kind) => {
		instrumentSource(source, kind);
		instrumentSource(source, kind, { values: true });
	});

	it('works on the text of a single function', () => {
		const source = 'x => { try { return [...(function* () { yield/x/ })()] } catch {} }';
		const { code } = instrumentSource(source);
		expect(strip(code.slice(code.indexOf('x =>'), code.lastIndexOf('}') + 1))).toBe(source);
	});

	it('does not touch other code', () => {
		const source = 'x = "const t = 1; try { } finally { }"; /**/';
		expect(strip(source)).toBe(source);
	});

	it('does not depend on methods that the application can replace', () => {
		const { code } = instrumentSource('() => { a() }');
		// oxlint-disable-next-line typescript/unbound-method -- only put back
		const { exec, test } = RegExp.prototype;
		// oxlint-disable-next-line typescript/unbound-method -- only put back
		const { slice } = String.prototype;
		let original: string;
		let instrumented: boolean;
		try {
			RegExp.prototype.exec = () => null;
			RegExp.prototype.test = () => false;
			String.prototype.slice = () => 'replaced';
			original = strip(code);
			instrumented = isInstrumented(code);
		} finally {
			RegExp.prototype.exec = exec;
			RegExp.prototype.test = test;
			String.prototype.slice = slice;
		}
		expect(original).toBe('() => { a() }');
		expect(instrumented).toBe(true);
	});

	it('undoes the instrumentation of random programs, which keep their meaning', () => {
		fc.assert(
			fc.property(program, fc.boolean(), (source, values) => {
				fc.pre(isValid(source));
				const { code } = instrumentSource(source, 'eval', { values });
				expect(evaluate(code)).toBe(evaluate(source));
			}),
			{ numRuns: 500, seed: 1 },
		);
	});
});

describe('isInstrumented', () => {
	it('recognizes the code of all kinds of scripts', () => {
		for (const kind of ['script', 'module', 'eval', 'handler'] as const) {
			expect(isInstrumented(instrumentSource('a()', kind).code)).toBe(true);
		}
	});

	it('knows every name that the inserted texts use', () => {
		const texts = [...Object.values(PROLOGUES), ...Object.values(TEXTS)].join(' ');
		for (const [name] of texts.matchAll(/\b__ft\w*/g)) expect(isInstrumented(name), name).toBe(true);
	});

	it('ignores names that only start in the same way', () => {
		expect(isInstrumented('a.__ft_ = __fts; b__ft()')).toBe(false);
	});
});

function isValid(source: string): boolean {
	try {
		new Script(source);
		return true;
	} catch {
		return false;
	}
}

/** Returns the completion value of a program, or the type of the error that it throws. */
function evaluate(source: string): string {
	try {
		return inspect(runInNewContext(`${HOOKS}; eval(source)`, { source }), { depth: Infinity });
	} catch (error) {
		return (error as Error).name;
	}
}

/** Hooks that record nothing. */
const HOOKS = `
	for (const name of ['E', 'X', 'N', 'Y', 'R', 'C', 'K', 'P', 'Q', 'G', 'I']) globalThis['__ft' + name] = (first, second) => name === 'E' ? 0 : second;
	globalThis.__ftA = globalThis.__ftE;
	globalThis.__ftV = (_, code) => code;
`;

/** Programs without side effects that end quickly, from expressions and statements where insertions meet. */
const program: fc.Arbitrary<string> = fc.letrec<{ expression: string; statement: string; body: string }>((tie) => {
	const expression = tie('expression');
	const statement = tie('statement');
	const body = tie('body');
	const combine = (template: (...parts: string[]) => string, ...parts: fc.Arbitrary<string>[]) =>
		fc.tuple(...parts).map((values) => template(...values));
	const space = fc.constantFrom('', ' ', '\n', '/**/');
	const end = fc.constantFrom(';', '\n', ' ;;');
	return {
		expression: fc.oneof(
			{ depthSize: 'small', withCrossShrink: true },
			fc.constantFrom('1', '"a"', '/x/.source', '[2]', '`b`', '(3)', 'void 0'),
			combine((a, b) => `[${a}, ${b}]`, expression, expression),
			combine((a, b) => `(() => ${a}${b})()`, expression, space),
			combine((a, b) => `(${a} => ({ a: ${a}, b: ${b} }))(4)`, fc.constantFrom('x', 'y'), expression),
			combine((a) => `(function () {${a}})()`, body),
			combine((a) => `(() => {${a}})()`, body),
			combine((a, b) => `((a = String(${a})) => a${b})()`, expression, space),
			combine((a, b) => `[...(function* () { yield${a}(${b}); yield; yield })()]`, space, expression),
			combine((a) => `new class { a = String(${a}); get b() { return this.a } }().b`, expression),
			combine((a) => `eval('5', ${a})`, expression),
			combine((a) => `[...(function* () { yield\n${a} })()]`, fc.constantFrom('(1)', '[1]', '`1`', '+1', '/1/')),
		),
		statement: fc.oneof(
			{ depthSize: 'small', withCrossShrink: true },
			combine((a, b) => `return${a}(${b});`, space, expression),
			combine((a, b, c) => `return${a}(${b}), ${c};`, space, expression, expression),
			combine((a, b) => `var z = ${a}${b}`, expression, end),
			combine((a) => `try { throw 1 } catch {${a}}`, body),
			combine((a, b) => `try {${a}} finally { ${b} }`, body, expression),
			combine((a, b) => `if (${a}) {${b}}`, expression, body),
			combine((a) => `${a}\n`, expression),
			// The next line starts with something that could continue this one.
			fc.constantFrom('(z);', '[z];', '`z`;', '+z;', '/z/g;'),
			fc.constantFrom(';', '{}', '// x\n'),
		),
		body: combine(
			(directive, statements) => directive + statements,
			fc.constantFrom('', '', '"use strict";', "'use strict'\n"),
			fc.array(statement, { maxLength: 3 }).map((statements) => statements.join('')),
		),
	};
}).expression;
