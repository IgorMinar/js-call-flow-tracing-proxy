/**
 * Finds out which callback only one mode cancels. A recording only knows a callback if it ran. But if the other mode
 * doesn't cancel it, it often runs there.
 */

import { NodeType, RegistrationState, type CausalTree } from '../trace/causal.ts';
import { enclosingLabel } from './call-graph.ts';

/** The callbacks that a function schedules for one cause: how many of them have each label, or 0 if they never ran. */
interface Callbacks {
	canceled: Map<number, number>;
	kept: Map<number, number>;
}

/**
 * Returns the label of the callback that the function around `node` only cancels in `tree`, and not in `other`. If there
 * is any doubt which one it is, for example because the function adds several listeners, it returns 0.
 */
export function findCanceledCallback(tree: CausalTree, other: CausalTree, node: number): number {
	const caller = enclosingLabel(tree, tree.parent[node]!);
	const here = findCallbacks(tree, caller, tree.label[node]!);
	const there = findCallbacks(other, caller, tree.label[node]!);
	const countOf = (callbacks: Map<number, number>, label: number): number => callbacks.get(label) ?? 0;
	const isCanceledMoreOften = (label: number): boolean =>
		countOf(here.canceled, label) > countOf(there.canceled, label);
	const sizeOf = ({ canceled, kept }: Callbacks): number =>
		[...canceled.values(), ...kept.values()].reduce((sum, count) => sum + count, 0);
	/** If the callback never ran here, it's the one that only the other mode keeps, unless that one can be another one. */
	const canBeUnknown = isCanceledMoreOften(0) && !here.kept.has(0) && sizeOf(here) === sizeOf(there);
	const candidates = [...new Set([...here.canceled.keys(), ...there.kept.keys()])].filter((label) => {
		if (label === 0) return false;
		if (isCanceledMoreOften(label)) return there.kept.has(label) || !there.canceled.has(0);
		return canBeUnknown && countOf(there.kept, label) > countOf(here.kept, label);
	});
	return candidates.length === 1 ? candidates[0]! : 0;
}

function findCallbacks(tree: CausalTree, caller: number, cause: number): Callbacks {
	const callbacks: Callbacks = { canceled: new Map(), kept: new Map() };
	for (let node = 1; node < tree.size; node++) {
		if (tree.type[node] !== NodeType.Registration || tree.label[node] !== cause) continue;
		if (enclosingLabel(tree, tree.parent[node]!) !== caller) continue;
		const isCanceled =
			tree.state[node] === RegistrationState.Cancelled || tree.state[node] === RegistrationState.Stopped;
		const counts = isCanceled ? callbacks.canceled : callbacks.kept;
		const label = tree.callback[node]!;
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return callbacks;
}
