import { describe, expect, it } from 'vitest';
import type { ScriptKind } from '../trace/types.ts';
import { instrumentSource, runInstrumented } from './test-helpers.ts';

/** Marks what these hooks get with `‹›`, or `«»` for the last one, and leaves out everything else that was inserted. */
function mark(source: string, kind: ScriptKind = 'function', hooks = ['__ftT']): string {
	const hashes = instrumentSource(source, kind).functions.map(({ textHash }) => textHash);
	const { code } = instrumentSource(source, kind, { focus: hashes });
	return code
		.replaceAll(/__ftTC\(__ft\);|\(__ftTC\(__ft\),|\/\*__ftTC\*\/\)/g, '')
		.replaceAll(/(__ft[TLM])\(\d+,/g, (_, hook: string) => (hooks.includes(hook) ? (hook === '__ftM' ? '«' : '‹') : ''))
		.replaceAll(/,(__ft[TLM])\)/g, (_, hook: string) => (hooks.includes(hook) ? (hook === '__ftM' ? '»' : '›') : ''))
		.replaceAll(/const __ft=__ftE\(\d+\);try\{|\}finally\{__ftX\(__ft\)\}|\/\*__ft\*\//g, '');
}

describe('The focus option', () => {
	it.each([
		['variables and properties', '() => { a = b.c.d }', '() => { a = ‹‹‹b›.c›.d› }'],
		['what a call gets and returns', '() => { a.b(c, ...d) }', '() => { ‹‹a›.b(‹c›, ...‹d›)› }'],
		['the caller of a function without an object', '() => { f(x)(y) }', '() => { ‹‹f(‹x›)›(‹y›)› }'],
		['conditions', '() => { if (!a && b > 1) c }', '() => { if (‹!‹a› && ‹‹b› > 1››) ‹c› }'],
		['constructors', '() => { new a.B(c) }', '() => { ‹new a.B(‹c›)› }'],
		['a chain in one piece', '() => { a?.b.c(d).e }', '() => { ‹‹a›?.b.c(‹d›).e› }'],
		['a chain with several optional parts', '() => { a.b?.c?.(d) }', '() => { ‹‹a›.b?.c?.(‹d›)› }'],
		['targets', '() => { a.b[c] = d; e++; [f.g] = h }', '() => { ‹‹a›.b›[‹c›] = ‹d›; e++; [‹f›.g] = ‹h› }'],
		['operators that need their operand', '() => { delete a.b; typeof c }', '() => { delete ‹a›.b; typeof c }'],
		['object literals', '() => { a = { b, c: d, [e]: 1 } }', '() => { a = { b, c: ‹d›, [‹e›]: 1 } }'],
		['loops', '() => { for (const a of b) for (c.d in e); }', '() => { for (const a of ‹b›) for (‹c›.d in ‹e›); }'],
		['tagged templates', '() => { a.b`${c}` }', '() => { ‹a›.b`${‹c›}` }'],
		['`super`', 'x = { a() { super.b(c) } }', 'x = { a() { ‹super.b(‹c›)› } }'],
	])('records the values of %s', (_, source, expected) => {
		// The code around the function is only there to make it valid.
		expect(mark(source).slice(expected.indexOf('{'))).toBe(expected.slice(expected.indexOf('{')));
	});

	it.each([
		['the function', '() => { f(a); new f(a) }', '() => { ‹f›(a); new f(a) }'],
		['the function that another call returns', '() => { f(a)(b) }', '() => { ‹f›(a)(b) }'],
		['one of two functions', '() => { (a ? b : c)(d) }', '() => { ‹(a ? b : c)›(d) }'],
		['the object of a method', '() => { a.b.c(d); a[b](c) }', '() => { «a.b».c(d); «a»[b](c) }'],
		['methods in a chain', '() => { a.b(c).d(e) }', '() => { ««a».b(c)».d(e) }'],
		['optional calls', '() => { a?.(b); a.b?.(c); a?.b(c) }', '() => { ‹a›?.(b); «a».b?.(c); «a»?.b(c) }'],
		['the object before a `?.`', '() => { a.b?.c?.(d) }', '() => { «‹a.b›»?.c?.(d) }'],
		['no part of a chain that can end', '() => { a?.b.c(d); (a?.b).c(d) }', '() => { a?.b.c(d); «(a?.b)».c(d) }'],
		['no `super`', 'x = { a() { super.b(c) } }', 'x = { a() { super.b(c) } }'],
		['no private methods', 'class A { #b() { this.#b(c) } }', 'class A { #b() { this.#b(c) } }'],
		['no tagged templates', '() => { a.b`c` }', '() => { a.b`c` }'],
	])('looks at what is called: %s', (_, source, expected) => {
		const kind = source.startsWith('class') ? 'script' : 'function';
		const code = mark(source, kind, ['__ftL', '__ftM']);
		expect(code.replaceAll(/__ft[A-Z]*\((\d+|__ft)\);?/g, '')).toContain(expected.slice(expected.lastIndexOf('{ ')));
	});

	it("doesn't look at `eval`", () => {
		const code = mark('() => { eval(a); a.eval(b); eval(a).b() }', 'function', ['__ftL', '__ftM']);
		expect(code).toContain('eval(');
		expect(code).not.toMatch(/[‹«]/);
	});

	it('only looks at the functions with these hashes, and not at the functions in them', () => {
		const source = 'function f(a) { return () => a } function g(a) { return a }';
		const [, f] = instrumentSource(source).functions;
		const { code, probes } = instrumentSource(source, 'script', { focus: [f!.textHash] });
		expect(code).not.toContain('__ftT');
		expect(probes).toEqual([]);
		const [, , , g] = instrumentSource(source).functions;
		const { probes: inG } = instrumentSource(source, 'script', { focus: [g!.textHash], baseId: 100 });
		expect(inG).toEqual([{ fn: 3, start: source.lastIndexOf('a'), end: source.lastIndexOf('a') + 1 }]);
	});

	it('marks the start of each call of a function with probes', () => {
		const start = (source: string): string => {
			const hashes = instrumentSource(source).functions.map(({ textHash }) => textHash);
			return instrumentSource(source, 'script', { focus: hashes }).code;
		};
		expect(start('function f(a) { "use strict"; return a }')).toContain('try{__ftTC(__ft); return __ftT(');
		expect(start('f = (a) => a')).toContain('return (__ftTC(__ft),__ftT(');
		expect(start('f = (a) => ({ b: a })')).toContain('return (__ftTC(__ft),({');
	});

	it('passes the values on', () => {
		const source =
			'function f(o) { return o.a ? o.b(1) : 0 } var result = f({ a: true, n: 2, b(x) { return this.n + x } })';
		const [, f] = instrumentSource(source).functions;
		const { context, runtime } = runInstrumented(source, { focus: [f!.textHash] });
		expect(context['result']).toBe(3);
		const values = runtime.events.filter(([type]) => type === 'probe').map(([, , value]) => value);
		expect(values).toEqual([expect.any(Object), true, expect.any(Object), 3]);
		const methods = runtime.events.filter(([type]) => type === 'look').map(([, , value]) => value);
		expect(methods).toEqual([expect.any(Function)]);
	});
});
