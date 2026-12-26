import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildCausalTree, NodeType, type CausalTree } from './causal.ts';
import { FunctionIndex, LabelTable } from './labels.ts';
import { printCausalTree } from './print.ts';
import { lines } from './testing/lines.ts';
import { createProgram, isFramework, runProgram, type Program, type RunOptions } from './testing/simulator.ts';
import { buildTree, printTree, writeTrace, writeTraceWith } from './testing/written-recording.ts';
import type { Recording, TraceEvent } from './types.ts';

function countNodes(tree: CausalTree, type: number): number {
	return tree.type.reduce((count, other) => count + (other === type ? 1 : 0), 0);
}

describe('causal tree', () => {
	it('puts a callback where the program asked for it', () => {
		const recording = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'>load',
			'+1 timeout',
			'<',
			'>render',
			'<',
			'<',
			'.',
			'T timeout 1 0 2 50',
			'>arrow#1',
			'>show',
			'<',
			'<',
			'.',
		);
		expect(printTree(recording)).toBe(lines`
			script app.js
			 load (app.js)
			  ~timeout
			   arrow fn 1 (app.js)
			    show (app.js)
			 render (app.js)
		`);
	});

	it('keeps the code after an await in its function', () => {
		const recording = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'>load~1',
			'>request',
			'<',
			'|1',
			'>render',
			'<',
			'<',
			'.',
			'^1',
			'>show',
			'<',
			'<~1',
		);
		expect(printTree(recording)).toBe(lines`
			script app.js
			 load (app.js)
			  request (app.js)
			  show (app.js), after await
			 render (app.js)
		`);
	});

	it('says whether a function waited, but not how often a loop did', () => {
		/** Runs `load`, with an `await` between the arguments. */
		const run = (start: string[], ...rest: string[][]): string =>
			printTree(
				writeTrace(
					'T script 0 0 1 0',
					'>app.js',
					'>load~1',
					...start,
					'|1',
					'<',
					'.',
					...rest.flatMap((lines) => ['^1', ...lines, '|1']),
					'^1',
					'<~1',
				),
			);
		const request = ['>request', '<'];
		const show = ['>show', '<'];
		expect(run(request, show)).not.toBe(run([...request, ...show]));
		expect(run(request, request, request, show)).toBe(run(request, show));
	});

	it('keeps scripts at the top, even if a function was running when they were evaluated', () => {
		const scripts = [
			{ url: 'https://example.test/app.js', functions: ['$append', 'init'] },
			{ url: 'https://example.test/widget.js', functions: ['start'] },
		];
		const inOther = writeTraceWith(
			{ scripts },
			'T script 0 0 1 0',
			'>app.js',
			'>$append',
			'>widget.js',
			'>start',
			'<',
			'<',
			'<',
			'>init',
			'<',
			'<',
			'.',
		);
		const alone = writeTraceWith(
			{ scripts },
			'T script 0 0 1 0',
			'>app.js',
			'>init',
			'<',
			'<',
			'.',
			'T script 0 0 2 9',
			'>widget.js',
			'>start',
			'<',
			'<',
			'.',
		);
		expect(printTree(inOther)).toBe(lines`
			script app.js
			 init (app.js)
			script widget.js
			 start (widget.js)
		`);
		expect(printTree(inOther)).toBe(printTree(alone));
	});

	it('collects events without a registration by what they are and what they call', () => {
		const click = (time: number): string[] => [`T event:click 0 0 ${time} ${time} button#buy`, '>onBuy', '<', '.'];
		const recording = writeTrace(...click(1), 'T event:load 0 0 2 2', '>onLoad', '<', '.', ...click(3));
		expect(printTree(recording)).toBe(lines`
			click event on button#buy
			 onBuy (app.js)
			load event
			 onLoad (app.js)
		`);
	});

	it('replaces transparent functions by what they call', () => {
		const plain = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'>load',
			'+1 timeout',
			'<',
			'<',
			'.',
			'T timeout 1 0 2 9',
			'>show',
			'<',
			'.',
		);
		const wrapped = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'>$call',
			'>load',
			'>$setTimeout',
			'+1 timeout',
			'>$note',
			'<',
			'<',
			'<',
			'<',
			'<',
			'.',
			'T timeout 1 0 2 9',
			'>$run',
			'>show',
			'<',
			'>$note',
			'<',
			'<',
			'.',
			// A callback that only the framework needs.
			'T interval 0 0 3 9',
			'>$note',
			'<',
			'.',
		);
		expect(printTree(wrapped)).toBe(printTree(plain));
	});

	it('joins listeners that a transparent function adds to several targets at once', () => {
		const recording = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'>$addEventListener',
			'+1 on:click',
			'+2 on:click',
			'<',
			'<',
			'.',
			'T on:click 2 0 2 9',
			'>onClick',
			'<',
			'.',
			'T on:click 1 0 3 9',
			'>onClick',
			'<',
			'.',
		);
		expect(printTree(recording)).toBe(lines`
			script app.js
			 ~on:click
			  onClick (app.js)
		`);
	});

	it('joins them also when none of them ran, or only one', () => {
		const addTwice = ['>$addEventListener', '>$add', '+1 on:click', '<', '>$add', '+2 on:click', '<', '<'];
		const removeTwice = ['>stop', '>$removeEventListener', '-1', '-2', '<', '<'];
		const click = (reg: number, ...inside: string[]): string[] => [`T on:click ${reg} 0 2 9`, ...inside, '.'];
		const run = (...lines: string[]): Recording => writeTrace('T script 0 0 1 0', '>app.js', ...lines);
		const print = (recording: Recording): string => printTree(recording, { pending: true });

		const removed = 'script app.js\n ~on:click (canceled)\nstop (app.js)';
		expect(print(run(...addTwice, '<', '.', ...removeTwice))).toBe(removed);
		// The framework finds out that the event isn't for the application.
		const ignored = click(1, '>$redirect', '<');
		expect(print(run(...addTwice, '<', '.', ...ignored, ...removeTwice))).toBe(removed);
		expect(print(run(...addTwice, '<', '.', ...click(2, '>onClick', '<'), ...removeTwice))).toBe(lines`
			script app.js
			 ~on:click (canceled)
			  onClick (app.js)
			stop (app.js)
		`);
	});

	it('treats an event that the program dispatches as a call, and one that a framework dispatches as an event', () => {
		const dispatchedBy = (name: string): Recording =>
			writeTrace(
				'T script 0 0 1 0',
				'>app.js',
				'>init',
				'+1 on:ready',
				'<',
				'<',
				'.',
				'T timeout 0 0 2 9',
				`>${name}`,
				'T on:ready 1 0 2 9',
				'>onReady',
				'<',
				'.',
				'<',
				'.',
			);
		expect(printTree(dispatchedBy('notify'))).toBe(lines`
			script app.js
			 init (app.js)
			timeout
			 notify (app.js)
			  onReady (app.js)
		`);
		expect(printTree(dispatchedBy('$notify'))).toBe(lines`
			script app.js
			 init (app.js)
			  ~on:ready
			   onReady (app.js)
		`);
		const nestedCauses = (tree: CausalTree): unknown[] =>
			[...tree.nestedCause].flatMap((label) => (label === 0 ? [] : [tree.labels.labels[label]]));
		expect(nestedCauses(buildTree(dispatchedBy('notify')))).toEqual([{ type: 'text', text: 'on:ready' }]);
		expect(nestedCauses(buildTree(dispatchedBy('$notify')))).toEqual([]);
	});

	describe('loops', () => {
		const script = (...events: string[]): string[] => [
			'T script 0 0 1 0',
			'>app.js',
			'>start',
			...events,
			'<',
			'<',
			'.',
		];
		const poll = (count: number): Recording => {
			const ticks = Array.from({ length: count }, (_, index) => [
				`T timeout ${index + 1} 0 ${index + 2} 9`,
				'>tick',
				'>check',
				'<',
				`+${index + 2} timeout`,
				'<',
				'.',
			]);
			return writeTrace(...script('+1 timeout'), ...ticks.flat());
		};
		const interval = (count: number): Recording => {
			const ticks = Array.from({ length: count }, (_, index) => [`T interval 1 0 ${index + 2} 9`, '>tick', '<', '.']);
			return writeTrace(...script('+1 interval'), ...ticks.flat());
		};
		const awaits = (count: number): Recording => {
			const parts = Array.from({ length: count }, () => ['^1', '>tick', '<', '>check', '<', '|1']);
			return writeTrace(
				'T script 0 0 1 0',
				'>app.js',
				'>start~1',
				'|1',
				'<',
				'.',
				...parts.flat(),
				'^1',
				'>end',
				'<',
				'<~1',
			);
		};

		it.each([
			['a callback that schedules itself again', poll],
			['an interval', interval],
			['a loop with an await', awaits],
		])('has %s only once, however often it ran', (_, record) => {
			const text = printTree(record(2));
			expect(text.match(/tick/g)).toHaveLength(1);
			for (const count of [3, 7, 100]) expect(printTree(record(count))).toBe(text);
			const { iterations, calls } = buildTree(record(100));
			expect(Math.max(...iterations)).toBeGreaterThanOrEqual(99);
			expect(calls).toBeGreaterThanOrEqual(100);
		});

		it('has every different run of a callback', () => {
			const run = (...calls: string[]): string[] => ['T interval 1 0 2 9', '>tick', ...calls, '<', '.'];
			const idle = run('>check', '<');
			const busy = run('>check', '<', '>update', '<');
			const text = printTree(writeTrace(...script('+1 interval'), ...idle, ...busy, ...idle));
			expect(text).toBe(lines`
				script app.js
				 start (app.js)
				  ~interval
				   run
				    tick (app.js)
				     check (app.js)
				     update (app.js)
				   run
				    tick (app.js)
				     check (app.js)
			`);
			expect(printTree(writeTrace(...script('+1 interval'), ...busy, ...idle, ...idle, ...busy))).toBe(text);
		});

		it('counts the calls of a loop that does not depend on time', () => {
			const calls = (count: number): string[] => Array.from({ length: count }, () => ['>add', '<']).flat();
			const text = printTree(writeTrace(...script(...calls(4))));
			expect(text).toContain('add (app.js) x4');
			expect(printTree(writeTrace(...script('>add', '<', '*3')))).toBe(text);
			// The runtime also counts the calls of a transparent function.
			expect(printTree(writeTrace(...script('>$wrap', '>add', '<', '<', '*3')))).toBe(text);
			expect(printTree(writeTrace(...script('>$wrap', '>add', '<', '*1', '<', '*1')))).toBe(text);
			expect(printTree(writeTrace(...script(...calls(5))))).not.toBe(text);
		});
	});

	it('leaves out registrations that never ran, unless you ask for them', () => {
		const recording = writeTrace(
			'T script 0 0 1 0',
			'>app.js',
			'+1 timeout',
			'+2 on:click',
			'+3 timeout',
			'-1',
			'>init',
			'<',
			'<',
			'.',
			'T timeout 3 0 2 9',
			'.',
		);
		expect(printTree(recording)).toBe(lines`
			script app.js
			 init (app.js)
		`);
		expect(printTree(recording, { pending: true })).toBe(lines`
			script app.js
			 ~timeout (canceled)
			 ~on:click (never ran)
			 init (app.js)
		`);
		const without = writeTrace('T script 0 0 1 0', '>app.js', '>init', '<', '<', '.');
		expect(buildTree(recording).structure1[0]).toBe(buildTree(without).structure1[0]);
	});

	it('leaves out registrations of a transparent function that nobody called', () => {
		const register = ['+1 on:test', '-1', '+2 on:click', '<'];
		const load = ['T script 0 0 1 0', '>app.js', '<', '.'];
		const ownCode = writeTrace('>$probe', ...register, ...load);
		expect(printTree(ownCode, { pending: true })).toBe('script app.js');
		// The application dispatches the event for which the framework waits.
		const waiting = ['>$wait', '+1 on:test', '<', 'T script 0 0 1 0', '>app.js', 'T on:test 1 0 2 9', '>$onTest', '-1'];
		expect(printTree(writeTrace(...waiting, '<', '.', '<', '.'), { pending: true })).toBe('script app.js');
		const calledByApplication = writeTrace('T script 0 0 1 0', '>app.js', '>$listen', ...register, '<', '.');
		expect(printTree(calledByApplication, { pending: true })).toBe(lines`
			script app.js
			 ~on:test (canceled)
			 ~on:click (never ran)
		`);
	});

	it('shows which callbacks were canceled after they ran', () => {
		const start = ['T script 0 0 1 0', '>app.js', '+1 interval', '+2 interval', '<', '.'];
		const ticks = [1, 2].flatMap((id) => [`T interval ${id} 0 2 9`, '>tick', '<', '.']);
		expect(printTree(writeTrace(...start, ...ticks, '-1'))).toBe(lines`
			script app.js
			 ~interval (canceled)
			  tick (app.js)
			 ~interval
			  tick (app.js)
		`);
	});

	it('shows where an exception was caught', () => {
		const recording = writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '!', '>report', '<', '<', '.');
		expect(printTree(recording)).toBe(lines`
			script app.js
			 load (app.js)
			 caught an exception
			 report (app.js)
		`);
	});

	it('can handle deep recursion, long chains and long loops', () => {
		const count = 50_000;
		const record = (before: string, step: (index: number) => string[], after: string): CausalTree =>
			buildTree(
				writeTrace(before, Array.from({ length: count }, (_, index) => step(index).join('\n')).join('\n'), after),
			);
		const start = 'T script 0 0 1 0\n>app.js';

		const recursion = record(start, () => ['>f'], '.');
		expect(recursion.size).toBe(count + 2);
		const text = toText(recursion).split('\n');
		expect(text).toHaveLength(count + 1);
		expect(text.at(-1)!.trimStart()).toBe(`(+${count - 200}) f (app.js)`);

		const siblings = record(start, (index) => [index % 2 ? '>f' : '>g', '<'], '<\n.');
		expect(siblings.size).toBe(count + 2);

		const chain = record(
			`${start}\n+0 then\n<\n.`,
			(index) => [`T then ${index} 0 1 0`, index % 2 ? '>f' : '>g', `+${index + 1} then`, '<', '.'],
			'T unknown 0 0 9 0\n.',
		);
		expect(chain.size).toBeLessThan(20);
	});

	it('counts turns without a known cause, and keeps their calls', () => {
		const tree = buildTree(writeTrace('T unknown 0 0 1 0', '>lost', '<', '.', '>found', '<', 'T timeout 0 0 2 0', '.'));
		expect([tree.turns, tree.unknownTurns, tree.calls]).toEqual([3, 2, 2]);
		expect(countNodes(tree, NodeType.Call)).toBe(2);
	});
});

/** Builds trees that have the same label for the same function, although the function ids are different. */
function createTreeBuilder(program: Program): (seed: number, options?: RunOptions) => CausalTree {
	const labels = new LabelTable();
	const byHash = new Map(
		program.scripts.map((script) => [
			script.hash,
			Int32Array.from(script.functions, (fn) => labels.addFunction(script, fn, isFramework(script))),
		]),
	);
	return (seed, options) => {
		const { recording } = runProgram(program, seed, options);
		const functions = new FunctionIndex(recording.scripts, (script) => byHash.get(script.hash)!);
		return buildCausalTree(recording, { labels, functions });
	};
}

function rootHash(tree: CausalTree): string {
	return `${tree.structure1[0]} ${tree.structure2[0]}`;
}

function toText(tree: CausalTree): string {
	return [...printCausalTree(tree)].join('\n');
}

describe('causal trees of the same program', () => {
	const programs = Array.from({ length: 40 }, (_, index) => index + 1);

	it.each([false, true])('are equal for every schedule (async functions: %s)', (asyncFunctions) => {
		for (const seed of programs) {
			const build = createTreeBuilder(createProgram(seed, { races: false, asyncFunctions }));
			const first = build(1);
			expect(first.size).toBeGreaterThan(50);
			for (const schedule of [2, 3]) {
				const other = build(schedule);
				expect(rootHash(other)).toBe(rootHash(first));
				expect(toText(other)).toBe(toText(first));
			}
		}
	});

	it('are equal with and without a transparent framework', () => {
		for (const seed of programs) {
			const build = createTreeBuilder(createProgram(seed, { races: false, asyncFunctions: true }));
			const plain = build(1);
			const wrapped = build(2, { framework: true });
			expect(rootHash(wrapped)).toBe(rootHash(plain));
			expect(toText(wrapped)).toBe(toText(plain));
		}
	});

	it('have the same text exactly if they have the same hash', () => {
		let different = 0;
		for (const seed of programs) {
			const build = createTreeBuilder(createProgram(seed, { races: true, asyncFunctions: true }));
			const trees = [1, 2, 3].map((schedule) => build(schedule));
			for (const tree of trees.slice(1)) {
				const isSame = rootHash(tree) === rootHash(trees[0]!);
				if (!isSame) different++;
				expect(toText(tree) === toText(trees[0]!)).toBe(isSame);
			}
		}
		// The programs have races, so there have to be some.
		expect(different).toBeGreaterThan(20);
	});

	it('have another hash for each script, function and kind of callback', () => {
		const names = Array.from({ length: 40 }, (_, index) => index);
		const scripts = names.map((name) => ({ url: `https://example.test/${name}.js`, functions: [`f${name}`] }));
		const { type, label, structure1, structure2, size } = buildTree(
			writeTraceWith(
				{ scripts },
				...names.flatMap((name) => ['T script 0 0 1 0', `>${name}.js`, '<', '.']),
				'T script 0 0 1 0',
				'>0.js',
				...names.flatMap((name) => ['!', `>f${name}`, '<']),
				'<',
				'.',
			),
		);
		const nodes = Array.from({ length: size }, (_, node) => node).slice(1);
		const hashes = new Set(nodes.map((node) => `${structure1[node]} ${structure2[node]}`));
		// The first script has two evaluations with different calls.
		expect(hashes.size).toBe(new Set(nodes.map((node) => `${type[node]} ${label[node]}`)).size + 1);
	});

	it('do not depend on how the runtime counted repeated calls', () => {
		const { recording, events } = runProgram(createProgram(3, { races: false }), 1);
		const counted: TraceEvent[] = [];
		let changes = 0;
		for (const event of events) {
			const [enter, exit] = counted.slice(-2);
			const isLeaf = enter?.type === 'enter' && exit?.type === 'exit' && counted.at(-3)?.type === 'exit';
			const before = counted.at(-4);
			if (isLeaf && before?.type === 'enter' && before.fn === enter.fn) {
				counted.splice(-2, 2, { type: 'repeat', count: 1 });
				changes++;
			}
			counted.push(event);
		}
		expect(changes).toBeGreaterThan(10);
		const labels = new LabelTable();
		const functions = new FunctionIndex(recording.scripts, (script) =>
			Int32Array.from(script.functions, (fn) => labels.addFunction(script, fn, false)),
		);
		const build = (list: TraceEvent[]): CausalTree =>
			buildCausalTree({ ...recording, agents: [{ ...recording.agents[0]!, events: list }] }, { labels, functions });
		expect(rootHash(build(counted))).toBe(rootHash(build(events)));
		expect(build(counted).calls).toBe(build(events).calls);
	});

	it('can be built when events are missing', () => {
		const program = createProgram(5, { asyncFunctions: true });
		const { recording, events } = runProgram(program, 1);
		fc.assert(
			fc.property(fc.array(fc.nat(events.length - 1), { minLength: 1, maxLength: 50 }), (missing) => {
				const left = events.filter((_, index) => !missing.includes(index));
				const tree = buildTree({ ...recording, agents: [{ ...recording.agents[0]!, events: left }] });
				expect(tree.subtreeEnd[0]).toBe(tree.size);
			}),
			{ numRuns: 50 },
		);
	});
});
