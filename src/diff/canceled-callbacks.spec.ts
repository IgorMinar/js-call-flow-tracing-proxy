import { describe, expect, it } from 'vitest';
import { buildCausalTree, RegistrationState, type CausalTree } from '../trace/causal.ts';
import { writeTraceWith } from '../trace/testing/written-recording.ts';
import { findCanceledCallback } from './canceled-callbacks.ts';
import { matchFunctions } from './functions.ts';

/** A callback that `main` schedules: its name, and what happens to it. It can run before it's canceled. */
type Callback = [name: string, ...('runs' | 'canceled')[]];

const NAMES = ['onA', 'onB', 'onC'];

/** The name of the callback that the first version cancels and the second one doesn't, or `undefined`. */
function nameOfCanceled(a: Callback[], b: Callback[]): string | undefined {
	const recordings = [a, b].map((callbacks) =>
		writeTraceWith(
			{ scripts: [{ functions: ['main', ...NAMES] }] },
			'T script 0 0 1 0',
			'>app.js',
			'>main',
			...callbacks.map((_, index) => `+${index + 1} on:key`),
			'<',
			'<',
			'.',
			...callbacks.flatMap(([name, ...events], index) =>
				events.flatMap((event) =>
					event === 'runs'
						? [`T on:key ${index + 1} 0 2 9`, `>${name}`, '<', '.']
						: ['T event:close 0 0 3 9', `-${index + 1}`, '.'],
				),
			),
		),
	);
	const { labels, indexes } = matchFunctions(recordings.map((recording) => [recording]));
	const [treeA, treeB] = recordings.map((recording, index) =>
		buildCausalTree(recording, { labels, functions: indexes[index]! }),
	) as [CausalTree, CausalTree];
	const node = treeA.state.findIndex(
		(state) => state === RegistrationState.Cancelled || state === RegistrationState.Stopped,
	);
	const label = labels.labels[findCanceledCallback(treeA, treeB, node)];
	return label?.type === 'function' ? label.fn.name : undefined;
}

describe('findCanceledCallback', () => {
	const ranFirst = (name: string): Callback => [name, 'runs', 'canceled'];

	it.each<[string, Callback[], Callback[], string | undefined]>([
		['ran before', [ranFirst('onA')], [['onA', 'runs']], 'onA'],
		['is one of several', [ranFirst('onA'), ranFirst('onB')], [ranFirst('onA'), ['onB', 'runs']], 'onB'],
		[
			'ran, but the others did not',
			[['onA', 'canceled'], ranFirst('onB')],
			[
				['onA', 'canceled'],
				['onB', 'runs'],
			],
			'onB',
		],
		['ran only where it is canceled', [ranFirst('onA')], [['onA']], 'onA'],
		['ran only where nobody cancels it', [['onA', 'canceled']], [['onA', 'runs']], 'onA'],
		[
			'ran only there, and another one is the same',
			[['onA', 'canceled'], ranFirst('onB')],
			[['onA', 'runs'], ranFirst('onB')],
			'onA',
		],
		[
			'was canceled several times',
			[
				['onA', 'canceled'],
				['onA', 'canceled'],
				['onA', 'runs'],
			],
			[
				['onA', 'runs'],
				['onA', 'runs'],
				['onA', 'runs'],
			],
			'onA',
		],
	])('finds the callback if it %s', (_, a, b, name) => {
		expect(nameOfCanceled(a, b)).toBe(name);
	});

	it.each<[string, Callback[], Callback[]]>([
		['it never ran', [['onA', 'canceled']], [['onA']]],
		['only others ran', [['onA', 'canceled'], ranFirst('onB')], [['onA'], ranFirst('onB')]],
		[
			'two of them are no longer canceled',
			[ranFirst('onA'), ranFirst('onB')],
			[
				['onA', 'runs'],
				['onB', 'runs'],
			],
		],
		[
			'two of them only ran where nobody cancels them',
			[
				['onA', 'canceled'],
				['onB', 'canceled'],
			],
			[
				['onA', 'runs'],
				['onB', 'runs'],
			],
		],
		// The first version keeps `onB`, but its event never happens there.
		['another one ran only where nobody cancels it', [['onA', 'canceled'], ['onB']], [['onA'], ['onB', 'runs']]],
		// `onB` can be an additional listener, and `onA` the one that isn't canceled anymore.
		['the versions schedule different numbers', [['onA', 'canceled']], [['onA'], ['onB', 'runs']]],
		// `onB` can be another function in this version, which is still canceled but never runs.
		[
			'the one that ran can be canceled without running',
			[ranFirst('onA')],
			[
				['onA', 'canceled'],
				['onB', 'runs'],
			],
		],
	])('returns nothing if %s', (_, a, b) => {
		expect(nameOfCanceled(a, b)).toBeUndefined();
	});
});
