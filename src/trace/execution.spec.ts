import { describe, expect, it } from 'vitest';
import { buildExecutionTrees, type ExecutionNode } from './execution.ts';
import { printExecutionTree } from './print.ts';
import { lines } from './testing/lines.ts';
import { createProgram, runProgram } from './testing/simulator.ts';
import { writeTrace } from './testing/written-recording.ts';
import type { Recording } from './types.ts';

function print(recording: Recording): string {
	return buildExecutionTrees(recording)
		.flatMap((root) => [...printExecutionTree(root, recording.scripts)])
		.join('\n');
}

describe('execution tree', () => {
	it('shows what ran in each task, and in the microtasks after each turn', () => {
		const recording = writeTrace(
			'T script 0 0 1 12.5',
			'>app.js',
			'>load~7',
			'+1 then',
			'+2 timeout',
			'|7',
			'<',
			'.',
			'T then 1 0 1 13',
			'>show',
			'<=string',
			'*2',
			'.',
			'^7',
			'>done',
			'<',
			'!TypeError: x is null',
			'<~7',
			'T on:click 0 0 1 14 button#buy',
			'>onClick',
			'-2',
			'<',
			'.',
			'T then 0 0 1 15',
			'.',
			'T timeout 2 1 2 60',
			'.',
		);
		expect(print(recording)).toBe(lines`
			agent 0: window https://example.test/
			  task 1 at 12.5 ms
			    turn script
			      (top level) (app.js:1:1)
			        load (app.js:2:1) ~7, suspended
			          + #1 then
			          + #2 timeout
			    microtasks
			      turn then, registered as #1
			        show (app.js:3:1) returned string x3
			      turn await
			        load (app.js:2:1) ~7, continued
			          done (app.js:4:1)
			          caught TypeError: x is null
			    turn on:click button#buy
			      onClick (app.js:5:1)
			        - #2
			    microtasks
			      turn then
			  task 2 at 60 ms
			    turn timeout, registered as #2, in realm 1
		`);
	});

	it('has every call of a recording, in the order in which they happened', () => {
		const { recording, events } = runProgram(createProgram(2, { asyncFunctions: true }), 1);
		const called: number[] = [];
		const [root] = buildExecutionTrees(recording);
		const stack: ExecutionNode[] = [root!];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node.type === 'call' && !node.isResumed) called.push(node.fn);
			if ('children' in node) stack.push(...node.children.toReversed());
		}
		expect(called).toEqual(events.flatMap((event) => (event.type === 'enter' ? [event.fn] : [])));
	});

	it('does not let names control the terminal', () => {
		const text = print(writeTrace('T event:\u001b[2J 0 0 1 0 \u202eevil', '>\u0007name', '<', '.'));
		for (const character of ['\u0007', '\u001b', '\u202e']) expect(text).not.toContain(character);
	});

	it('can handle deep recursion', () => {
		const calls = Array.from({ length: 20_000 }, () => '>f');
		expect(print(writeTrace('T script 0 0 1 0', ...calls)).split('\n')).toHaveLength(20_003);
	});
});
