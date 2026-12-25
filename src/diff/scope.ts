/**
 * Finds out how much of the recordings a difference is true for. It's found at one place of the tree, but a report speaks
 * about the function that this place is in. If the function runs several times, or does the same thing twice, the other
 * mode often does it too, only somewhere else.
 */

import { NodeType, type CausalTree } from '../trace/causal.ts';
import {
	canceledPairOf,
	enclosingLabel,
	enclosingRun,
	findOwnCalls,
	isRun,
	pairOf,
	type CallPair,
} from './call-graph.ts';
import type { PlacedDifference } from './noise.ts';
import { labelKey } from './tree-diff.ts';
import type { Finding } from './types.ts';

type Scope = NonNullable<Finding['scope']>;

type Mode = 'a' | 'b';

/** Both modes. `typical` is the tree that the nodes of the differences are from, and `all` has one of each recording. */
export interface ComparedTrees {
	typical: Record<Mode, CausalTree>;
	all: Record<Mode, Iterable<CausalTree>>;
	countsOf: (pair: CallPair) => NonNullable<Finding['counts']>;
}

/** Lists what the other mode doesn't do according to a difference: a call, a callback, or a catch block. */
export function claimsOf(
	{ operation, a, b, caught, nestedIn }: PlacedDifference,
	typical: ComparedTrees['typical'],
): { side: Mode; pair: CallPair }[] {
	if (operation === 'order' || operation === 'await' || operation === 'value') return [];
	return [['a', a] as const, ['b', b] as const].flatMap(([side, node]) => {
		const tree = typical[side];
		if (node === -1 || (nestedIn && nestedIn !== side)) return [];
		if (caught !== undefined) return [{ side, pair: pairOf(tree, caught) }];
		if (operation === 'canceled') return [{ side, pair: canceledPairOf(tree, node) }];
		// A callback that never ran.
		if (tree.type[node] === NodeType.Registration && tree.callback[node] === 0) return [];
		return [{ side, pair: pairOf(tree, node) }];
	});
}

/** Returns the scopes of the differences that aren't true for all calls of the function. */
export function findScopes(
	differences: PlacedDifference[],
	{ typical, all, countsOf }: ComparedTrees,
): Map<PlacedDifference, Scope> {
	const scopes = new Map<PlacedDifference, Scope>();
	const runs = (difference: PlacedDifference): Record<Mode, number> => ({
		a: enclosingRun(typical.a, difference.parentA),
		b: enclosingRun(typical.b, difference.parentB),
	});
	for (const difference of differences) {
		for (const { side, pair } of claimsOf(difference, typical)) {
			const other = side === 'a' ? 'b' : 'a';
			if (countsOf(pair)[other][1] === 0) continue;
			const run = runs(difference)[other];
			const isInSameCall = findOwnCalls(typical[other], run, pair.called).length > 0;
			if (isInSameCall) scopes.set(difference, 'some-point');
			else if (!scopes.has(difference)) scopes.set(difference, 'some-calls');
		}
	}

	// The number of calls says nothing about their order, so these need a look at every call of the function.
	const ordered = differences.filter(({ operation }) => operation === 'order' || operation === 'await');
	const byFunction = Map.groupBy(ordered, ({ parentA }) => enclosingLabel(typical.a, parentA));
	if (ordered.length === 0) return scopes;
	for (const mode of ['a', 'b'] as const) {
		for (const tree of all[mode]) {
			for (let run = 0; run < tree.size; run++) {
				if (run > 0 && !isRun(tree, run)) continue;
				for (const difference of byFunction.get(tree.label[run]!) ?? []) {
					if (scopes.get(difference) === 'some-point' || !isOtherwise(difference, typical, tree, mode, run)) continue;
					const isSameCall = tree === typical[mode] && run === runs(difference)[mode];
					scopes.set(difference, isSameCall ? 'some-point' : 'some-calls');
				}
			}
		}
	}
	return scopes;
}

/** Whether a call of the function doesn't have the order of this mode, or waits although only the other mode does. */
function isOtherwise(
	{ operation, a, b, waitsIn }: PlacedDifference,
	typical: ComparedTrees['typical'],
	tree: CausalTree,
	mode: Mode,
	run: number,
): boolean {
	const callsLikeA = findOwnCalls(tree, run, labelKey(typical.a, a));
	if (operation === 'await') return mode !== waitsIn && callsLikeA.some((node) => tree.isAfterAwait[node] === 1);
	const [firstA] = callsLikeA;
	const [firstB] = findOwnCalls(tree, run, labelKey(typical.b, b));
	if (firstA === undefined || firstB === undefined) return false;
	return mode === 'a' ? firstB < firstA : firstA < firstB;
}
