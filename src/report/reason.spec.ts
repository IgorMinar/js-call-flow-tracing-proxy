import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import { instrumentSource } from '../instrument/test-helpers.ts';
import { installTestRuntime } from '../instrument/test-runtime.ts';
import type { ObservedCall, ObservedFunction, ObservedStep } from '../record/observed-calls.ts';
import { functionName } from '../trace/names.ts';
import type { FunctionRef, UnrecordedFunction } from '../diff/types.ts';
import type { ScriptRecord } from '../trace/types.ts';
import { findReason, type FoundReason, type Target } from './reason.ts';

/** Functions that every test can call. Only the ones in `HELPERS` are recorded. */
const HELPERS = `
	function target() { return native.target } function other() {} function fail() { throw 1 }
	const methods = { target }, wrapped = { target: (x) => other() };
	class Custom { connectedCallback() {} }
	const same = [function target() { return native.target }][0];
`;
const NOT_RECORDED = `
	const native = { target() {}, each(list, callback) { list.forEach((item) => callback(item)) } };
	const delegating = { target(plugin) { plugin.target?.(); } };
	function insert(element) { element.connectedCallback?.(); }
	function described(words) { return Object.assign(() => {}, { words }); }
`;

/** The id of a function that was instrumented, from its code. */
function functionIdOf(fn: unknown): number | undefined {
	const [, id] = /__ft[EN]\((\d+)/.exec(Function.prototype.toString.call(fn)) ?? [];
	return id === undefined ? undefined : Number(id);
}

/** In the words of the page. */
function describeValue(value: unknown): string | undefined {
	if (value === '(too many)') return undefined;
	if (value === '(callback)') return 'number of a callback';
	if (Array.isArray(value)) return `Array(${value.length})`;
	if (typeof value === 'function') return 'words' in value ? String(value.words) : `function ${value.name}`;
	if (typeof value === 'object' && value !== null) return '{}';
	return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/** Runs some code after a script with the function `f`, and returns the calls of `f`. */
function observe(source: string, code: string): ObservedCall[] {
	const { textHash } = instrumentSource(source).functions.find(({ name }) => name === 'f')!;
	const instrumented = instrumentSource(source, 'script', { focus: [textHash] });
	const { functions, probes = [] } = instrumented;
	const script = { hash: 'hash', url: '/app.js', functions } as ScriptRecord;
	const context = vm.createContext({});
	const runtime = installTestRuntime(context);
	context['schedule'] = () => runtime.events.push(['scheduled', 0]);
	vm.runInContext(NOT_RECORDED, context);
	vm.runInContext(instrumented.code, context);
	vm.runInContext(code, context);

	const observed = (id: number): ObservedFunction => {
		const { line, column, textHash } = functions[id]!;
		const location = { script: 'hash', url: '/app.js', line, column };
		return { ref: { name: functionName(script, functions[id]!), location }, textHash };
	};
	const calls: ObservedCall[] = [];
	const stack: (ObservedStep[] | undefined)[] = [];
	for (const [type, id, value] of runtime.events) {
		const steps = stack.at(-1);
		if (type === 'enter') {
			const fn = functions[id]!;
			steps?.push({ type: 'ran', fn: observed(id) });
			const call = { fn: textHash, callers: [], steps: [] };
			if (fn.name === 'f') calls.push(call);
			stack.push(fn.name === 'f' ? call.steps : undefined);
		} else if (type === 'exit') {
			stack.pop();
		} else if (type === 'scheduled') {
			steps?.push({ type: 'scheduled', kind: 'timeout' });
		} else if (type === 'probe' || type === 'look') {
			const { fn, start, end } = probes[id]!;
			const offset = functions[fn]!.start;
			const text = describeValue(value);
			const functionId = typeof value === 'function' ? functionIdOf(value) : undefined;
			steps?.push({
				type: 'seen',
				start: start - offset,
				end: end - offset,
				...(text !== undefined && { value: text }),
				...(functionId !== undefined && { fn: observed(functionId) }),
			});
		}
	}
	return calls;
}

interface Runs {
	/** Code that runs in the version that calls `target()`. */
	a: string | string[];
	b: string | string[];
	target?: string;
	/** Instead of the target: the kind of a callback that only one version schedules. `schedule()` makes a `timeout`. */
	scheduled?: string;
}

/** The reason in short, such as `x > 1: true, not false` or `api.load runs other()`. */
function reasonOf(f: string, runs: Runs): string | undefined {
	const source = HELPERS + f;
	const reason = findReasonIn(source, runs);
	if (!reason) return undefined;
	const text = source.slice(reason.start, reason.end);
	if (reason.kind === 'callee') return `${text} runs ${reason.alternatives.map(nameOf).join(' or ')}`;
	return `${text}: ${reason.withTarget.join('|')}, not ${reason.withoutTarget.join('|')}`;
}

function nameOf(fn: FunctionRef | UnrecordedFunction): string {
	return 'location' in fn ? fn.name : '?';
}

function findReasonIn(source: string, { a, b, target = 'target', scheduled }: Runs): FoundReason | undefined {
	const { functions } = instrumentSource(source);
	const fn = functions.find(({ name }) => name === 'f')!;
	const { textHash } = functions.find((fn) => fn.name === target)!;
	const wanted: Target = scheduled === undefined ? { textHash } : { scheduled };
	const [callsA, callsB] = [a, b].map((runs) => [runs].flat().map((code) => observe(source, code)));
	const program = parseWithMeriyah(source, 'script');
	return findReason({ fn, program, target: wanted }, callsA!, callsB!);
}

describe('finding the condition that decided about a call', () => {
	it.each([
		['if', 'function f(x) { if (x > 1) target() }', 'f(2)', 'f(1)', 'x > 1: true, not false'],
		['else', 'function f(x) { if (x) other(); else target() }', 'f(0)', 'f(1)', 'x: 0, not 1'],
		['a negation', 'function f(x) { if (!x) target() }', 'f(null)', 'f("a")', 'x: null, not "a"'],
		['a ternary', 'function f(x) { return x ? target() : 0 }', 'f(1)', 'f(0)', 'x: 1, not 0'],
		['&&', 'function f(x) { x && target() }', 'f(1)', 'f("")', 'x: 1, not ""'],
		['||', 'function f(x) { return x || target() }', 'f(0)', 'f(1)', 'x: 0, not 1'],
		['??', 'function f(x) { return x ?? target() }', 'f()', 'f(0)', 'x: undefined, not 0'],
		['the left part of a condition', 'function f(x, y) { if (x && y) target() }', 'f(1, 1)', 'f(0, 1)', 'x: 1, not 0'],
		['the right part', 'function f(x, y) { if (x && !y) target() }', 'f(1, 0)', 'f(1, 1)', 'y: 0, not 1'],
		['the part that was enough', 'function f(x, y) { if (x || y) target() }', 'f(0, 2)', 'f(0, 0)', 'y: 2, not 0'],
		[
			'a part of the part that was enough',
			'function f(x, y, z) { if (x || (y && z)) target() }',
			'f(0, 1, 2)',
			'f(0, 1, 0)',
			'z: 2, not 0',
		],
		['an early return', 'function f(x) { if (x) return; target() }', 'f(0)', 'f(1)', 'x: 0, not 1'],
		[
			'an early return with else',
			'function f(x) { if (x) other(); else return; target() }',
			'f(1)',
			'f(0)',
			'x: 1, not 0',
		],
		['a throw', 'function f(x) { if (!x) throw 1; target() }', 'f(1)', 'try { f(0) } catch {}', 'x: 1, not 0'],
		['a nested return', 'function f(x, y) { if (x) { if (y) return } target() }', 'f(1, 0)', 'f(1, 1)', 'y: 0, not 1'],
		[
			'the outer condition of a nested return',
			'function f(x, y) { if (x) { if (y) return } target() }',
			'f(0, 1)',
			'f(1, 1)',
			'x: 0, not 1',
		],
		['a return in a block', 'function f(x) { { if (x) return } { target() } }', 'f(0)', 'f(1)', 'x: 0, not 1'],
		[
			'a return in a loop before',
			'function f(l) { for (const x of l) if (x > 1) return; target() }',
			'f([0, 1])',
			'f([0, 2])',
			'x > 1: false, not true',
		],
		['a while loop', 'function f(x) { while (x-- > 0) target() }', 'f(2)', 'f(0)', 'x-- > 0: true, not false'],
		['a for loop', 'function f(n) { for (let i = 0; i < n; i++) target() }', 'f(2)', 'f(0)', 'i < n: true, not false'],
		['a list', 'function f(l) { for (const x of l) target() }', 'f([1])', 'f([])', 'l: Array(1), not Array(0)'],
		[
			'a condition in a loop',
			'function f(l) { for (const x of l) if (x > 1) target() }',
			'f([2, 3])',
			'f([1, 0])',
			'x > 1: true, not false',
		],
		[
			'a continue',
			'function f(l) { for (const x of l) { if (x) continue; target() } }',
			'f([0, 0])',
			'f([1, 1, 1])',
			'x: 0, not 1',
		],
		[
			'a break',
			'function f(l) { for (const x of l) { if (x) break; target() } }',
			'f([0])',
			'f([1, 0])',
			'x: 0, not 1',
		],
		[
			'a case',
			'function f(x) { switch (x) { case "a": other(); break; case "b": target() } }',
			'f("b")',
			'f("a")',
			'x: "b", not "a"',
		],
		[
			'a case that goes on in the next one',
			'function f(x) { switch (x) { case 1: other(); case 2: target() } }',
			'f(1)',
			'f(3)',
			'x: 1, not 3',
		],
		[
			'the default case',
			'function f(x) { switch (x) { case 1: other(); break; default: target() } }',
			'f(2)',
			'f(1)',
			'x: 2, not 1',
		],
		['a break of a block', 'function f(x) { a: { if (x) break a; target() } }', 'f(0)', 'f(1)', 'x: 0, not 1'],
		['an optional chain', 'function f(x) { x?.target() }', 'f(methods)', 'f(null)', 'x: {}, not null'],
		[
			'a longer optional chain',
			'function f(x) { x.a?.target() }',
			'f({ a: methods })',
			'f({})',
			'x.a: {}, not undefined',
		],
		[
			'an assignment',
			'function f(x) { let y; if ((y = x.a)) target() }',
			'f({ a: 1 })',
			'f({})',
			'x.a: 1, not undefined',
		],
		['a try block', 'function f(x) { try { if (x) target() } catch {} }', 'f(1)', 'f(0)', 'x: 1, not 0'],
		['an argument', 'function f(x) { if (x) other(target(x)) }', 'f(1)', 'f(0)', 'x: 1, not 0'],
		[
			'two calls after the same condition',
			'function f(x) { if (x) target(1), target(2) }',
			'f(1)',
			'f(0)',
			'x: 1, not 0',
		],
		['a callee after a `?.`', 'function f(x) { x?.() }', 'f(target)', 'f()', 'x: function target, not undefined'],
		[
			'a method that is missing',
			'function f(x) { x.target?.(1) }',
			'f(methods)',
			'f({})',
			'x.target: function target, not undefined',
		],
		['a call of a parameter', 'function f(x, y) { if (x) y() }', 'f(1, target)', 'f(0, target)', 'x: 1, not 0'],
		['a constructor', 'function f(x) { if (x) new target() }', 'f(1)', 'f(0)', 'x: 1, not 0'],
		['a default value', 'function f(x, y = x) { if (y) target() }', 'f(1)', 'f(0)', 'y: 1, not 0'],
		['another callback', 'function f(x) { if (x) native.each([1], target) }', 'f(1)', 'f(0)', 'x: 1, not 0'],
	])('knows %s', (_, f, a, b, expected) => {
		expect(reasonOf(f, { a, b })).toBe(expected);
	});

	it('looks at the condition where the code stopped, and not at others that differ', () => {
		const f = 'function f(x, y, z) { if (x) other(); if (!y) return; if (z) target() }';
		expect(reasonOf(f, { a: 'f(1, 1, 1)', b: 'f(0, 0, 0)' })).toBe('y: 1, not 0');
		expect(reasonOf(f, { a: 'f(1, 1, 1)', b: 'f(0, 1, 0)' })).toBe('z: 1, not 0');
	});

	it('ignores calls that end before that in both versions', () => {
		const f = 'function f(x, y) { if (x) return; if (y) target() }';
		expect(reasonOf(f, { a: 'f(1); f(0, 1); f(0, 2)', b: 'f(1); f(0, 0); f(0, 0)' })).toBe('y: 1|2, not 0');
		expect(reasonOf(f, { a: 'f(1); f(0, 1)', b: 'f(0, 0); f(1)' })).toBeUndefined();
	});

	it('says nothing if a recording has no call with the target', () => {
		const f = 'function f(x, y) { if (x) return; if (y) target() }';
		const b = 'f(0, 0); f(0, 0)';
		expect(reasonOf(f, { a: ['f(0, 1)', 'f(0, 1)'], b: [b, b] })).toBe('y: 1, not 0');
		expect(reasonOf(f, { a: ['f(0, 1)', 'f(1)'], b: [b, b] })).toBeUndefined();
	});

	it('works if one version calls the function more often', () => {
		const f = 'function f(x) { if (x) target() }';
		expect(reasonOf(f, { a: 'f(1); f(2)', b: 'f(0)' })).toBe('x: 1|2, not 0');
		expect(reasonOf(f, { a: 'f(1)', b: 'f(0); f(null)' })).toBe('x: 1, not 0|null');
	});

	it('knows the condition of a scheduled callback', () => {
		const f = 'function f(x) { if (x) schedule() }';
		const [a, b] = ['f(1)', 'f(0)'];
		expect(reasonOf(f, { a, b, scheduled: 'timeout' })).toBe('x: 1, not 0');
		expect(reasonOf(f, { a, b, scheduled: 'raf' })).toBeUndefined();
	});
});

describe('finding out that another function runs', () => {
	it.each([
		['a wrapper', 'function f(x) { x.target(1) }', 'f(methods)', 'f(wrapped)', 'x.target runs target'],
		[
			'one with another name',
			'function f(x, y) { x.target(y) }',
			'f(methods, 1)',
			'f({ target: other }, 1)',
			'x.target runs other',
		],
		[
			'one without arguments',
			'function f(x) { x.target() }',
			'f(methods)',
			'f({ target: other })',
			'x.target runs other',
		],
		['one with a computed name', 'function f(x, y) { x[y]() }', 'f([target], 0)', 'f([other], 0)', 'x[y] runs other'],
		['one in a variable', 'function f(x) { x(1) }', 'f(target)', 'f(other)', 'x runs other'],
		['one that a call returns', 'function f(x) { x()(1) }', 'f(() => target)', 'f(() => other)', 'x() runs other'],
		[
			'one of several calls',
			'function f(x) { x.target(1); x.target(2) }',
			'f(methods)',
			'f({ target: other })',
			'x.target runs other',
		],
		[
			'one in each step of a loop',
			'function f(l) { for (const x of l) x(1) }',
			'f([target])',
			'f([other])',
			'x runs other',
		],
		['one that is not recorded', 'function f(x) { x.target(1) }', 'f(methods)', 'f(native)', 'x.target runs ?'],
		['one after a `?.`', 'function f(x) { if (x) x?.target(1) }', 'f(methods)', 'f(wrapped)', 'x?.target runs target'],
	])('knows %s', (_, f, a, b, expected) => {
		expect(reasonOf(f, { a, b })).toBe(expected);
	});

	it("names all of them if it isn't always the same one", () => {
		const f = 'function f(x) { x(1) }';
		expect(reasonOf(f, { a: 'f(target)', b: 'f(other); f((x) => x)' })).toBe('x runs other or ?');
	});

	it.each([
		['function push of the browser', { from: 'browser', name: 'push' }],
		['function push of the browser in another frame', { from: 'browser', name: 'push', ofAnotherFrame: true }],
		['function push of another script', { from: 'script', name: 'push' }],
		['function of another script', { from: 'script', name: '' }],
		['function', { from: 'unknown', name: '' }],
	])('says what is known about one that is not recorded: %s', (words, alternative) => {
		const source = `${HELPERS} function f(x) { x(1) }`;
		const call = `f(described(${JSON.stringify(words)}))`;
		const reason = findReasonIn(source, { a: 'f(target)', b: `${call}; ${call}` });
		expect(reason).toMatchObject({ kind: 'callee', alternatives: [alternative] });
		const several = `f(other); f(described('function pop of the browser')); ${call}; ${call}`;
		expect(findReasonIn(source, { a: 'f(target)', b: several })).toMatchObject({
			alternatives: [alternative, { name: 'other' }, { from: 'browser', name: 'pop' }],
		});
	});

	it('joins all functions of unknown origin', () => {
		const source = `${HELPERS} function f(x) { x(1) }`;
		const bound = ['save', 'load'].map((name) => `f(described('function bound ${name}'))`).join('; ');
		expect(findReasonIn(source, { a: 'f(target)', b: bound })).toMatchObject({
			alternatives: [{ from: 'unknown', name: '' }],
		});
	});

	it("doesn't take what the called function runs for the called one", () => {
		const f = 'function f(x) { x.target(1) }';
		const getter = 'Object.defineProperty({}, "target", { get: other, configurable: true })';
		// In B, a getter returns a function that isn't recorded.
		expect(reasonOf(f, { a: 'f(methods)', b: 'f({ get target() { return native.target } })' })).toBe('x.target runs ?');
		expect(reasonOf(f, { a: 'f(methods)', b: `try { f(${getter}) } catch {}` })).toBeUndefined();
	});
});

describe('saying nothing if it is not certain', () => {
	it.each([
		['the function never ran', 'function f(x) { if (x) target() }', 'f(1)', ''],
		[
			'an error came first',
			'function f(x) { if (x) { x.a(); target() } }',
			'f({ a: other })',
			'try { f({ a: fail }) } catch {}',
		],
		['a catch block decided', 'function f(x) { try { x() } catch { target() } }', 'f(fail)', 'f(other)'],
		[
			'only some calls went the other way',
			'function f(x, y) { if (x) if (y) target() }',
			'f(1, 1)',
			'f(0, 1); f(1, 0)',
		],
		['the call that is missing is another one', 'function f(x) { if (x) target() }', 'f(1); f(0)', 'f(0)'],
		[
			'the calls can be about other things',
			'function f(x) { if (x.a) target() }',
			'f({ a: 1 }); f({})',
			'f({}); f({})',
		],
		['the other version makes the call, too', 'function f(x) { if (x) target() }', 'f(1); f(1)', 'f(1); f(0)'],
		['two places call it', 'function f(x, y) { if (x) target(1); if (y) target(2) }', 'f(1, 1)', 'f(0, 0)'],
		['a list is empty', 'function f(l) { l.forEach(target) }', 'f([1])', 'f([])'],
		['a list is shorter', 'function f(l) { for (const x of l) if (x > 1) target() }', 'f([0, 1, 2])', 'f([0, 1])'],
		[
			'an earlier condition changed the steps',
			'function f(l) { for (const x of l) { if (x < 0) continue; if (x > 1) target() } }',
			'f([-1, 2])',
			'f([0, 0])',
		],
		[
			'the loop also runs other functions',
			'function f(l) { for (const x of l) x(1) }',
			'f([target, other])',
			'f([other, other])',
		],
		[
			'a loop has other elements',
			'function f(l) { for (const x of l) if (x.a) target() }',
			'f([{ a: 1 }, {}])',
			'f([{}, {}])',
		],
		[
			'the list in a loop is shorter',
			'function f(l) { for (const m of l) for (const x of m) if (x) target() }',
			'f([[0, 0, 1]])',
			'f([[0, 0], [0, 0]])',
		],
		[
			'the test of an inner loop has both outcomes',
			'function f(l) { for (const n of l) for (let i = 0; i < n; i++) target() }',
			'f([0, 2])',
			'f([0])',
		],
		[
			'a `break` after the call ended an inner loop',
			'function f(l) { for (const m of l) for (const x of m) { if (x.a) target(); if (x.b) break; } }',
			'f([[{}, { a: 1 }], [{}, {}]])',
			'f([[{ b: 1 }, { a: 1 }], [{}, {}]])',
		],
		[
			'the element of a `?.` is missing',
			'function f(l) { for (const x of l) x?.target(1) }',
			'f([null, methods])',
			'f([null])',
		],
		[
			'an error ended a loop with a `?.`',
			'function f(l) { for (const x of l) { x.m?.target(1); x.a.b } }',
			'f([{ a: 1 }, { a: 1, m: methods }])',
			'try { f([{}]) } catch {}',
		],
		[
			'a list before the call has more elements',
			'function f(l) { for (const x of l) if (x) return; target() }',
			'f([0])',
			'f([0, 1])',
		],
		[
			'another condition decided in some steps',
			'function f(l) { for (const x of l) if (x.a) if (x.b) target() }',
			'f([{ a: 1, b: 1 }])',
			'f([{ a: 0, b: 1 }, { a: 1, b: 0 }])',
		],
		[
			'the function of a step never ran',
			'function f(l) { for (const x of l) if (x.a) x.b(1) }',
			'f([{ a: 1, b: target }])',
			'f([{ a: 1, b: other }, { a: 0, b: target }])',
		],
		['the values are not known', 'function f(x) { if (x) target() }', 'f(1)', 'f("(too many)")'],
		['the value is the number of a callback', 'function f(x) { if (!x) target() }', 'f(0)', 'f("(callback)")'],
		[
			'the call can be missing because of an earlier step of a loop',
			'function f(l) { for (const m of l) { for (const x of m) if (x.stop) return; if (m.length) target() } }',
			'f([[{}], [{}]])',
			'f([[], [{ stop: 1 }]])',
		],
		[
			'the steps of a loop passed for different reasons',
			'function f(l) { for (const x of l) { if (x.a) { if (x.b) continue; } target() } }',
			'f([{ a: 0 }, { a: 1, b: 0 }])',
			'f([{ a: 1, b: 1 }])',
		],
		[
			'the old value of a variable decided',
			'function f(x) { let y = x.a; y &&= target() }',
			'f({ a: 1 })',
			'f({ a: 0 })',
		],
		['the code is unusual', 'function f(x) { a: { if (x) break a; return } target() }', 'f(1)', 'f(0)'],
		[
			'several calls are in one chain',
			'function f(x) { x?.a().target() }',
			'f({ a: () => methods })',
			'f({ a: () => native })',
		],
	])('because %s', (_, f, a, b) => {
		expect(reasonOf(f, { a, b })).toBeUndefined();
	});

	it('because the recordings disagree', () => {
		const f = 'function f(x, y) { if (x) if (y) target() }';
		expect(reasonOf(f, { a: ['f(1, 1)', 'f(1, 1)'], b: ['f(0, 1)', 'f(0, 1)'] })).toBe('x: 1, not 0');
		expect(reasonOf(f, { a: ['f(1, 1)', 'f(1, 1)'], b: ['f(0, 1)', 'f(1, 0)'] })).toBeUndefined();
	});

	it('because a function of the browser called it, such as a method of a custom element', () => {
		const f = 'function f(x) { insert(x) }';
		const [a, b] = ['f(new Custom())', 'f({})'];
		expect(reasonOf(f, { a, b, target: 'Custom#connectedCallback' })).toBeUndefined();
	});

	it.each([
		[
			'a method of its argument with the same name',
			'function f(x, y) { x.target(y) }',
			'f(delegating, methods)',
			'f(delegating, {})',
		],
		['its bound function', 'function f(x) { x(1) }', 'f(target.bind(null))', 'f(native.target)'],
		['the function of a proxy', 'function f(x) { x(1) }', 'f(new Proxy(target, {}))', 'f(native.target)'],
		[
			'a getter with the same name',
			'function f(x) { x.target() }',
			'f(Object.defineProperty({}, "target", { get: target }))',
			'f(native)',
		],
		['a function with the same text', 'function f(x) { x(1) }', 'f(target)', 'f(same)'],
	])('because the called function ran %s', (_, f, a, b) => {
		expect(reasonOf(f, { a, b })).toBeUndefined();
	});

	it('because a trap with the name of the called function ran', () => {
		const f = 'const trap = { get(o, k) { return o[k].bind(o) } }; function f(x) { x.get(1) }';
		const [a, b] = ['f(new Proxy(new Map(), trap))', 'f(new Map())'];
		expect(reasonOf(f, { a, b, target: 'get' })).toBeUndefined();
	});
});
