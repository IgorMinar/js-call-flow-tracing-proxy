/** Shortens the way to a finding. Recursion and libraries that call each other again and again can make it very long. */

import type { PathStep } from './types.ts';

export interface PathLimits {
	/** How many steps to keep at the end where the finding is, and at the other one. */
	innermost: number;
	outermost: number;
	/** How many async hops to keep in between, together with the steps next to them. The innermost ones are kept. */
	hops: number;
}

/**
 * Replaces steps in the middle of a long path by their number. The async hops stay, because they say how the code got
 * there, and the functions next to them are the callback and what scheduled it.
 */
export function shortenPath(path: readonly PathStep[], { innermost, outermost, hops }: PathLimits): PathStep[] {
	if (path.length <= innermost + outermost) return [...path];
	const end = path.length - outermost;
	const kept = new Set<number>();
	let hopCount = 0;
	if (path[innermost - 1]?.type === 'async') kept.add(innermost);
	if (path[end]?.type === 'async') kept.add(end - 1);
	for (let index = innermost; index < end && hopCount < hops; index++) {
		if (path[index]!.type !== 'async') continue;
		hopCount++;
		kept
			.add(index - 1)
			.add(index)
			.add(index + 1);
	}
	const result: PathStep[] = [];
	for (const [index, step] of path.entries()) {
		if (index < innermost || index >= end || kept.has(index)) {
			result.push(step);
			continue;
		}
		const count = step.type === 'left-out' ? step.count : 1;
		const last = result.at(-1);
		if (last?.type === 'left-out') result[result.length - 1] = { type: 'left-out', count: last.count + count };
		else result.push({ type: 'left-out', count });
	}
	return result;
}

/** How many steps a path has, with the ones that were left out. */
export function lengthOf(path: readonly PathStep[]): number {
	return path.reduce((sum, step) => sum + (step.type === 'left-out' ? step.count : 1), 0);
}
