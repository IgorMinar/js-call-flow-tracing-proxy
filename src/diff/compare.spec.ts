import { describe, expect, it } from 'vitest';
import { describeScript } from '../trace/testing/function-table.ts';
import { createFault, createProgram, isFramework, runProgram, type RunOptions } from '../trace/testing/simulator.ts';
import {
	isTransparent,
	writeTrace,
	writeTraceWith,
	type WrittenRecordingOptions,
} from '../trace/testing/written-recording.ts';
import type { Recording } from '../trace/types.ts';
import { compareRecordings, compareThoroughly, compareWithTrees } from './compare.ts';
import type { DiffReport, Finding, PathStep } from './types.ts';

function stepText(step: PathStep): string {
	if (step.type === 'call') return step.fn.name;
	if (step.type === 'left-out') return `(${step.count} steps left out)`;
	return step.type === 'async' ? `~${step.cause}` : step.label.replace('https://example.test/', '');
}

function findingText({ kind, in: place, after, a, b, inLoop }: Finding): string {
	const where = `${kind} in ${stepText(place)}${after ? ` after ${after.name}` : ''}`;
	return [where, a && `a: ${a.name}`, b && `b: ${b.name}`, inLoop && 'in a loop'].filter(Boolean).join(', ');
}

function repeat(recording: Recording, count: number = 3): Recording[] {
	return Array.from({ length: count }, () => recording);
}

interface CompareMainOptions extends WrittenRecordingOptions {
	recordings?: number;
}

/** Compares equal recordings of each trace. The top level of `app.js` calls `main`, which does what is given. */
function compareMain(a: string[], b: string[], { recordings = 3, ...options }: CompareMainOptions = {}): DiffReport {
	// Every function is in both scripts, because real scripts have the functions that aren't called too.
	const names = [...a, ...b].flatMap((line) => Array.from(line.matchAll(/^>([^~\n]+)/gm), ([, name]) => name!));
	const scripts = [{ functions: [...new Set(['main', ...names])] }];
	const [head, rest] = [
		(lines: string[]) => lines.slice(0, split(lines)),
		(lines: string[]) => lines.slice(split(lines)),
	];
	const record = (lines: string[]): Recording =>
		writeTraceWith(
			{ scripts, ...options },
			'T script 0 0 1 0',
			'>app.js',
			'>main',
			...head(lines),
			'<',
			'<',
			'.',
			...rest(lines),
		);
	return compareRecordings(repeat(record(a), recordings), repeat(record(b), recordings), {
		transparent: isTransparent,
	});
}

/** The position of the first turn after the script. */
function split(lines: string[]): number {
	const position = lines.findIndex((line) => line.startsWith('T ') || line.startsWith('^'));
	return position === -1 ? lines.length : position;
}

const call = (name: string, ...inside: string[]): string[] => [`>${name}`, ...inside, '<'];

/** An async function goes on after an `await`. */
const resume = ['T await 0 0 2 9', '^1'];

/** A script that calls some functions, one after the other. */
const script = (...names: string[]): string[] => [
	'T script 0 0 1 0',
	'>app.js',
	...names.flatMap((name) => call(name)),
	'<',
	'.',
];

describe('compareRecordings', () => {
	it('says that equal recordings are equivalent', () => {
		const report = compareMain(call('load'), call('load'));
		expect(report).toEqual({
			version: 1,
			verdict: 'equivalent',
			notes: [],
			a: { label: 'test', url: 'https://example.test/', recordings: 3, calls: 3, functions: 3, warnings: [] },
			b: { label: 'test', url: 'https://example.test/', recordings: 3, calls: 3, functions: 3, warnings: [] },
			findings: [],
			reorderings: [],
			repeats: [],
			noise: [],
			unmatched: { scriptsOnlyInA: [], scriptsOnlyInB: [], functionsOnlyInA: 0, functionsOnlyInB: 0 },
			transparent: [],
		});
	});

	describe('findings', () => {
		const [load, show, hide] = [call('load'), call('show'), call('hide')];
		const later = (kind: string, name: string): string[] => [`T ${kind} 1 0 2 9`, ...call(name), '.'];

		it.each<[string, string[], string[], string[]]>([
			['missing calls', [...load, ...show], load, ['missing in main after load, a: show']],
			['extra calls', load, [...show, ...load], ['extra in main, b: show']],
			['replaced calls', [...load, ...show], [...load, ...hide], ['replaced in main after load, a: show, b: hide']],
			['a different number of calls', [...show, '*4'], [...show, '*3'], ['missing in main after show, a: show']],
			['calls in another order', [...load, ...show], [...show, ...load], ['order in main, a: load, b: show']],
			['nested calls', call('load', ...call('parse')), load, ['missing in load, a: parse']],
			[
				'callbacks that nobody asked for',
				['+1 timeout', ...load, ...later('timeout', 'show')],
				load,
				['missing in main, a: show'],
			],
			[
				'callbacks that never ran',
				['+1 on:load', ...load, ...later('on:load', 'show')],
				['+1 on:load', ...load],
				['not-fired in main, a: show'],
			],
			[
				'callbacks that were canceled',
				['+1 timeout', '-1', ...load],
				['+1 timeout', ...load, ...later('timeout', 'show')],
				['not-fired in main, b: show'],
			],
			[
				'exceptions that were caught',
				[...call('load', ...call('parse'), ...call('check')), ...show],
				[...call('load', ...call('parse')), '!', ...show],
				['outcome in main after load, b: load'],
			],
			[
				'exceptions without an earlier difference',
				[...load, ...show],
				[...load, '!', ...show],
				['outcome in main after load, b: main'],
			],
			['events', [...load, 'T event:click 0 0 2 9 a#x', ...show, '.'], load, ['missing in the page, a: show']],
		])('has %s', (_, a, b, expected) => {
			const report = compareMain(a, b);
			expect(report.verdict).toBe('diverged');
			expect(report.findings.map(findingText)).toEqual(expected);
		});

		it('has the error that was caught, which is not compared', () => {
			const caught = (error: string): string[] => [...load, `!${error}`, ...show];
			const [finding] = compareMain([...load, ...show], caught('TypeError: x is null')).findings;
			expect(finding).toMatchObject({ kind: 'outcome', error: 'TypeError: x is null' });
			expect(compareMain(caught(''), [...load, ...show]).findings[0]).not.toHaveProperty('error');
			expect(compareMain(caught('No. 1'), caught('No. 2')).verdict).toBe('equivalent');
		});

		it('has different return values, if both modes recorded them', () => {
			const returning = (value: string): string[] => ['>main', '>load', `<=${value}`, '>show', '<', '<'];
			const values = { values: true };
			const [a, b] = [
				compareMain(returning('1'), returning('2'), values),
				compareMain(returning('1'), returning('1'), values),
			];
			expect(a.findings.map(findingText)).toEqual(['value in load, a: load, b: load']);
			expect(b.verdict).toBe('equivalent');
		});

		it('describes the way to the difference, and where the functions are', () => {
			const a = ['+1 then', 'T then 1 0 1 9', ...call('onData', ...call('show')), '.'];
			const b = ['+1 then', 'T then 1 0 1 9', ...call('onData'), '.'];
			const { findings } = compareMain(a, b);
			expect(findings[0]!.path.map(stepText)).toEqual(['onData', '~then', 'main', '(top level)', 'script app.js']);
			expect(findings[0]).toMatchObject({
				contexts: 1,
				a: { name: 'show', location: { url: 'https://example.test/app.js', line: 4, column: 1 } },
			});
		});

		it('says that a missing callback is scheduled', () => {
			const { findings } = compareMain(['+1 timeout', ...later('timeout', 'show')], []);
			expect(findings[0]!.path.slice(0, 2).map(stepText)).toEqual(['~timeout', 'main']);
		});

		it('names the earliest difference first, and what follows from it', () => {
			const a = [...call('load', ...call('parse')), ...show, ...call('update', ...call('render'))];
			const b = [...load, ...show, ...call('update')];
			const { findings } = compareMain(a, b);
			expect(findings.map(findingText)).toEqual(['missing in load, a: parse', 'missing in update, a: render']);
			// `update` runs after `load` in the same caller, but isn't a caller of it.
			expect(findings[1]!.consequenceOf).toBeUndefined();

			const inCaller = compareMain([...call('load', ...call('parse')), ...show], load).findings;
			expect(inCaller.map(findingText)).toEqual(['missing in load, a: parse', 'missing in main after load, a: show']);
			expect(inCaller[1]!.consequenceOf).toBe(0);
		});

		it('starts with what is early in both versions, because the order of responses can be a coincidence', () => {
			const respond = (id: number, name: string, ...calls: string[]): string[] => [
				`T on:load ${id} 0 2 9`,
				...call(name, ...calls),
				'.',
			];
			const requests = ['+1 on:load', '+2 on:load', '+3 on:load'];
			const { findings } = compareMain(
				[...requests, ...respond(1, 'onA', ...show), ...respond(2, 'onB', ...show), ...respond(3, 'onC', ...show)],
				[...requests, ...respond(2, 'onB'), ...respond(3, 'onC'), ...respond(1, 'onA')],
			);
			expect(findings.map(findingText)).toEqual([
				'missing in onB, a: show',
				'missing in onA, a: show',
				'missing in onC, a: show',
			]);
		});

		it('blames a callback that never ran only for what waits for it', () => {
			const ready = ['T on:ready 1 0 2 9', ...call('onReady'), '.'];
			const listen = (...after: string[]): string[] => ['+1 on:ready', '+2 timeout', ...call('update', ...after)];
			const tick = (...inside: string[]): string[] => ['T timeout 2 0 2 9', ...call('onTimeout', ...inside), '.'];
			const goesOn = compareMain([...listen(...show), ...ready, ...tick()], [...listen(), ...tick()]).findings;
			expect(goesOn.map(findingText)).toEqual(['missing in update, a: show', 'not-fired in main, a: onReady']);
			expect(goesOn.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, undefined]);

			const other = compareMain([...listen(), ...ready, ...tick(...show)], [...listen(), ...tick()]).findings;
			expect(other.map(findingText)).toEqual(['not-fired in main, a: onReady', 'missing in onTimeout, a: show']);
			expect(other[1]!.consequenceOf).toBeUndefined();

			const start = ['>start~1', ...call('listen', '+1 on:ready'), '|1'];
			const goOn = ['T await 0 0 2 9', '^1', ...show, '<~1', '.'];
			const waiting = compareMain([...start, ...ready, ...goOn], start).findings;
			expect(waiting.map(findingText)).toEqual([
				'not-fired in listen, a: onReady',
				'missing in start after listen, a: show',
			]);
			expect(waiting[1]!.consequenceOf).toBe(0);
		});

		it("doesn't blame how a function is called for what the function does", () => {
			const scheduled = ['+1 then', 'T then 1 0 2 9', ...call('update', ...show), '.'];
			const { findings } = compareMain(call('update', ...show, ...load), scheduled);
			expect(findings.map(findingText)).toEqual([
				'replaced in main, a: update, b: update',
				'missing in update after show, a: load',
			]);
			expect(findings[1]!.consequenceOf).toBeUndefined();
		});

		it('blames another function for what a function does that both call', () => {
			const view = (name: string, inside: string[]): string[] => call(name, ...call('render', ...inside));
			const { findings } = compareMain(view('oldView', show), view('newView', load));
			expect(findings.map(findingText)).toEqual([
				'replaced in main, a: oldView, b: newView',
				'missing in render, a: show',
				'extra in render, b: load',
			]);
			expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, 0, 0]);
		});

		it('joins the same difference at several places', () => {
			const outer = (...inside: string[]): string[] => [...call('first', ...inside), ...call('second', ...inside)];
			const { findings } = compareMain(outer(...call('load', ...show)), outer(...load));
			expect(findings.map(findingText)).toEqual(['missing in load, a: show']);
			expect(findings[0]!.contexts).toBe(2);
		});

		it('marks differences in loops, whose number of iterations is not compared', () => {
			const tick = (...inside: string[]): string[] => ['T interval 1 0 2 9', ...call('tick', ...inside), '.'];
			const report = compareMain(
				['+1 interval', ...tick(...show), ...tick(...show)],
				['+1 interval', ...tick(), ...tick(), ...tick()],
			);
			expect(report.findings.map(findingText)).toEqual(['missing in tick, a: show, in a loop']);
		});

		it('looks at every kind of iteration of a loop', () => {
			const tick = (...calls: string[]): string[] => ['T interval 1 0 2 9', ...call('tick', ...calls), '.'];
			const [parse, draw] = [call('parse'), call('draw')];
			const { findings } = compareMain(
				['+1 interval', ...tick(...load, ...parse), ...tick(...show, ...draw)],
				['+1 interval', ...tick(...parse, ...load), ...tick(...draw, ...show)],
			);
			expect(findings.map(findingText)).toEqual([
				'order in tick, a: load, b: parse, in a loop',
				'order in tick, a: show, b: draw, in a loop',
			]);
		});

		describe('say how much they are true for', () => {
			const [a, b, c] = [call('a'), call('b'), call('c')];
			const run = (...calls: string[]): string[] => call('run', ...calls);
			const click = (id: number, ...calls: string[]): string[] => [`T on:click ${id} 0 2 9`, ...calls, '.'];
			const timer = (...lines: string[]): string[] => ['+1 timeout', ...lines];
			const start = (id: number): string[] => [`>run~${id}`, `|${id}`];
			const goOn = (id: number, ...calls: string[]): string[] => [
				'T await 0 0 2 9',
				`^${id}`,
				...calls,
				`<~${id}`,
				'.',
			];
			const listens = (count: number): string[] => Array.from({ length: count }, (_, id) => `+${id + 1} on:click`);

			it.each<[string, string[], string[], Partial<Finding>]>([
				['a call', run(...a), run(), { kind: 'missing' }],
				['a call that another function makes too', [...run(...a), ...a], [...run(), ...a], { kind: 'missing' }],
				[
					'a call that both versions make in another call',
					[...run(...a), ...b, ...run(...a)],
					[...run(...a), ...b, ...run()],
					{ kind: 'missing', scope: 'some-calls', counts: { a: [2, 2], b: [1, 1] } },
				],
				[
					'a call that the other version makes more often',
					[...run(...a), ...b, ...run()],
					[...run(), ...b, ...run(...a, ...b, ...a)],
					{ kind: 'missing', scope: 'some-calls', counts: { a: [1, 1], b: [2, 2] } },
				],
				[
					'a call that both versions make at another point',
					run(...a, ...b, ...a),
					run(...a, ...b),
					{ kind: 'missing', scope: 'some-point', counts: { a: [2, 2], b: [1, 1] } },
				],
				['two calls', run(...a), run(...b), { kind: 'replaced' }],
				[
					'two calls that both versions make in another call',
					[...run(...a), ...c, ...run(...a), ...c, ...run(...b)],
					[...run(...a), ...c, ...run(...b), ...c, ...run(...b)],
					{ kind: 'replaced', scope: 'some-calls' },
				],
				[
					'two calls of which one version makes both',
					run(...a, ...c, ...b),
					run(...b, ...c, ...b),
					{ kind: 'replaced', scope: 'some-point' },
				],
				['the order of two calls', run(...a, ...b), run(...b, ...a), { kind: 'order' }],
				[
					'an order that both versions have in another call',
					[...run(...a, ...b), ...c, ...run(...a, ...b)],
					[...run(...a, ...b), ...c, ...run(...b, ...a)],
					{ kind: 'order', scope: 'some-calls' },
				],
				[
					'an order that both versions have before in the same call, and in another one',
					[...run(...a, ...b, ...c, ...a, ...b), ...c, ...run(...a, ...b)],
					[...run(...a, ...b, ...c, ...b, ...a), ...c, ...run(...a, ...b)],
					{ kind: 'order', scope: 'some-point' },
				],
				['an error', [...run(...a, '!'), ...c, ...run(...a)], [...run(...a), ...c, ...run(...a)], { kind: 'outcome' }],
				[
					'an error that both versions catch in another call',
					[...run(...a, '!'), ...c, ...run(...a, '!')],
					[...run(...a, '!'), ...c, ...run(...a)],
					{ kind: 'outcome', scope: 'some-calls', counts: { a: [2, 2], b: [1, 1] } },
				],
				[
					'an error that both versions catch at another point',
					run(...a, '!', ...b, '!'),
					run(...a, '!', ...b),
					{ kind: 'outcome', scope: 'some-point', counts: { a: [2, 2], b: [1, 1] } },
				],
				[
					'a callback that ran',
					[...run(...timer()), 'T timeout 1 0 2 9', ...a, '.'],
					run(...timer()),
					{ kind: 'not-fired' },
				],
				[
					'a callback that ran in both versions in another call',
					[...run('+1 on:click'), ...c, ...run('+2 on:click'), ...click(1, ...a), ...click(2, ...a)],
					[...run('+1 on:click'), ...c, ...run('+2 on:click'), ...click(1, ...a)],
					{ kind: 'not-fired', scope: 'some-calls', counts: { a: [2, 2], b: [1, 1] } },
				],
				[
					'a callback that is canceled in both versions at another point',
					run(...listens(2), '-1', '-2'),
					run(...listens(2), '-1'),
					{ kind: 'canceled', scope: 'some-point', counts: { a: [2, 2], b: [1, 1] } },
				],
				['waiting', [...start(1), ...goOn(1, ...a)], run(...a), { kind: 'await', waitsIn: 'a' }],
				[
					'waiting that both versions do in another call',
					[...start(1), ...c, ...start(2), ...goOn(1, ...a), ...goOn(2, ...a)],
					[...start(1), ...c, ...run(...a), ...goOn(1, ...a)],
					{ kind: 'await', waitsIn: 'a', scope: 'some-calls' },
				],
			])('%s', (_, linesA, linesB, expected) => {
				const { findings } = compareMain(linesA, linesB, { recordings: 8 });
				expect(findings[0]).toMatchObject(expected);
				expect(findings[0]!.scope).toBe(expected.scope);
				if (expected.scope) expect(findings[0]!.counts).toEqual(expected.counts);
			});

			it('an order that the other version has in another call, but not in every recording', () => {
				const record = (first: string[], ...later: string[]): Recording =>
					writeTraceWith(
						{ scripts: [{ functions: ['run', 'a', 'b'] }] },
						'T script 0 0 1 0',
						'>app.js',
						...first,
						'<',
						'.',
						'T event:click 0 0 2 9 a#x',
						...later,
						'.',
					);
				const [ab, ba] = [run(...a, ...b), run(...b, ...a)];
				const { findings } = compareRecordings(repeat(record(ab)), [...repeat(record(ba)), record(ba, ...ab)]);
				expect(findings.map(findingText)).toEqual(['order in run, a: a, b: b']);
				expect(findings[0]!.scope).toBe('some-calls');
			});
		});

		it('does not run out of stack space, and shortens long paths', () => {
			const depth = 30_000;
			const nested = (inside: string): string[] => [`${'>f\n'.repeat(depth)}${inside}${'\n<'.repeat(depth)}`];
			const { findings } = compareMain(nested('>show\n<'), nested('>hide\n<'));
			expect(findings.map(findingText)).toEqual(['replaced in f, a: show, b: hide']);
			expect(findings[0]!.path.length).toBeLessThan(200);
			expect(findings[0]!.path.map(stepText)).toContain('(29883 steps left out)');

			// A hidden framework that schedules itself again and again, until it calls the application.
			const tick = (id: number): string => `T timeout ${id} 0 2 9\n>$tick\n+${id + 1} timeout\n<\n.`;
			const ticks = Array.from({ length: depth }, (_, index) => tick(index + 1));
			const end = [...ticks, `T timeout ${depth + 1} 0 2 9`, ...call('$tick', ...call('hide'), ...call('show')), '.'];
			const [finding] = compareMain([...call('show'), '+1 timeout', ...end], ['+1 timeout', ...end]).findings;
			expect(findingText(finding!)).toBe('missing in main, a: show');
			expect(finding!.scope).toBe('some-point');
		});
	});

	describe('noise', () => {
		/** Two requests. The second response calls `done`, whichever that is. */
		const race = (first: 1 | 2, ...inDone: string[]): Recording =>
			writeTraceWith(
				{ scripts: [{ functions: ['main', 'onA', 'onB', 'done', 'show'] }] },
				'T script 0 0 1 0',
				'>app.js',
				'>main',
				'+1 on:load',
				'+2 on:load',
				'<',
				'<',
				'.',
				`T on:load ${first} 0 2 9`,
				first === 1 ? '>onA' : '>onB',
				'<',
				'.',
				`T on:load ${3 - first} 0 3 9`,
				first === 1 ? '>onB' : '>onA',
				'>done',
				...inDone,
				'<',
				'<',
				'.',
			);

		it('is what also differs between recordings of the same mode', () => {
			const report = compareRecordings([race(1), race(2), race(1)], [race(2), race(2), race(1)]);
			expect(report.verdict).toBe('equivalent');
			expect(report.findings).toEqual([]);
			expect(report.noise.flatMap(({ path }) => stepText(path[0]!))).toEqual(expect.arrayContaining(['onA', 'onB']));
		});

		it('is reported as another order, if each mode always has the same one', () => {
			const report = compareRecordings(repeat(race(1)), repeat(race(2)));
			expect(report.verdict).toBe('equivalent');
			expect(report.reorderings).toHaveLength(1);
			const [{ kind, description, a, b }] = report.reorderings as [DiffReport['reorderings'][0]];
			expect([kind, description]).toEqual(['moved', 'done is called at another place']);
			expect([a, b].map((path) => path.slice(0, 2).map(stepText))).toEqual([
				['done', 'onB'],
				['done', 'onA'],
			]);
		});

		it('is not called another place, if the same code makes the call in another turn', () => {
			const turns = (first: 1 | 2): string[] =>
				[1, 2].flatMap((widget) => [
					`T on:load ${widget} 0 ${widget + 1} 9`,
					...call('load', ...(widget === first ? call('init') : []), ...call('show')),
					'.',
				]);
			const record = (first: 1 | 2): Recording =>
				writeTraceWith(
					{ scripts: [{ functions: ['main', 'load', 'init', 'show'] }] },
					'T script 0 0 1 0',
					'>app.js',
					...call('main', '+1 on:load', '+2 on:load'),
					'<',
					'.',
					...turns(first),
				);
			const { verdict, reorderings } = compareRecordings(repeat(record(1)), repeat(record(2)));
			expect(verdict).toBe('equivalent');
			expect(reorderings.map(({ description }) => description)).toEqual([
				'init is called by the same code, but at another time',
			]);
		});

		describe('in one of three widgets', () => {
			const functions = ['main', 'load', 'init', 'build', 'show', 'fail'];
			/** The first widget that is ready has to initialize something. */
			const widget = (isFirst: boolean, hasFailed: boolean): string[] =>
				call(
					'load',
					...call(hasFailed ? 'fail' : 'show'),
					...(isFirst ? call('init', ...call('build', ...call('build', ...call('build')))) : []),
				);
			const recordAll = (failing: number | undefined, record: (widgets: string[][]) => Recording): Recording[] =>
				[0, 1, 2].map((first) => record([0, 1, 2].map((index) => widget(index === first, index === failing))));
			const finding = { kind: 'replaced', in: { fn: { name: 'load' } }, a: { name: 'show' }, b: { name: 'fail' } };

			it('does not hide that another one fails', () => {
				const record = (widgets: string[][]): Recording =>
					writeTraceWith(
						{ scripts: [{ functions }] },
						'T script 0 0 1 0',
						'>app.js',
						...call('main', ...widgets.flat()),
						'<',
						'.',
					);
				const original = recordAll(undefined, record);
				expect(compareRecordings(original, recordAll(undefined, record)).verdict).toBe('equivalent');
				for (const failing of [0, 1, 2]) {
					const { findings } = compareRecordings(original, recordAll(failing, record));
					expect(findings).toMatchObject([finding]);
				}
			});

			it('does not hide it either if they come in the order of the responses', () => {
				const continueMain = (lines: string[], index: number): string[] => [
					'T await 0 0 2 9',
					'^1',
					...lines,
					index === 2 ? '<~1' : '|1',
					'.',
				];
				const record = (widgets: string[][]): Recording =>
					writeTraceWith(
						{ scripts: [{ functions }] },
						'T script 0 0 1 0',
						'>app.js',
						'>main~1',
						'|1',
						'<',
						'.',
						...widgets.flatMap(continueMain),
					);
				const original = recordAll(undefined, record);
				expect(compareRecordings(original, recordAll(undefined, record)).verdict).toBe('equivalent');
				for (const failing of [0, 1, 2]) {
					const { findings } = compareRecordings(original, recordAll(failing, record));
					expect(findings).toMatchObject([finding]);
				}
			});
		});

		it('does not hide a call that is always missing, even if something else is there each time', () => {
			// `second` shows something in some recordings of both versions, so the number of calls says nothing.
			const record = (first: string, second: string[]): Recording =>
				writeTraceWith(
					{ scripts: [{ functions: ['first', 'second', 'load', 'show', 'retry', 'fail'] }] },
					'T script 0 0 1 0',
					'>app.js',
					...call('first', ...call('load', ...call(first))),
					...call('second', ...call('load', ...second)),
					'<',
					'.',
				);
			const show = call('show');
			const a = [record('show', []), record('show', show), record('show', show)];
			const b = [record('retry', show), record('fail', []), record('fail', show)];
			const { verdict, findings } = compareRecordings(a, b);
			expect(verdict).toBe('diverged');
			expect(findings).toMatchObject([{ kind: 'replaced', in: { fn: { name: 'load' } }, a: { name: 'show' } }]);
		});

		it('does not hide a difference inside of what moved', () => {
			const report = compareRecordings(repeat(race(1, '>show', '<')), repeat(race(2)));
			expect(report.findings.map(findingText)).toEqual(['missing in done, a: show, in a loop']);
		});
	});

	describe('code that runs again and again', () => {
		/** A click for each list. The listener makes these calls. */
		const clicks = (...listeners: string[][]): string[] => [
			'+1 on:click',
			...listeners.flatMap((calls) => ['T on:click 1 0 2 9', '>onClick', ...calls, '<', '.']),
		];
		const [check, save, draw, render] = [call('check'), call('save'), call('draw'), call('render')];
		const times = (count: number, calls: string[]): string[] => Array.from({ length: count }, () => calls).flat();

		it('has real differences, even if recordings of the same mode differ there too', () => {
			// Like a framework that renders as often as the browser gives it time.
			const record = (renders: number, ...calls: string[]): Recording => {
				const scripts = [{ functions: ['main', 'onClick', 'check', 'save', 'render', 'draw'] }];
				const lines = clicks([...times(renders, render), ...calls, ...times(renders % 2, draw)], [...render, ...calls]);
				return writeTraceWith({ scripts }, 'T script 0 0 1 0', '>app.js', '+1 on:click', '<', '.', ...lines.slice(1));
			};
			const a = [2, 5, 3, 4, 7].map((renders) => record(renders, ...check, ...save));
			const b = [3, 6, 2, 7, 5].map((renders) => record(renders, ...save));
			for (const order of [a, a.toReversed()]) {
				const { verdict, findings } = compareRecordings(order, b);
				expect(verdict).toBe('diverged');
				expect(findings.map(findingText)).toEqual(['missing in onClick after render, a: check, in a loop']);
				expect(findings[0]).toMatchObject({ loop: 'callback', counts: { a: [2, 2], b: [0, 0] } });
			}
			expect(
				compareRecordings(
					a,
					[6, 2, 3, 5, 4].map((renders) => record(renders, ...check, ...save)),
				),
			).toMatchObject({
				verdict: 'equivalent',
				findings: [],
			});
		});

		describe('and makes the same calls in other runs', () => {
			/** Two clicks. Each one calls `onClick`, and `flush` in a microtask. */
			const run = (onClick: string[], flush: string[], ...others: string[]): string[] => [
				'+1 on:click',
				'+9 on:scroll',
				...[2, 3].flatMap((id) => [
					'T on:click 1 0 2 9',
					...call('onClick', `+${id} then`, ...onClick),
					'.',
					`T then ${id} 0 2 9`,
					...call('flush', ...flush),
					'.',
				]),
				...others,
			];
			const [update, updateAndRender] = [call('update'), call('update', ...render)];
			const scroll = (...calls: string[]): string[] => ['T on:scroll 9 0 3 9', ...call('onScroll', ...calls), '.'];

			it('names the call first that only one version makes, and then what is probably a result of it', () => {
				const a = run([...check, ...updateAndRender], update, ...scroll(...draw));
				const { findings } = compareMain(a, run(update, updateAndRender, ...scroll()));
				expect(findings.map(findingText)).toEqual([
					'missing in onClick after flush, a: check, in a loop',
					'missing in onScroll, a: draw',
					'missing in update, a: render, in a loop',
					'extra in update, b: render, in a loop',
				]);
				expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, undefined, 0, 0]);
			});

			it('leads to the first cause in one step', () => {
				const a = run([...check, ...updateAndRender], [...update, ...save]);
				const { findings } = compareMain(a, run(update, updateAndRender));
				// `save` is missing after `render` ran.
				expect(findings.map(findingText).slice(2)).toEqual([
					'extra in update, b: render, in a loop',
					'missing in flush after update, a: save, in a loop',
				]);
				expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, 0, 0, 0]);
			});

			it("doesn't blame anything if there is no other difference before it", () => {
				const { findings } = compareMain(
					run(updateAndRender, update, ...scroll(...draw)),
					run(update, updateAndRender, ...scroll()),
				);
				expect(findings.map(findingText)).toEqual([
					'missing in update, a: render, in a loop',
					'extra in update, b: render, in a loop',
					'missing in onScroll, a: draw',
				]);
				expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, undefined, undefined]);
			});
		});

		it('needs many recordings for a small difference in the number of calls', () => {
			const record = (renders: number, saves: number): Recording => {
				const scripts = [{ functions: ['main', 'onClick', 'save', 'render'] }];
				const lines = clicks([...times(renders, render)], [...times(saves, [...save, ...render])]);
				return writeTraceWith({ scripts }, 'T script 0 0 1 0', '>app.js', '+1 on:click', '<', '.', ...lines.slice(1));
			};
			const a = [2, 4, 3, 5, 6].map((renders) => record(renders, 5));
			const b = [3, 2, 6, 4, 5].map((renders) => record(renders, 6));
			const few = compareRecordings(a.slice(0, 3), b.slice(0, 3));
			expect(few).toMatchObject({ verdict: 'inconclusive', findings: [] });
			expect(few.notes).toEqual([expect.stringContaining('Record each version at least 5 times to find out.')]);
			// It's not gone either.
			const thorough = compareThoroughly(a.slice(0, 3), b.slice(0, 3)).findings;
			expect(thorough.map(findingText)).toEqual(['count in onClick after render, a: save, b: save, in a loop']);
			const { verdict, findings } = compareRecordings(a, b);
			expect(verdict).toBe('diverged');
			expect(findings.map(findingText)).toEqual(['count in onClick after render, a: save, b: save, in a loop']);
			expect(findings[0]!.counts).toEqual({ a: [5, 5], b: [6, 6] });
		});

		it.each([
			['first', 0],
			['middle', 1],
			['last', 2],
		])('has one finding if the %s iteration of a loop with an await is different', (_, failing) => {
			const load = (fail: boolean): string[] => call('loadPage', ...(fail ? call('skip') : call('add')));
			const run = (failingPage: number): string[] => [
				'>loadAll~1',
				'|1',
				'<',
				...[0, 1, 2].flatMap((page) => [
					'T await 0 0 2 9',
					'^1',
					...load(page === failingPage),
					page === 2 ? '<~1' : '|1',
					'.',
				]),
			];
			const names = ['main', 'loadAll', 'loadPage', 'skip', 'add'];
			const record = (failingPage: number): Recording => {
				const [start, , end, ...rest] = run(failingPage);
				return writeTraceWith(
					{ scripts: [{ functions: names }] },
					'T script 0 0 1 0',
					'>app.js',
					start!,
					'|1',
					end!,
					'<',
					'.',
					...rest,
				);
			};
			const { findings } = compareRecordings(repeat(record(-1)), repeat(record(failing)));
			expect(findings.map(findingText)).toEqual(['replaced in loadPage, a: add, b: skip, in a loop']);
			expect(findings[0]!.loop).toBe('await');
		});

		it('is not about the number of calls if both versions make equally many', () => {
			const loadAll = (...iterations: string[][]): string[] => [
				'>loadAll~1',
				...iterations.flatMap((calls, index) => ['|1', index === 0 ? '<' : '.', ...resume, ...calls]),
				'<~1',
				'.',
			];
			const load = call('load');
			const oneByOne = loadAll(load, load, load, load);
			const inPairs = loadAll([...load, ...load], [...load, ...load]);
			const { findings } = compareMain(oneByOne, inPairs, { recordings: 5 });
			expect(findings.map(findingText)).toEqual(['extra in loadAll after load, b: load, in a loop']);
			expect(findings[0]!.counts).toEqual({ a: [4, 4], b: [4, 4] });
		});

		it('comes in the order in which it diverged, but timers come last', () => {
			const listener = (...calls: string[]): string[] => clicks(calls, calls).slice(1);
			const later = (...calls: string[]): string[] => ['T on:load 2 0 3 9', '>onLoad', ...calls, '<', '.'];
			const [a, b] = [check, save].map((calls) => [
				'+1 on:click',
				'+2 on:load',
				...listener(...calls),
				...later(...calls),
			]);
			expect(compareMain(a!, b!).findings.map(findingText)).toEqual([
				'replaced in onClick, a: check, b: save, in a loop',
				'replaced in onLoad, a: check, b: save',
			]);
			const [timerA, timerB] = [a!, b!].map((lines) => lines.map((line) => line.replace('on:click', 'interval')));
			expect(compareMain(timerA!, timerB!).findings.map(({ in: place }) => stepText(place))).toEqual([
				'onLoad',
				'onClick',
			]);
		});

		it('says how often calls ran if that is all that differs', () => {
			const polls = (count: number): string[] => [
				'+1 interval',
				...times(count, ['T interval 1 0 2 9', ...call('poll', ...call('send')), '.']),
			];
			const { verdict, findings, repeats } = compareMain(polls(3), polls(300));
			// `send` also runs more often, but only because `poll` does.
			expect({ verdict, findings }).toEqual({ verdict: 'equivalent', findings: [] });
			expect(repeats.map(({ in: place, fn, a, b }) => [stepText(place), fn.name, a, b])).toEqual([
				['main', 'poll', [3, 3], [300, 300]],
			]);
			expect(compareMain(polls(3), polls(3)).repeats).toEqual([]);
		});

		it('says how often a function ran that schedules itself', () => {
			const poll = (count: number): string[] => [
				'>poll',
				...call('send'),
				'+1 timeout',
				'<',
				...Array.from({ length: count }, (_, index) => [
					`T timeout ${index + 1} 0 ${index + 2} 9`,
					'>poll',
					...call('send'),
					...(index < count - 1 ? [`+${index + 2} timeout`] : []),
					'<',
					'.',
				]).flat(),
			];
			const { verdict, repeats } = compareMain(poll(3), poll(200));
			expect(verdict).toBe('equivalent');
			expect(repeats.map(({ in: place, fn, a, b }) => [stepText(place), fn.name, a, b])).toEqual([
				['poll', 'poll', [3, 3], [200, 200]],
			]);
		});

		it('comes with a note that its return values are not compared', () => {
			const values = { values: true };
			const twice = (first: string): string[] => clicks(['>check', `<=${first}`], ['>check', '<=2']);
			const { notes, findings } = compareMain(twice('1'), twice('3'), values);
			expect(findings).toEqual([]);
			expect(notes).toEqual([expect.stringContaining('The return values of 2 of 3 different calls were not compared')]);
			expect(compareMain(call('check'), call('check'), values).notes).toEqual([]);
		});
	});

	it('finds a missing await', () => {
		const submit = (isWaiting: boolean): string[] =>
			isWaiting
				? ['>submit~1', ...call('save'), '|1', '<', 'T await 0 0 2 9', '^1', ...call('close'), '<~1', '.']
				: ['>submit~1', ...call('save'), ...call('close'), '<~1', '<'];
		const report = compareMain(submit(true), submit(false));
		expect(report.verdict).toBe('diverged');
		expect(report.findings.map(findingText)).toEqual(['await in submit after save, a: close, b: close']);
		expect(report.findings[0]!.waitsIn).toBe('a');
	});

	it('says that a mode schedules a function instead of calling it', () => {
		const scheduled = ['+1 then', ...call('load'), 'T then 1 0 2 9', ...call('show'), '.'];
		const { findings } = compareMain([...call('show'), ...call('load')], scheduled);
		expect(findings.map(findingText)).toEqual(['replaced in main, a: show, b: show']);
		expect(findings[0]!.scheduledAs).toEqual({ b: 'then' });
	});

	describe('a listener that runs inside of a call in one version only', () => {
		const load = (id: number, ...inside: string[]): string[] => [`T on:load ${id} 0 3 9`, ...inside, '.'];
		/** The top level calls `main`, which adds the listeners. A click calls `remove`. */
		const record = (ids: number[], afterClick: string[], ...insideOfRemove: string[]): Recording =>
			writeTraceWith(
				{ scripts: [{ functions: ['main', 'onClick', 'remove', 'onLoad', 'onReady', '$run'] }] },
				'T script 0 0 1 0',
				'>app.js',
				...call('main', ...ids.map((id) => `+${id} on:load`), '+9 on:click'),
				'<',
				'.',
				'T on:click 9 0 2 9',
				...call('onClick', ...call('remove', ...insideOfRemove)),
				'.',
				...afterClick,
			);
		const [onLoad, onReady] = [load(1, ...call('onLoad')), load(2, ...call('onReady'))];
		const compare = (a: Recording, b: Recording): Finding[] =>
			compareRecordings(repeat(a), repeat(b), { transparent: isTransparent }).findings;

		it('is one finding', () => {
			const nested = record([1], [], ...onLoad);
			const alone = record([1], onLoad);
			for (const [findings, side, other] of [
				[compare(nested, alone), 'a', 'b'],
				[compare(alone, nested), 'b', 'a'],
			] as const) {
				expect(findings.map(findingText)).toEqual(['nested in remove, a: onLoad, b: onLoad']);
				expect(findings[0]).toMatchObject({ side, scheduledAs: { [other]: 'on:load' } });
				expect(findings[0]!.path.map(stepText)).toContain('onClick');
				expect(findings[0]!.scope).toBeUndefined();
			}
			const wrapped = record([1], [], ...load(1, ...call('$run', ...call('onLoad'))));
			expect(compare(wrapped, alone).map(findingText)).toEqual(['nested in remove, a: onLoad, b: onLoad']);
		});

		it('is only true for some calls if the other version does it too in another one', () => {
			const press = ['T event:keydown 0 0 4 9 a#x', ...call('remove', ...load(3, ...call('onLoad'))), '.'];
			const [a, b] = [record([1, 3], press, ...onLoad), record([1, 3], [...onLoad, ...press])];
			for (const findings of [compare(a, b), compare(b, a)]) {
				expect(findings.map(findingText)).toEqual(['nested in remove, a: onLoad, b: onLoad']);
				expect(findings[0]!.scope).toBe('some-calls');
			}
			// What both versions run on its own doesn't matter.
			const other = load(3, ...call('onLoad'));
			const [finding] = compare(record([1, 3], other, ...onLoad), record([1, 3], [...onLoad, ...other]));
			expect(findingText(finding!)).toBe('nested in remove, a: onLoad, b: onLoad');
			expect(finding!.scope).toBeUndefined();
		});

		it('is one finding for each listener', () => {
			const findings = compare(record([1, 2], [], ...onLoad, ...onReady), record([1, 2], [...onLoad, ...onReady]));
			expect(findings.map(findingText)).toEqual([
				'nested in remove, a: onLoad, b: onLoad',
				'nested in remove, a: onReady, b: onReady',
			]);
		});

		it('is not mixed up with another listener that calls the same function', () => {
			const again = load(3, ...call('onLoad'));
			// The third listener never runs in A.
			const both = compare(record([1, 3], [], ...onLoad), record([1, 3], [...onLoad, ...again]));
			expect(both.map(findingText)).toEqual(['not-fired in main, b: onLoad', 'nested in remove, a: onLoad, b: onLoad']);
			// Each version runs another one of the two.
			const one = compare(record([1, 3], [], ...again), record([1, 3], onLoad));
			expect(one.map(findingText)).toEqual(['nested in remove, a: onLoad, b: onLoad']);
		});

		it('is something else than a direct call, or a listener that never runs', () => {
			const [nested, called] = [record([1], [], ...onLoad), record([1], [], ...call('onLoad'))];
			expect(compare(called, record([1], onLoad)).map(findingText)).toEqual([
				'not-fired in main, b: onLoad',
				'missing in remove, a: onLoad',
			]);
			expect(compare(nested, record([1], [])).map(findingText)).toEqual(['missing in remove, a: onLoad']);
		});
	});

	describe('the code of the function with the difference', () => {
		/** `load` calls `show` in A only. */
		const compareCode = (codeA: string, codeB: string): Finding => {
			const record = (code: string, ...calls: string[]): Recording => {
				const lines = ['T script 0 0 1 0', '>app.js', ...call('load', ...calls), '<', '.'];
				const recording = writeTraceWith({ scripts: [{ functions: ['show', 'load'] }] }, ...lines);
				const source = `function show() {}\n${code}`;
				return { ...recording, scripts: [describeScript(source, 'https://example.test/app.js')] };
			};
			const { findings } = compareRecordings(repeat(record(codeA, ...call('show'))), repeat(record(codeB)));
			expect(findings.map(findingText)).toEqual(['missing in load, a: show']);
			return findings[0]!;
		};

		it('is mentioned if it changed', () => {
			const [before, after] = ['function load(id) { show(id); }', '\nfunction load(id) { if (id) show(id); }'];
			expect(compareCode(before, after).changed).toMatchObject({ name: 'load', location: { line: 3 } });
		});

		it("isn't mentioned if only a function inside of it changed, or the names of variables", () => {
			const load = (inside: string): string => `function load(id) { const view = () => ${inside}; show(id); }`;
			for (const other of [load('id'), load('id + 1'), load('id').replaceAll('id', 'e')]) {
				expect(compareCode(load('id'), other).changed).toBeUndefined();
			}
		});
	});

	it('finds a missing await in a loop', () => {
		const wait = ['|1', '.', ...resume];
		/** `await load(); await sleep();` in a loop, or the same without the second `await`. */
		const retry = (...afterSleep: string[]): string[] => {
			const again = [...call('sleep'), ...afterSleep, ...call('load')];
			return ['>retry~1', ...call('load'), '|1', '<', ...resume, ...again, ...wait, ...again, '<~1', '.'];
		};
		const { findings } = compareMain(retry(...wait), retry());
		expect(findings.map(findingText)).toEqual(['await in retry after sleep, a: load, b: load, in a loop']);
	});

	describe('loops around an await', () => {
		/** `*2` repeats the call before it two more times. */
		const callAll = (names: string[]): string[] =>
			names.flatMap((name) => (name.startsWith('*') ? [name] : call(name)));
		/** An async function that makes the first calls at once, and the others each time after an `await`. */
		const main = ([first, ...others]: string[][]): string[] => [
			'>run~1',
			...callAll(first!),
			...others.flatMap((names, index) => ['|1', index === 0 ? '<' : '.', ...resume, ...callAll(names)]),
			'<~1',
			others.length === 0 ? '<' : '.',
		];
		const compareLoops = (a: string[][], b: string[][]): DiffReport => compareMain(main(a), main(b), { recordings: 5 });
		// `for (const id of ids) await save(id); done();`
		const save = [['save'], ['save'], ['save'], ['done']];
		const twice = [['save', 'save'], ['save', 'save'], ['save', 'save'], ['done']];

		it.each<[string, string[][], string[][], string[]]>([
			['makes the next call without waiting', save, [['save', '*2', 'done']], ['save']],
			// `for (const id of ids) show(await load(id));` and `(await Promise.all(ids.map(load))).forEach(show);`
			[
				'makes all its calls at the start',
				[['load'], ['show', 'load'], ['show', 'load'], ['show']],
				[
					['load', 'load', 'load'],
					['show', 'show', 'show'],
				],
				['load', 'show'],
			],
		])('are found if one %s', (_, a, b, names) => {
			const expected = names.map((name) => `await in run after ${name}, a: ${name}, b: ${name}, in a loop`);
			for (const [report, waitsIn] of [[compareLoops(a, b), 'a'] as const, [compareLoops(b, a), 'b'] as const]) {
				expect(report.verdict).toBe('diverged');
				expect(report.findings.map(findingText)).toEqual(expected);
				expect(report.findings.map((finding) => finding.waitsIn)).toEqual(names.map(() => waitsIn));
			}
		});

		it.each<[string, string[][], string[][], string[]]>([
			['makes more calls in each iteration', save, twice, ['count in run after save, a: save, b: save, in a loop']],
			['makes more calls at once', save, [twice.flat()], ['count in run after save, a: save, b: save']],
			[
				'sometimes waits',
				twice,
				[['save'], ['save', 'save', 'save', 'save', 'save'], ['done']],
				['await in run after save, a: save, b: save, in a loop', 'extra in run after save, b: save'],
			],
		])('are not only about the await if the other one %s', (_, a, b, expected) => {
			expect(compareLoops(a, b).findings.map(findingText)).toEqual(expected);
		});
	});

	it('says which function waited before a call', () => {
		const waiting = (before: string, after: string): string[] =>
			[
				'>load~1',
				call('render', ...call(before)),
				'|1',
				'<',
				resume,
				call('render', ...call(after)),
				'<~1',
				'.',
			].flat();
		const pathOf = (a: string[], b: string[]): string[] => compareMain(a, b).findings[0]!.path.map(stepText);
		const callers = ['render', 'load', '~await', 'main', '(top level)', 'script app.js'];
		expect(pathOf(waiting('same', 'show'), waiting('same', 'hide'))).toEqual(callers);
		// Before the `await`, all functions are still on the stack.
		expect(pathOf(waiting('show', 'same'), waiting('hide', 'same'))).not.toContain('~await');
	});

	it('says so if the function with the difference waited before', () => {
		const load = (...after: string[]): string[] =>
			['>load~1', call('fetchIt'), '|1', '<', resume, call('same'), after, '<~1', '.'].flat();
		const pathOf = (a: string[], b: string[]): string[] => compareMain(a, b).findings[0]!.path.map(stepText);
		const callers = ['load', '~await', 'main', '(top level)', 'script app.js'];
		expect(pathOf(load(...call('show')), load())).toEqual(callers);
		expect(pathOf(load(...call('show')), load(...call('hide')))).toEqual(callers);
	});

	it('finds the await of a call that is also made before it', () => {
		const load = (after: string): string[] =>
			[
				'>load~1',
				call('render', ...call('same')),
				'|1',
				'<',
				resume,
				call('render', ...call(after)),
				'<~1',
				'.',
			].flat();
		const { findings } = compareMain(load('same'), load('other'));
		expect(findings[0]!.path.map(stepText)).toContain('~await');
	});

	it('ignores whether a loop starts with an await, because each iteration can have one or not', () => {
		const start = ['>poll~1', '|1', '<', ...resume, ...call('load'), '|1', '.'];
		const startWithoutAwait = ['>poll~1', ...call('load'), '|1', '<'];
		const again = [...resume, ...call('load'), '<~1', '.'];
		expect(compareMain([...start, ...again], [...startWithoutAwait, ...again]).verdict).toBe('equivalent');
	});

	it('looks for the reason in what happened while a function waited', () => {
		const start = ['>start~1', ...call('load'), '+1 on:load', '|1', '<'];
		const onLoad = (...calls: string[]): string[] => ['T on:load 1 0 2 9', ...call('onLoad', ...calls), '.'];
		const goOn = [...resume, ...call('finish'), '<~1', '.'];
		// `finish` is missing because `start` still waits for `show`.
		const { findings } = compareMain([...start, ...onLoad(...call('show')), ...goOn], [...start, ...onLoad()]);
		expect(findings.map(findingText)).toEqual([
			'missing in onLoad, a: show',
			'missing in start after onLoad, a: finish',
		]);
		// Here `start` didn't wait in B, so that's where the versions diverge.
		const [enter, ...rest] = [...start, ...onLoad(...call('show')), ...goOn];
		const stopped = compareMain([enter!, ...rest], [enter!, ...call('load'), '+1 on:load', '<~1', ...onLoad()]);
		expect(stopped.findings.map(findingText)).toEqual([
			'missing in start after onLoad, a: finish',
			'missing in onLoad, a: show',
		]);
	});

	it('looks for the reason in what happened before a callback should have run', () => {
		const load = (...calls: string[]): string[] => ['T on:load 2 0 2 9', ...call('onLoad', ...calls), '.'];
		const { findings } = compareMain(
			['+1 timeout', '+2 on:load', ...load(...call('show')), 'T timeout 1 0 3 9', ...call('hide'), '.'],
			['+1 timeout', '+2 on:load', ...load()],
		);
		expect(findings.map(findingText)).toEqual(['missing in onLoad, a: show', 'not-fired in main, a: hide']);
	});

	it('does not take a function that ran less often for the reason', () => {
		// In B, `frame` happens to run first. `open` never gets to `show` there, because `second` doesn't call it.
		const second = (...calls: string[]): string[] => ['T on:load 1 0 2 9', ...call('second', ...calls), '.'];
		const frame = (...calls: string[]): string[] => ['T raf 2 0 3 9', ...call('frame', ...calls), '.'];
		const start = ['+1 on:load', '+2 raf', ...call('open')];
		const { findings } = compareMain(
			[...start, ...second(...call('open', ...call('show'))), ...frame(...call('draw'))],
			[...start, ...frame(), ...second()],
		);
		expect(findings.map(findingText)).toEqual([
			'missing in second, a: open',
			'missing in open, a: show',
			'missing in frame, a: draw',
		]);
	});

	describe('callbacks that are no longer canceled', () => {
		const run = (kind: string, name: string): string[] => [`T ${kind} 1 0 2 9`, ...call(name), '.'];

		it('are found if they never ran', () => {
			const debounce = (...cancel: string[]): string[] => ['+1 timeout', ...cancel, ...call('load')];
			const { findings } = compareMain(debounce('-1'), debounce());
			expect(findings.map(findingText)).toEqual(['canceled in main']);
			expect(findings[0]!.side).toBe('a');
			expect(findings[0]!.path.slice(0, 2).map(stepText)).toEqual(['~timeout', 'main']);
		});

		it.each(['interval', 'on:click'])('are found if they ran before: %s', (kind) => {
			const stop = (...cancel: string[]): string[] => ['T on:load 2 0 3 9', ...call('stop', ...cancel), '.'];
			const lines = [`+1 ${kind}`, '+2 on:load', ...run(kind, 'tick'), ...run(kind, 'tick')];
			const { verdict, findings } = compareMain([...lines, ...stop('-1')], [...lines, ...stop()]);
			expect(verdict).toBe('diverged');
			expect(findings.map(findingText)).toEqual(['canceled in main, a: tick']);
			expect(compareMain([...lines, ...stop('-1')], [...lines, ...stop('-1')]).verdict).toBe('equivalent');
		});

		it('are found if they are native functions', () => {
			const lines = ['+1 interval', 'T interval 1 0 2 9', '.', '+2 on:load', 'T on:load 2 0 3 9'];
			const [a, b] = [call('stop', '-1'), call('stop')].map((stop) => [...lines, ...stop, '.']);
			expect(compareMain(a!, b!).findings.map(findingText)).toEqual(['canceled in main']);
		});

		it.each([
			['', ['+1 on:click']],
			[
				' of the last target',
				[...call('$addEventListener', '+3 on:click', '+1 on:click'), ...call('$removeOne', '-3')],
			],
		])('come after the reason why nobody canceled them%s', (_, add) => {
			const lines = [...add, '+2 on:load', ...run('on:click', 'onClick'), 'T on:load 2 0 3 9'];
			const close = (isClosing: boolean): string[] =>
				call('onLoad', ...(isClosing ? [...call('close'), '-1'] : call('wait')));
			const { findings } = compareMain([...lines, ...close(true), '.'], [...lines, ...close(false), '.']);
			expect(findings.map(findingText)).toEqual([
				'replaced in onLoad, a: close, b: wait',
				'canceled in main, a: onClick',
			]);
		});

		it("don't change when the call after them happened", () => {
			const main = (...calls: string[]): string[] => {
				const start = ['+1 on:click', ...calls, '+2 on:load'];
				return [...start, ...run('on:click', 'onClick'), 'T on:load 2 0 2 9'];
			};
			const { findings } = compareMain(
				[...main(...call('load')), ...call('onLoad', ...call('show')), '-1', '.'],
				[...main(), ...call('onLoad'), '-1', '.'],
			);
			expect(findings.map(findingText)).toEqual([
				'missing in main after onClick, a: load',
				'missing in onLoad, a: show',
			]);
		});

		/** The application stops something when the page has loaded. */
		const stop = (...lines: string[]): string[] => ['T on:load 9 0 3 9', ...call('stop', ...lines), '.'];

		it.each<[string, string[]]>([
			['never ran', []],
			['ran before', run('on:click', 'onClick')],
		])('are found if a framework adds a listener to several targets, and it %s', (_, ran) => {
			const add = call('$addEventListener', '+1 on:click', '+2 on:click');
			const verdictFor = (...remove: string[]): string => {
				const a = ['+1 on:click', '+9 on:load', ...ran, ...stop('-1')];
				const b = [...add, '+9 on:load', ...ran, ...stop(...call('$removeEventListener', ...remove))];
				return compareMain(a, b, { recordings: 5 }).verdict;
			};
			expect(verdictFor('-1', '-2')).toBe('equivalent');
			// The listener would still run for events of the target that the framework forgets.
			expect([verdictFor('-1'), verdictFor('-2'), verdictFor()]).toEqual(['diverged', 'diverged', 'diverged']);
		});

		it.each<[string, string[]]>([
			['stops itself', ['T interval 1 0 2 9', ...call('$tick', '-1'), '.', ...stop()]],
			['is never needed', ['T await 0 0 2 9', ...call('$onResponse', '-1'), '.', ...stop()]],
			['ends with it', ['T interval 1 0 2 9', ...call('$tick'), '.', ...stop(...call('$unmount', '-1'))]],
		])("are ignored if a framework's own timer %s", (_, lines) => {
			const a = [...call('$mount'), '+9 on:load', ...stop()];
			const b = [...call('$mount', '+1 interval'), '+9 on:load', ...lines];
			expect(compareMain(a, b, { recordings: 5 })).toMatchObject({ verdict: 'equivalent', findings: [] });
		});
	});

	it('puts the own code of the application before its libraries', () => {
		const url = 'https://example.test/node_modules/react/index.js';
		const scripts = [{ url, functions: ['render', 'fast', 'slow'] }, { functions: ['App', 'load', 'save'] }];
		const record = (inLibrary: string, own: string): Recording =>
			writeTraceWith(
				{ scripts },
				'T script 0 0 1 0',
				'>app.js',
				...call('render', ...call(inLibrary), ...call('App', ...call(own))),
				'<',
				'.',
			);
		const { findings, notes } = compareRecordings(repeat(record('fast', 'load')), repeat(record('slow', 'save')));
		expect(findings.map(findingText)).toEqual([
			'replaced in App, a: load, b: save',
			'replaced in render, a: fast, b: slow',
		]);
		expect(notes).toEqual([]);
		const inLibrary = compareRecordings(repeat(record('fast', 'load')), repeat(record('slow', 'load')));
		expect(inLibrary.findings.map(findingText)).toEqual(['replaced in render, a: fast, b: slow']);
	});

	it('says that a listener came after its event', () => {
		const ran = ['+1 on:load', ...call('load'), 'T on:load 1 0 2 9', ...call('show'), '.'];
		const late = ['+1 on:load', '?1', ...call('load')];
		const { findings } = compareMain(ran, late);
		expect(findings.map(findingText)).toEqual(['not-fired in main, a: show']);
		expect(findings[0]!.tooLate).toEqual({ in: 'b', event: 'load' });
		expect(compareMain(late, ran).findings[0]!.tooLate).toEqual({ in: 'a', event: 'load' });
		expect(compareMain(ran, late.toSpliced(1, 1)).findings[0]!.tooLate).toBeUndefined();
		// It's no difference by itself.
		expect(compareMain(late, late.toSpliced(1, 1)).verdict).toBe('equivalent');
	});

	describe('a script that only one mode loads', () => {
		const url = 'https://example.test/shell.js';
		const app = { functions: ['navigate', 'dispatch', 'update', 'show', 'save'] };
		/** An application in an app shell that listens to what the application does. */
		const inShell = (...navigate: string[]): Recording =>
			writeTraceWith(
				{ scripts: [app, { url, functions: ['onNavigate'] }] },
				'T script 0 0 1 0',
				'>shell.js',
				'+1 on:popstate',
				'<',
				'.',
				'T script 0 0 1 0',
				'>app.js',
				...call('navigate', ...navigate),
				...call('update'),
				'<',
				'.',
			);
		const alone = (...navigate: string[]): Recording =>
			writeTraceWith(
				{ scripts: [app] },
				'T script 0 0 1 0',
				'>app.js',
				...call('navigate', ...navigate),
				...call('update', ...call('show')),
				'<',
				'.',
			);
		const onNavigate = ['T on:popstate 1 0 1 0', ...call('onNavigate'), '.'];

		it('explains why its functions run in code that both modes have', () => {
			const { findings } = compareRecordings(repeat(alone()), repeat(inShell(...onNavigate)));
			expect(findings.map(findingText)).toEqual([
				'missing in update, a: show',
				'extra in the page, b: (top level)',
				'extra in navigate, b: onNavigate',
			]);
			expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, undefined, 1]);
			expect(findings.map(({ doubt }) => doubt)).toEqual([undefined, 'extra-code', 'extra-code']);
			// The other version may have failed to load it.
			const missing = compareRecordings(repeat(inShell(...onNavigate)), repeat(alone())).findings;
			expect(missing.map(({ doubt }) => doubt)).toEqual([undefined, undefined, undefined]);
		});

		it('does not hide what the code does itself at the same place', () => {
			const { findings } = compareRecordings(repeat(alone(...call('save'))), repeat(inShell(...onNavigate)));
			expect(findings.map(findingText)).toEqual([
				'missing in navigate, a: save',
				'missing in update, a: show',
				'extra in the page, b: (top level)',
				'extra in navigate, b: onNavigate',
			]);
			expect(findings[3]!.consequenceOf).toBe(2);
		});

		it('is less important than a function that changed to call it', () => {
			const changed = inShell(...onNavigate);
			for (const { functions } of changed.scripts) {
				for (const fn of functions) if (fn.name === 'navigate') fn.textHash = 'changed';
			}
			changed.scripts[0]!.hash = 'changed';
			const { findings } = compareRecordings(repeat(alone()), repeat(changed));
			expect(findings.map(findingText)).toEqual([
				'extra in navigate, b: onNavigate',
				'missing in update, a: show',
				'extra in the page, b: (top level)',
			]);
			expect(findings.map(({ doubt }) => doubt)).toEqual([undefined, undefined, 'extra-code']);
			expect(findings.map(({ consequenceOf }) => consequenceOf)).toEqual([undefined, undefined, undefined]);
		});
	});

	describe('a call that happens only once in a library, in a listener that runs several times', () => {
		const url = 'https://example.test/node_modules/react/index.js';
		const functions = ['onClick', 'onMove', 'priority', 'priorityOf', 'leave'];
		/** The mouse enters another element in some recordings, so there's always noise somewhere else. */
		const record = (moves: number, ...inPriority: string[]): Recording =>
			writeTraceWith(
				{ scripts: [{ url, functions }, { functions: [] }] },
				'T script 0 0 1 0',
				'>app.js',
				'+1 on:click',
				'+2 on:move',
				'<',
				'.',
				'T on:click 1 0 2 9',
				...call('onClick', ...call('priority', ...inPriority)),
				'.',
				'T on:click 1 0 3 9',
				...call('onClick'),
				'.',
				'T on:move 2 0 4 9',
				...call('onMove', ...(moves > 0 ? call('leave') : [])),
				'.',
			);
		const moves = [0, 1, 1, 0, 1];
		const a = moves.map((count) => record(count, ...call('priorityOf')));
		const b = moves.map((count) => record(count));

		it('is a difference if it is always at the same place', () => {
			const { verdict, findings, noise } = compareRecordings(a, b);
			expect(verdict).toBe('diverged');
			expect(findings.map(findingText)).toEqual(['missing in priority, a: priorityOf, in a loop']);
			expect(noise).toHaveLength(1);
		});

		it('can be a coincidence with fewer recordings, or if not all recordings have it', () => {
			expect(compareRecordings(a.slice(1), b.slice(1)).findings).toEqual([]);
			expect(compareRecordings([record(1), ...a.slice(1)], b).findings).toEqual([]);
			expect(compareRecordings(a, [...b.slice(1), a[0]!]).findings).toEqual([]);
		});
	});

	it('names the function of the application whose error a library catches', () => {
		const url = 'https://example.test/node_modules/react/index.js';
		const scripts = [{ url, functions: ['renderRoot', 'renderWithHooks'] }, { functions: ['App', 'load'] }];
		const record = (...lines: string[]): Recording =>
			writeTraceWith(
				{ scripts },
				'T script 0 0 1 0',
				'>app.js',
				...call('renderRoot', ...call('renderWithHooks', ...call('App', ...call('load'))), ...lines),
				'<',
				'.',
			);
		const { findings } = compareRecordings(repeat(record()), repeat(record('!')));
		expect(findings.map(findingText)).toEqual(['outcome in renderRoot after renderWithHooks, b: App']);
	});

	it('is inconclusive if only one mode always has an error that nobody caught', () => {
		const record = (...messages: string[]): Recording =>
			writeTraceWith(
				{ errors: messages.map((message) => ({ message, url: 'https://example.test/app.js', line: 7 })) },
				'T script 0 0 1 0',
				'>app.js',
				'<',
				'.',
			);
		const { verdict, notes } = compareRecordings(
			repeat(record('Both 1')),
			[1, 2, 3].map((id) => record('Both 2', `TypeError: x${id} is not a function`)),
		);
		expect(verdict).toBe('inconclusive');
		expect(notes).toEqual([
			"An error that the application didn't catch only happened in B: TypeError: x1 is not a function (https://example.test/app.js:7).",
		]);
		const sometimes = [record('Sometimes'), record(), record()];
		expect(compareRecordings(repeat(record()), sometimes)).toMatchObject({ verdict: 'equivalent', notes: [] });
	});

	it('is inconclusive if the scenario only fails in one mode', () => {
		const record = (scenarioError?: string): Recording =>
			writeTraceWith(scenarioError === undefined ? {} : { scenarioError }, ...script());
		const [works, fails] = [record(), record('TimeoutError: no button')];
		const { verdict, notes } = compareRecordings(repeat(works), [works, fails, fails]);
		expect(verdict).toBe('inconclusive');
		expect(notes).toEqual([
			'The scenario failed in none of A, and in 2 of 3 recordings of B: TimeoutError: no button.',
		]);
		expect(compareRecordings([works, works, fails], [works, fails, fails]).verdict).toBe('equivalent');
	});

	it('shows the surroundings in a recording that is like most others', () => {
		const [typical, unusual] = [writeTrace(...script('load', 'show')), writeTrace(...script('load'))];
		const { trees } = compareWithTrees([unusual, typical, typical], [typical, typical, unusual]);
		for (const tree of [trees.a, trees.b]) {
			expect([...tree].map(({ step }) => stepText(step))).toEqual(['script app.js', 'load', 'show']);
		}
	});

	it('reports scripts that always run in another order', () => {
		const names = ['a.js', 'b.js', 'c.js'];
		const runOn = (origin: string, order: string[]): Recording => {
			const scripts = names.map((name) => ({ url: `${origin}/${name}`, functions: [`in-${name}`] }));
			return writeTraceWith({ scripts }, ...order.flatMap((name) => ['T script 0 0 1 0', `>${name}`, '<', '.']));
		};
		const run = (...order: string[]): Recording => runOn('https://example.test', order);
		const report = compareRecordings(repeat(run('a.js', 'b.js', 'c.js')), repeat(run('b.js', 'c.js', 'a.js')));
		expect(report.verdict).toBe('equivalent');
		expect(report.reorderings.map(({ kind, a, b }) => [kind, a.map(stepText), b.map(stepText)])).toEqual([
			['scripts', ['script c.js', 'script b.js', 'script a.js'], ['script a.js', 'script c.js', 'script b.js']],
		]);
		const mixed = [run('a.js', 'b.js', 'c.js'), run('b.js', 'a.js', 'c.js'), run('b.js', 'c.js', 'a.js')];
		expect(compareRecordings(mixed, repeat(run('b.js', 'c.js', 'a.js'))).reorderings).toEqual([]);

		const elsewhere = runOn('https://b.test', ['b.js', 'c.js', 'a.js']);
		const [reordering] = compareRecordings(repeat(run('a.js', 'b.js', 'c.js')), repeat(elsewhere)).reorderings;
		expect(reordering!.a.map(stepText)).toEqual(['script c.js', 'script b.js', 'script a.js']);
		expect(reordering!.b.map(stepText)[0]).toBe('script https://b.test/a.js');
	});

	describe('verdict', () => {
		const a = writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '<', '.');
		const b = writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '>load', '<', '<', '.');

		it('is inconclusive when something differs in fewer than three recordings', () => {
			for (const [countA, countB, text] of [
				[1, 5, 'There is only 1 recording of A.'],
				[5, 2, 'There are only 2 recordings of B.'],
				[2, 2, 'There are only 2 recordings of each version.'],
			] as const) {
				const report = compareRecordings(repeat(a, countA), repeat(b, countB));
				expect(report.verdict).toBe('inconclusive');
				expect(report.findings).toHaveLength(1);
				expect(report.notes[0]).toContain(text);
			}
			expect(compareRecordings([a], [a])).toMatchObject({ verdict: 'equivalent', notes: [expect.any(String)] });
		});

		it('names the reasons for no clear answer before other notes', () => {
			const inFirefox = (recording: Recording): Recording => ({
				...recording,
				info: { ...recording.info, browser: 'firefox' },
			});
			const { verdict, notes } = compareRecordings([a], repeat(inFirefox(b)));
			expect(verdict).toBe('inconclusive');
			expect(notes).toEqual([
				expect.stringContaining('There is only 1 recording of A.'),
				expect.stringContaining('different browsers'),
			]);

			const fails = (recording: Recording): Recording => ({
				...recording,
				info: { ...recording.info, scenarioError: 'no button' },
			});
			const failing = compareRecordings(repeat(a), repeat(fails(inFirefox(a))));
			expect(failing.verdict).toBe('inconclusive');
			expect(failing.notes[0]).toContain('The scenario failed');
			// The calls differ too, so there's a clear answer.
			expect(compareRecordings(repeat(a), repeat(fails(b))).verdict).toBe('diverged');
		});

		it('leaves out incomplete recordings, or says that they are a problem', () => {
			const incomplete = { ...b, info: { ...b.info, incomplete: true } };
			const enough = compareRecordings([...repeat(a), incomplete], repeat(a));
			expect(enough).toMatchObject({ verdict: 'equivalent', a: { recordings: 3 } });
			expect(enough.notes).toEqual(['1 of 4 recordings of A is incomplete, and was left out.']);

			const few = compareRecordings([...repeat(a, 2), incomplete], repeat(a));
			expect(few.verdict).toBe('inconclusive');
			expect(few.notes[0]).toContain('1 of 3 recordings of A is incomplete');
		});

		it('is inconclusive when only one mode has recorded a script', () => {
			const skipped = { ...a.scripts[0]!, id: 9, baseId: 99, hash: 'x', functions: [], skipped: 'syntax error' };
			const withSkipped = { ...a, scripts: [...a.scripts, skipped] };
			const one = compareRecordings(repeat(a), repeat(withSkipped));
			expect(one.verdict).toBe('inconclusive');
			expect(one.notes).toEqual([
				'These scripts ran without being recorded in B only: https://example.test/app.js (syntax error).',
			]);
			const both = compareRecordings(repeat(withSkipped), repeat(withSkipped));
			expect(both.verdict).toBe('equivalent');
			expect(both.notes[0]).toContain('in both versions');
		});

		it('is inconclusive when nothing was recorded', () => {
			const empty = writeTrace();
			expect(compareRecordings(repeat(empty), repeat(empty)).verdict).toBe('inconclusive');
			expect(() => compareRecordings([], [a])).toThrow('at least one recording');
		});

		it('comes with notes about different settings', () => {
			const other = { ...a, info: { ...a.info, browser: 'firefox', options: { virtualClock: false, values: true } } };
			const { notes, verdict } = compareRecordings(repeat(a), repeat(other));
			expect(verdict).toBe('equivalent');
			expect(notes).toEqual([
				'Return values were not compared, because only some of the recordings have them.',
				expect.stringContaining('virtual clock'),
				'The recordings were made with different browsers: unknown browser, firefox.',
			]);
		});

		it('comes with a note about varied latency', () => {
			const withOption = (varyLatency: boolean): Recording[] =>
				repeat({ ...a, info: { ...a.info, options: { ...a.info.options, varyLatency } } });
			const notesFor = (modeA: Recording[], modeB: Recording[]): string[] => compareRecordings(modeA, modeB).notes;
			expect(notesFor(withOption(true), withOption(true))).toEqual([expect.stringContaining('noise')]);
			const different = [expect.stringMatching(/^Only some of the recordings used --vary-latency/)];
			expect(notesFor(withOption(true), withOption(false))).toEqual(different);
			expect(notesFor(repeat(a), withOption(true))).toEqual(different);
			expect(notesFor(withOption(false), repeat(a))).toEqual([]);
		});
	});

	it('lists what only one mode has, without what is hidden', () => {
		const record = (...files: [string, string[]][]): Recording => {
			const scripts = files.map(([name, functions]) => ({ url: `https://example.test/${name}`, functions }));
			return writeTraceWith({ scripts }, 'T script 0 0 1 0', '>app.js', '<', '.');
		};
		const a = record(['app.js', ['load', 'old']], ['a.js', ['x']]);
		const b = record(['app.js', ['load']], ['b.js', ['y', 'z']], ['framework.js', ['$run', '$patch']]);
		const report = compareRecordings(repeat(a), repeat(b), {
			transparent: (script, fn) => isTransparent(script, fn) || script.url.endsWith('framework.js'),
		});
		expect(report.unmatched).toEqual({
			scriptsOnlyInA: ['https://example.test/a.js'],
			scriptsOnlyInB: ['https://example.test/b.js'],
			functionsOnlyInA: 3,
			functionsOnlyInB: 3,
		});
		expect(report.transparent).toEqual(['https://example.test/framework.js']);
	});

	it('gives the trees around the first finding', () => {
		const record = (...lines: string[]): Recording =>
			writeTraceWith(
				{ scripts: [{ functions: ['main', 'load', 'show', 'draw'] }] },
				'T script 0 0 1 0',
				'>app.js',
				'>main',
				'>load',
				'<',
				'*2',
				'+1 then',
				'<',
				'<',
				'.',
				'T then 1 0 1 1',
				'>show',
				...lines,
				'<',
				'.',
			);
		const { report, trees } = compareWithTrees(repeat(record('>draw', '<')), repeat(record()));
		expect(report.findings.map(findingText)).toEqual(['missing in show, a: draw']);
		const text = (lines: typeof trees.a): string[] =>
			[...lines].map(
				({ depth, step, times, differs }) =>
					`${depth} ${stepText(step)}${times ? ` x${times}` : ''}${differs ? ' !' : ''}`,
			);
		expect(text(trees.a)).toEqual(['0 script app.js', '1 main', '2 load x3', '2 ~then', '3 show', '4 draw !']);
		expect(text(trees.b)).toEqual(['0 script app.js', '1 main', '2 load x3', '2 ~then', '3 show !']);
	});
});

/**
 * Random programs with races, network latencies, timers, and functions that return a different value each time. The
 * limits are what a prototype reached in the research for this tool, measured with other random programs.
 */
describe('compareRecordings with random programs', () => {
	const RECORDINGS = 5;

	function compareProgram(seed: number, options: { fault: boolean; values: boolean; asyncFunctions: boolean }) {
		const { values, asyncFunctions } = options;
		const program = createProgram(seed, { asyncFunctions });
		const fault = options.fault ? createFault(program, seed) : undefined;
		const record = (first: number, runOptions: RunOptions = {}): Recording[] =>
			Array.from(
				{ length: RECORDINGS },
				(_, index) => runProgram(program, first + index, { values, ...runOptions }).recording,
			);
		const b = record(300, { framework: true, ...(fault ? { fault } : {}) });
		return { fault, report: compareRecordings(record(100), b, { transparent: isFramework }) };
	}

	/** Whether the finding is in the function with the fault, or in one of its callbacks. */
	function isIn(finding: Finding, fn: number): boolean {
		return finding.in.type === 'call' && new RegExp(`^fn${fn}(Callback\\d+)?$`).test(finding.in.fn.name);
	}

	it.each([
		{ values: false, asyncFunctions: false },
		{ values: true, asyncFunctions: false },
		{ values: false, asyncFunctions: true },
	])('finds nothing in unchanged programs: %o', (options) => {
		for (let seed = 1; seed <= 60; seed++) {
			const { report } = compareProgram(seed, { ...options, fault: false });
			expect(report.findings.map(findingText), `seed ${seed}`).toEqual([]);
			expect(report.verdict).toBe('equivalent');
		}
	});

	it.each([
		{ values: false, limits: { found: 0.94, first: 0.77, firstThree: 0.783 } },
		{ values: true, limits: { found: 0.98, first: 0.91, firstThree: 0.943 } },
	])('finds injected faults, and ranks them first: %o', ({ values, limits }) => {
		const count = { all: 0, found: 0, first: 0, firstThree: 0 };
		const foundByType = new Map<string, number>();
		for (let seed = 1; seed <= 100; seed++) {
			const { fault, report } = compareProgram(seed, { values, asyncFunctions: false, fault: true });
			if (!fault) continue;
			count.all++;
			if (report.findings.length === 0) continue;
			count.found++;
			foundByType.set(fault.type, (foundByType.get(fault.type) ?? 0) + 1);
			if (isIn(report.findings[0]!, fault.fn)) count.first++;
			if (report.findings.slice(0, 3).some((finding) => isIn(finding, fault.fn))) count.firstThree++;
		}
		expect(count.all).toBeGreaterThan(95);
		expect([...foundByType.keys()].sort()).toEqual(['extra', 'skip', 'swap', 'throw', 'value']);
		expect(count.found / count.all).toBeGreaterThanOrEqual(limits.found);
		expect(count.first / count.all).toBeGreaterThanOrEqual(limits.first);
		expect(count.firstThree / count.all).toBeGreaterThanOrEqual(limits.firstThree);
	});
});
