/** Finds scripts that always run in one order in A, and always in another one in B. */

import { scriptStep } from './describe.ts';
import type { PathStep, Reordering } from './types.ts';

/** When the scripts of a recording started for the first time, by label. */
export type ScriptOrder = Map<number, { url: string; position: number }>;

/** Every script is compared with every other one, so there has to be a limit. */
const MAX_SCRIPTS = 1000;
/** How many of the other scripts a reordering lists. */
const MAX_LISTED = 4;

/**
 * Two scripts that load at the same time can run in any order, so a different order counts only if each mode always has
 * the same one.
 */
export function compareScriptOrder(a: ScriptOrder[], b: ScriptOrder[]): Reordering[] {
	const all = [...a, ...b];
	const scripts = [...a[0]!.keys()].filter((label) => all.every((order) => order.has(label))).slice(0, MAX_SCRIPTS);
	const isBefore = (orders: ScriptOrder[], x: number, y: number): boolean =>
		orders.every((order) => order.get(x)!.position < order.get(y)!.position);

	const swapped = new Map<number, Set<number>>();
	scripts.forEach((x, index) => {
		for (const y of scripts.slice(index + 1)) {
			const isSwapped = isBefore(a, x, y) ? isBefore(b, y, x) : isBefore(a, y, x) && isBefore(b, x, y);
			if (!isSwapped) continue;
			swapped.set(x, (swapped.get(x) ?? new Set()).add(y));
			swapped.set(y, (swapped.get(y) ?? new Set()).add(x));
		}
	});

	// A single script that moved is out of order with many others. So blame the one with the most swaps first.
	const reorderings: Reordering[] = [];
	while (swapped.size > 0) {
		const [script, others] = [...swapped].reduce((most, entry) => (entry[1].size > most[1].size ? entry : most));
		reorderings.push(describeOrder(script, [...others], a, b));
		swapped.delete(script);
		for (const other of others) {
			const rest = swapped.get(other)!;
			rest.delete(script);
			if (rest.size === 0) swapped.delete(other);
		}
	}
	return reorderings;
}

function describeOrder(script: number, others: number[], a: ScriptOrder[], b: ScriptOrder[]): Reordering {
	// Like in other paths, the last one comes first.
	const steps = (orders: ScriptOrder[]): PathStep[] =>
		[script, ...others.slice(0, MAX_LISTED)]
			.map((label) => orders[0]!.get(label)!)
			.sort((x, y) => y.position - x.position)
			.map(({ url }) => scriptStep(url));
	const { url } = a[0]!.get(script)!;
	const count = others.length === 1 ? 'another script' : `${others.length} other scripts`;
	return {
		kind: 'scripts',
		description: `${url} runs in another order, compared with ${count}`,
		a: steps(a),
		b: steps(b),
	};
}
