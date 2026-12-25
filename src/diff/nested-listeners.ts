/**
 * Joins the two differences that a listener causes if it runs inside of a call in one mode only, for example because the
 * browser dispatches `load` when the application removes a frame. There, it's a normal call. If it runs on its own in the
 * other mode, it's a callback of the function that added it. So one cause shows up at two unrelated places of the tree.
 */

import type { CausalTree } from '../trace/causal.ts';
import type { PlacedDifference } from './noise.ts';

export function joinNestedListeners(
	differences: PlacedDifference[],
	treeA: CausalTree,
	treeB: CausalTree,
): PlacedDifference[] {
	const trees = { a: treeA, b: treeB };
	const joined = new Map<PlacedDifference, PlacedDifference>();
	const settled = new Set<PlacedDifference>();
	for (const difference of differences) {
		const { operation } = difference;
		if (operation !== 'missing' && operation !== 'extra') continue;
		const [side, other] = operation === 'missing' ? (['a', 'b'] as const) : (['b', 'a'] as const);
		const call = difference[side];
		const cause = trees[side].nestedCause[call]!;
		if (cause === 0) continue;
		const runsOnItsOwn = (candidate: PlacedDifference): boolean => {
			const node = candidate[other];
			if (node === -1 || (candidate[side] !== -1 && candidate.operation !== 'not-fired')) return false;
			return trees[other].label[node] === cause && trees[other].callback[node] === trees[side].label[call];
		};
		// If this mode has a listener that never ran, it's probably another one that calls the same function.
		const rank = (candidate: PlacedDifference): number =>
			(candidate[side] === -1 ? 0 : 2) + (settled.has(candidate) ? 1 : 0);
		const [callback] = differences.filter(runsOnItsOwn).toSorted((x, y) => rank(x) - rank(y));
		if (!callback) continue;
		settled.add(callback);
		joined.set(difference, { ...difference, operation: 'nested', nestedIn: side, [other]: callback[other] });
	}
	return differences
		.filter((difference) => !settled.has(difference))
		.map((difference) => joined.get(difference) ?? difference);
}
