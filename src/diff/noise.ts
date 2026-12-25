/**
 * Finds the places where recordings of the same mode differ too, for example because the application depends on which
 * response arrives first. These places say nothing about the difference between the modes.
 */

import { finish, LANE_1, mix } from '../trace/hashing.ts';
import { NodeType, type CausalTree } from '../trace/causal.ts';
import type { Difference } from './tree-diff.ts';

export interface PlacedDifference extends Difference {
	/**
	 * Hashes of the places in the tree where the difference is, one for each mode that has something there. A place is the
	 * way from the root, by the labels of the nodes. It's the same in all recordings, unlike the number of a node.
	 */
	sites: number[];
	/** Set if the difference is real because of the number of calls in all recordings, and not because of its place. */
	isCounted?: boolean;
	/**
	 * Set for a difference in code that ran several times if the number of calls doesn't show it. Both modes make the same
	 * calls then, but in other runs of this code.
	 */
	isUncounted?: boolean;
	/** The same for the same difference in another pair of recordings. */
	signature: string;
}

export function placeDifferences(a: CausalTree, b: CausalTree, differences: Difference[]): PlacedDifference[] {
	return differences.map((difference) => {
		const sites: number[] = [];
		const { operation, parentA, parentB } = difference;
		if (difference.caught !== undefined) {
			const tree = difference.a === -1 ? b : a;
			sites.push(siteOfNode(tree, tree.parent[difference.caught]!, difference.caught));
		} else if (operation === 'value') {
			// A function that returns the time has another value in each recording, but it can still be missing.
			sites.push(finish(siteOfNode(a, parentA, difference.a)));
		} else {
			// The registration whose callback didn't run is at the same place, but has no callback.
			const hasRun = (tree: CausalTree, node: number): boolean =>
				operation !== 'not-fired' || tree.callback[node] !== 0;
			if (difference.a !== -1 && hasRun(a, difference.a)) sites.push(siteOfNode(a, parentA, difference.a));
			if (difference.b !== -1 && hasRun(b, difference.b)) sites.push(siteOfNode(b, parentB, difference.b));
		}
		const side = difference.a === -1 ? 'b' : difference.b === -1 ? 'a' : 'ab';
		return { ...difference, sites, signature: [operation, side, ...sites].join(':') };
	});
}

export function siteOfNode(tree: CausalTree, parent: number, node: number): number {
	const site = siteOf(tree, parent, tree.label[node]!, tree.type[node]!);
	return tree.type[node] === NodeType.Registration ? finish(mix(site, tree.callback[node]!, LANE_1)) : site;
}

/** 32 bits are enough here: only the few places with differences are compared with each other. */
function siteOf(tree: CausalTree, parent: number, label: number, type: number): number {
	return finish(mix(tree.path[parent]!, label * 8 + type, LANE_1));
}

/** The places where recordings of the same mode differ. */
export class NoiseModel {
	#sites: Set<number> = new Set();

	add(differences: PlacedDifference[]): void {
		for (const { sites } of differences) {
			for (const site of sites) this.#sites.add(site);
		}
	}

	/** Whether recordings of the same mode are always equal. */
	get isEmpty(): boolean {
		return this.#sites.size === 0;
	}

	has(difference: PlacedDifference): boolean {
		return difference.sites.some((site) => this.#sites.has(site));
	}
}
