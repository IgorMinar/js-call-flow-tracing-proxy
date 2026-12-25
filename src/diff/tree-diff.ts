/**
 * Compares two causal trees from the root down. Equal subtrees are skipped, so the effort depends on the differences
 * and not on the size of the trees.
 */

import { hashKey, LANE_1, mix } from '../trace/hashing.ts';
import { NodeType, RegistrationState, type CausalTree } from '../trace/causal.ts';
import { align } from './alignment.ts';

export type Operation =
	| 'missing'
	| 'extra'
	| 'replaced'
	/** A catch block was reached in one tree only. */
	| 'exception'
	| 'value'
	| 'not-fired'
	/** A callback was canceled in one mode only. */
	| 'canceled'
	/** Two calls in the same function that are swapped. `a` is the one that comes first in A, and `b` in B. */
	| 'order'
	/** The function around the call waited before it in one tree only. */
	| 'await'
	/** The same calls under another parent. */
	| 'moved'
	/** A listener that runs inside of a call in one tree only, see `nested-listeners.ts`. The place is the one of this call. */
	| 'nested';

/** The kinds of loops, in which the number of iterations isn't compared. The higher ones say less about the program. */
export const LoopKind = {
	None: 0,
	/** A callback that ran several times, such as an event listener. */
	Callback: 1,
	/** Code around an `await`. */
	Await: 2,
	/** A timer or an animation. */
	Timer: 3,
} as const;

export type LoopKind = (typeof LoopKind)[keyof typeof LoopKind];

export interface Difference {
	operation: Operation;
	/**
	 * The nodes that differ, or -1. For `exception`, the call that was left, in the tree where that happened. If it isn't
	 * known, that's the call with the catch block.
	 */
	a: number;
	b: number;
	/** The place: the nodes in which the difference is, and the last children before it that are in both trees, or -1. */
	parentA: number;
	parentB: number;
	afterA: number;
	afterB: number;
	/** When it was observed in each of the recordings. */
	positionA: number;
	positionB: number;
	/** The loop around it. If there are several, the one that says the least. */
	loop: LoopKind;
	/** For `await`, the tree in which the function waited. */
	waitsIn?: 'a' | 'b';
	/** For `nested`, the tree in which the listener runs inside of a call. */
	nestedIn?: 'a' | 'b';
	/** For `exception`, the node of the catch block. */
	caught?: number;
	/** For `exception`, the first call that didn't happen because of it, in the tree without the exception. */
	skipped?: number;
}

export interface TreeDiffOptions {
	/** Compare return values. Both recordings need them. */
	values: boolean;
}

/** Repeated differences at the same place say nothing new, so long runs of the same call are cut to this length. */
const MAX_RUN = 256;
/** Differences between the iterations of a loop that are followed further down. */
const MAX_LOOP_SHAPES = 8;
/** Children that are compared to estimate how similar two nodes are. */
const SIMILARITY_SAMPLE = 24;
/** Possible origins that are considered for a moved subtree. */
const MAX_MOVE_CANDIDATES = 24;
/** Comparing moved subtrees can uncover more moved subtrees. */
const MAX_MOVE_ROUNDS = 6;

/** Children with the same label, of both sides. */
type Loops = Map<number, { a: number[]; b: number[] }>;

export function diffTrees(a: CausalTree, b: CausalTree, options: TreeDiffOptions): Difference[] {
	return new TreeDiff(a, b, options).run();
}

class TreeDiff {
	#a: CausalTree;
	#b: CausalTree;
	#values: boolean;
	#differences: Difference[] = [];
	/** Pairs that still have to be compared, as triples: node in A, node in B, and the loop around them. */
	#pending: number[] = [];
	/** The folded loops in the two nodes whose children are being compared. */
	#loops: Loops = new Map();
	/** For each compared node in A, the node in B that it was compared with. */
	#partners: Map<number, number> = new Map();

	constructor(a: CausalTree, b: CausalTree, options: TreeDiffOptions) {
		this.#a = a;
		this.#b = b;
		this.#values = options.values;
	}

	run(): Difference[] {
		this.#compareLater(0, 0, LoopKind.None);
		this.#comparePending();
		this.#findSwaps();
		this.#findExceptions();
		this.#findMoves();
		return this.#differences;
	}

	#compareLater(a: number, b: number, loop: LoopKind): void {
		this.#pending.push(a, b, loop);
	}

	#comparePending(): void {
		while (this.#pending.length > 0) {
			const loop = this.#pending.pop() as LoopKind;
			const b = this.#pending.pop()!;
			const a = this.#pending.pop()!;
			this.#compare(a, b, loop);
		}
	}

	#hasEqualStructure(a: number, b: number): boolean {
		return this.#a.structure1[a] === this.#b.structure1[b] && this.#a.structure2[a] === this.#b.structure2[b];
	}

	#isEqual(a: number, b: number): boolean {
		return this.#hasEqualStructure(a, b) && (!this.#values || this.#a.content[a] === this.#b.content[b]);
	}

	#compare(a: number, b: number, loop: LoopKind): void {
		this.#partners.set(a, b);
		const type = this.#a.type[a]!;
		const isEqual = this.#hasEqualStructure(a, b);
		// The values in the iterations of a loop aren't comparable, because the iterations aren't.
		const compareValues = this.#values && loop === LoopKind.None;
		if (isEqual && (!compareValues || this.#a.content[a] === this.#b.content[b])) return;
		if (compareValues && type === NodeType.Call && this.#a.value[a] !== this.#b.value[b]) this.#addValue(a, b);
		if (type === NodeType.Root) this.#compareTopLevel(a, b);
		else if (type === NodeType.Registration || type === NodeType.Event) this.#compareFirings(a, b, loop, isEqual);
		else if (isEqual) this.#compareValues(a, b, loop);
		else this.#compareChildren(a, b, loop);
	}

	#addValue(a: number, b: number): void {
		this.#differences.push({
			operation: 'value',
			a,
			b,
			parentA: this.#a.parent[a]!,
			parentB: this.#b.parent[b]!,
			afterA: a,
			afterB: b,
			positionA: this.#a.lastEvent[a]!,
			positionB: this.#b.lastEvent[b]!,
			loop: LoopKind.None,
		});
	}

	/** Adds the difference that starts after the children `afterA` and `afterB`. */
	#add(
		operation: Operation,
		a: number,
		b: number,
		place: Pick<Difference, 'parentA' | 'parentB' | 'afterA' | 'afterB' | 'loop' | 'waitsIn'>,
		hasWaited: boolean = false,
	): void {
		const { parentA, parentB, afterA, afterB } = place;
		// The callback of a registration can run much later, and so can what comes after an `await`. Then something that
		// happened in the meantime can be the reason for the difference.
		const position = (tree: CausalTree, node: number, parent: number, after: number): number => {
			if (operation === 'not-fired' && tree.callback[node]) return tree.firstEvent[tree.firstChild[node]!]!;
			if (hasWaited && node !== -1) return tree.firstEvent[node]!;
			return after === -1 ? tree.firstEvent[parent]! : endOf(tree, after);
		};
		this.#differences.push({
			operation,
			a,
			b,
			...place,
			positionA: position(this.#a, a, parentA, afterA),
			positionB: position(this.#b, b, parentB, afterB),
		});
	}

	/** Scripts and external events have no order. The same one can be there several times. */
	#compareTopLevel(a: number, b: number): void {
		const groupsA = groupByCause(this.#a, a);
		const groupsB = groupByCause(this.#b, b);
		for (const key of new Set([...groupsA.keys(), ...groupsB.keys()])) {
			const [restA, restB] = this.#withoutEqual(groupsA.get(key) ?? [], groupsB.get(key) ?? []);
			for (let index = 0; index < Math.max(restA.length, restB.length); index++) {
				const nodeA = restA[index] ?? -1;
				const nodeB = restB[index] ?? -1;
				if (nodeA !== -1 && nodeB !== -1) {
					this.#compareLater(nodeA, nodeB, LoopKind.None);
					continue;
				}
				// There is no common call before it, so the time at which it ran in one of the recordings has to do.
				const position = nodeA === -1 ? this.#b.firstEvent[nodeB]! : this.#a.firstEvent[nodeA]!;
				this.#differences.push({
					operation: nodeA === -1 ? 'extra' : 'missing',
					a: nodeA,
					b: nodeB,
					parentA: a,
					parentB: b,
					afterA: -1,
					afterB: -1,
					positionA: position,
					positionB: position,
					loop: LoopKind.None,
				});
			}
		}
	}

	/** Removes pairs of equal nodes from both lists. */
	#withoutEqual(nodesA: number[], nodesB: number[]): [number[], number[]] {
		const key = (tree: CausalTree, node: number): string =>
			`${tree.structure1[node]} ${tree.structure2[node]} ${this.#values ? tree.content[node] : ''}`;
		const counts = new Map<string, number>();
		for (const node of nodesB) counts.set(key(this.#b, node), (counts.get(key(this.#b, node)) ?? 0) + 1);
		const removed = new Map<string, number>();
		const restA = nodesA.filter((node) => {
			const nodeKey = key(this.#a, node);
			const count = counts.get(nodeKey) ?? 0;
			if (count === 0) return true;
			counts.set(nodeKey, count - 1);
			removed.set(nodeKey, (removed.get(nodeKey) ?? 0) + 1);
			return false;
		});
		const restB = nodesB.filter((node) => {
			const nodeKey = key(this.#b, node);
			const count = removed.get(nodeKey) ?? 0;
			if (count === 0) return true;
			removed.set(nodeKey, count - 1);
			return false;
		});
		return [restA, restB];
	}

	/** The firings of a callback are a set of different shapes. How often each of them happened isn't compared. */
	#compareFirings(a: number, b: number, outerLoop: LoopKind, isEqual: boolean): void {
		const isLoop = this.#a.iterations[a]! > 1 || this.#b.iterations[b]! > 1;
		const firingsA = childrenOf(this.#a, a);
		const firingsB = childrenOf(this.#b, b);
		if (!isLoop) {
			this.#compareLater(firingsA[0]!, firingsB[0]!, outerLoop);
			return;
		}
		if (isEqual) return;
		const loop = outermost(outerLoop, callbackLoop(this.#a, a));
		const shapesA = new Set(firingsA.map((firing) => structureKey(this.#a, firing)));
		const shapesB = new Set(firingsB.map((firing) => structureKey(this.#b, firing)));
		const restA = firingsA.filter((firing) => !shapesB.has(structureKey(this.#a, firing)));
		const restB = firingsB.filter((firing) => !shapesA.has(structureKey(this.#b, firing)));
		// What only one side has is compared with the most similar firing of the other side.
		const unusedB = [...restB];
		for (const firing of restA.slice(0, MAX_LOOP_SHAPES)) {
			const others = restB.length > 0 ? unusedB : firingsB;
			if (others.length === 0) break;
			const partner = mostSimilar(others, (other) => this.#similarity(firing, other));
			if (others === unusedB) unusedB.splice(unusedB.indexOf(partner), 1);
			this.#compareLater(firing, partner, loop);
		}
		if (restA.length > 0) return;
		for (const firing of restB.slice(0, MAX_LOOP_SHAPES)) {
			this.#compareLater(
				mostSimilar(firingsA, (other) => this.#similarity(other, firing)),
				firing,
				loop,
			);
		}
	}

	/** Compares the children of two nodes with the same structure, so there is one partner for each child. */
	#compareValues(parentA: number, parentB: number, loop: LoopKind): void {
		const runsA = runsOf(this.#a, parentA);
		const runsB = runsOf(this.#b, parentB);
		for (let indexA = 0, indexB = 0; indexA < runsA.length && indexB < runsB.length;) {
			const a = runsA[indexA]!;
			const b = runsB[indexB]!;
			if (!this.#isEqual(a.node, b.node)) {
				this.#compareLater(a.node, b.node, outermost(loop, this.#loopAround(a.node, b.node)));
			}
			const count = Math.min(a.count, b.count);
			a.count -= count;
			b.count -= count;
			if (a.count === 0) indexA++;
			if (b.count === 0) indexB++;
		}
	}

	#loopAround(a: number, b: number): LoopKind {
		return isFolded(this.#a, a) || isFolded(this.#b, b) ? LoopKind.Await : LoopKind.None;
	}

	#compareChildren(parentA: number, parentB: number, loop: LoopKind): void {
		const [childrenA, childrenB] = this.#listChildren(parentA, parentB);
		this.#loops = this.#findLoops(childrenA, childrenB);
		const [ordinalsA, ordinalsB] = this.#countOrdinals(childrenA, childrenB);
		const key = (tree: CausalTree, node: number, ordinal: number): number =>
			hashKey(mix(tree.structure1[node]!, ordinal, LANE_1), tree.structure2[node]!);
		const pairs = align({
			lengthA: childrenA.length,
			lengthB: childrenB.length,
			isEqual: (a, b) => ordinalsA[a] === ordinalsB[b] && this.#isEqual(childrenA[a]!, childrenB[b]!),
			score: (a, b, isLarge) =>
				ordinalsA[a] === ordinalsB[b] ? this.#scorePair(childrenA[a]!, childrenB[b]!, isLarge) : -1,
			keyA: (a) => key(this.#a, childrenA[a]!, ordinalsA[a]!),
			keyB: (b) => key(this.#b, childrenB[b]!, ordinalsB[b]!),
		});

		let nextA = 0;
		let nextB = 0;
		const place = { parentA, parentB, afterA: -1, afterB: -1, loop };
		let hasSameAwaits = true;
		for (const [indexA, indexB] of pairs) {
			const a = childrenA[indexA]!;
			const b = childrenB[indexB]!;
			this.#addGap(childrenA.slice(nextA, indexA), childrenB.slice(nextB, indexB), a, b, place);
			const innerLoop = this.#loopAround(a, b);
			const isNext = nextA === indexA && nextB === indexB;
			// The first iteration of a loop often has no `await` before it. But what follows another call always has one or not.
			const isComparable = isNext && (innerLoop === LoopKind.None || indexA > 0);
			// Only the first one is interesting.
			if (hasSameAwaits && isComparable && this.#isAwaitDifferent(a, b)) {
				const waitsIn = this.#a.isAfterAwait[a] === 1 ? 'a' : 'b';
				this.#add('await', a, b, { ...place, loop: outermost(loop, innerLoop), waitsIn });
				hasSameAwaits = false;
			}
			if (!this.#isEqual(a, b)) this.#compareLater(a, b, outermost(loop, innerLoop));
			nextA = indexA + 1;
			nextB = indexB + 1;
			place.afterA = a;
			place.afterB = b;
		}
		this.#addGap(childrenA.slice(nextA), childrenB.slice(nextB), -1, -1, place);
	}

	#isAwaitDifferent(a: number, b: number): boolean {
		return this.#a.isAfterAwait[a] !== this.#b.isAfterAwait[b];
	}

	/**
	 * An application that loads several widgets often does something else for one of them, such as the one that is ready
	 * first or last. So the same function or callback has different children each time. If both sides called or registered
	 * it equally often, the first one belongs to the first one, and so on, even if others are more similar. This returns
	 * the position of each child among the ones with the same label, or -1 where any partner will do.
	 */
	#countOrdinals(childrenA: number[], childrenB: number[]): [Int32Array, Int32Array] {
		const [ordinalsA, countsA] = countByLabel(this.#a, childrenA);
		const [ordinalsB, countsB] = countByLabel(this.#b, childrenB);
		const keepIfEqual = (tree: CausalTree, children: number[], ordinals: Int32Array): Int32Array =>
			ordinals.map((ordinal, index) => {
				const key = labelKey(tree, children[index]!);
				const a = countsA.get(key);
				const b = countsB.get(key);
				return a?.count === b?.count && a?.isOrdered && b?.isOrdered ? ordinal : -1;
			});
		return [keepIfEqual(this.#a, childrenA, ordinalsA), keepIfEqual(this.#b, childrenB, ordinalsB)];
	}

	/**
	 * Lists the children of two nodes, with repeated calls as often as they happened. Equal children at the start and at
	 * the end are listed only once, because a loop can have a million of them.
	 */
	#listChildren(parentA: number, parentB: number): [number[], number[]] {
		const runsA = runsOf(this.#a, parentA);
		const runsB = runsOf(this.#b, parentB);
		const startA: number[] = [];
		const startB: number[] = [];
		const endA: number[] = [];
		const endB: number[] = [];
		const takeEqual = (runA: Run | undefined, runB: Run | undefined, listA: number[], listB: number[]): boolean => {
			if (!runA || !runB || !this.#isEqual(runA.node, runB.node)) return false;
			listA.push(runA.node);
			listB.push(runB.node);
			const count = Math.min(runA.count, runB.count);
			runA.count -= count;
			runB.count -= count;
			return true;
		};
		let firstA = 0;
		let firstB = 0;
		while (takeEqual(runsA[firstA], runsB[firstB], startA, startB)) {
			if (runsA[firstA]!.count === 0) firstA++;
			if (runsB[firstB]!.count === 0) firstB++;
		}
		let lastA = runsA.length - 1;
		let lastB = runsB.length - 1;
		while (lastA >= firstA && lastB >= firstB && takeEqual(runsA[lastA], runsB[lastB], endA, endB)) {
			if (runsA[lastA]!.count === 0) lastA--;
			if (runsB[lastB]!.count === 0) lastB--;
		}
		const expand = (runs: Run[]): number[] =>
			runs.flatMap(({ node, count }) => Array.from({ length: Math.min(count, MAX_RUN) }, () => node));
		return [
			[...startA, ...expand(runsA.slice(firstA, lastA + 1)), ...endA.reverse()],
			[...startB, ...expand(runsB.slice(firstB, lastB + 1)), ...endB.reverse()],
		];
	}

	/** Larger subtrees are worth more, so that small ones don't get in their way. */
	#scorePair(a: number, b: number, isLarge: boolean): number {
		const treeA = this.#a;
		const treeB = this.#b;
		if (treeA.type[a] !== treeB.type[b] || treeA.label[a] !== treeB.label[b]) return -1;
		if (treeA.type[a] === NodeType.Registration && treeA.callback[a] !== treeB.callback[b]) return -1;
		const sizeA = treeA.subtreeEnd[a]! - a;
		if (this.#hasEqualStructure(a, b)) return 1.5 + 2 * Math.log2(sizeA + 1);
		const sizeB = treeB.subtreeEnd[b]! - b;
		return 0.5 + (isLarge ? 0.3 : this.#similarity(a, b)) * Math.log2(Math.min(sizeA, sizeB) + 1);
	}

	/** Between 0 and 1: how many of the first children are equal. */
	#similarity(a: number, b: number): number {
		const childrenA = childrenOf(this.#a, a, SIMILARITY_SAMPLE);
		const childrenB = childrenOf(this.#b, b, SIMILARITY_SAMPLE);
		let equal = 0;
		const used = new Set<number>();
		for (const childA of childrenA) {
			const index = childrenB.findIndex((childB, i) => !used.has(i) && this.#hasEqualStructure(childA, childB));
			if (index === -1) continue;
			used.add(index);
			equal++;
		}
		return (2 * equal + 0.5) / (childrenA.length + childrenB.length + 0.5);
	}

	/** Adds the differences between two pairs of children. `endA` and `endB` are the next pair, or -1. */
	#addGap(
		onlyA: number[],
		onlyB: number[],
		endA: number,
		endB: number,
		place: Pick<Difference, 'parentA' | 'parentB' | 'afterA' | 'afterB' | 'loop'>,
	): void {
		if (onlyA.length === 0 && onlyB.length === 0) return;
		const hasWaited =
			(onlyA.length === 0 ? this.#a.hasWaited[place.parentA] : this.#a.isAfterAwait[onlyA[0]!]) === 1 &&
			(onlyB.length === 0 ? this.#b.hasWaited[place.parentB] : this.#b.isAfterAwait[onlyB[0]!]) === 1;
		const waitingA = onlyB.length > 0 ? waitingBetween(this.#a, place.parentA, place.afterA, endA) : [];
		const waitingB = onlyA.length > 0 ? waitingBetween(this.#b, place.parentB, place.afterB, endB) : [];
		const missing = onlyA.filter((node) => {
			if (this.#a.type[node] === NodeType.Caught) {
				this.#add('exception', node, -1, place, hasWaited);
				return false;
			}
			const waiting = takeWaiting(this.#a, node, this.#b, waitingB);
			if (waiting !== -1) this.#add('not-fired', node, waiting, place);
			return waiting === -1 && !this.#compareWithIteration(node, -1);
		});
		const extra = onlyB.filter((node) => {
			if (this.#b.type[node] === NodeType.Caught) {
				this.#add('exception', -1, node, place, hasWaited);
				return false;
			}
			const waiting = takeWaiting(this.#b, node, this.#a, waitingA);
			if (waiting !== -1) this.#add('not-fired', waiting, node, place);
			return waiting === -1 && !this.#compareWithIteration(-1, node);
		});
		for (let index = 0; index < Math.max(missing.length, extra.length); index++) {
			const a = missing[index] ?? -1;
			const b = extra[index] ?? -1;
			this.#add(a === -1 ? 'extra' : b === -1 ? 'missing' : 'replaced', a, b, place, hasWaited);
		}
	}

	/**
	 * In a loop around an `await`, equal iterations are folded. So one that is different, for example because its request
	 * failed, has no partner. What's different in it shows up in a comparison with the most similar iteration of the
	 * other side. It also splits the loop, and then the iterations after it can have no partner although they are the same
	 * as others. Those are left out, because the number of iterations isn't compared.
	 *
	 * Returns false if this isn't a loop.
	 */
	#compareWithIteration(a: number, b: number): boolean {
		const [tree, node, side] = b === -1 ? [this.#a, a, 'b' as const] : [this.#b, b, 'a' as const];
		const others = this.#loops.get(labelKey(tree, node))?.[side].slice(0, SIMILARITY_SAMPLE) ?? [];
		const pairWith = (other: number): [number, number] => (b === -1 ? [a, other] : [other, b]);
		if (others.length === 0) return false;
		if (others.some((other) => this.#hasEqualStructure(...pairWith(other)))) return true;
		const partner = mostSimilar(others, (other) => this.#similarity(...pairWith(other)));
		this.#compareLater(...pairWith(partner), LoopKind.Await);
		return true;
	}

	/** Lists the iterations of folded loops among the children of two nodes, by what they call. */
	#findLoops(childrenA: number[], childrenB: number[]): Loops {
		const loops: Loops = new Map();
		for (const [tree, children] of [[this.#a, childrenA] as const, [this.#b, childrenB] as const]) {
			for (const child of children) if (isFolded(tree, child)) loops.set(labelKey(tree, child), { a: [], b: [] });
		}
		if (loops.size === 0) return loops;
		for (const child of childrenA) loops.get(labelKey(this.#a, child))?.a.push(child);
		for (const child of childrenB) loops.get(labelKey(this.#b, child))?.b.push(child);
		return loops;
	}

	/** Joins a call that is missing and extra in the same stretch of the same function: it comes at another position. */
	#findSwaps(): void {
		const extras = new Map<string, Difference[]>();
		const key = (tree: CausalTree, node: number, { parentA, parentB }: Difference): string =>
			`${parentA} ${parentB} ${structureKey(tree, node)}`;
		for (const difference of this.#differences) {
			const { b, operation } = difference;
			if (operation === 'extra' || operation === 'replaced') addToList(extras, key(this.#b, b, difference), difference);
		}
		if (extras.size === 0) return;
		const swaps = new Set<Difference>();
		const settled = new Set<Difference>();
		for (const origin of this.#differences) {
			if (origin.operation !== 'missing' && origin.operation !== 'replaced') continue;
			const target = extras.get(key(this.#a, origin.a, origin))?.find(({ b }) => b !== -1);
			// Only calls that nothing interrupts have an order. Whatever runs after an `await` can come at any time.
			if (!target || this.#partners.get(this.#a.unit[origin.a]!) !== this.#b.unit[target.b]) continue;
			const swap = this.#swapBetween(origin, target);
			if (!swap) continue;
			swaps.add(swap);
			splitReplacement(origin, target, settled);
		}
		this.#differences = [...this.#differences.filter((difference) => !settled.has(difference)), ...swaps];
	}

	/** The call that is `origin.a` in A and `target.b` in B, and the common call that it comes before in one of them. */
	#swapBetween(origin: Difference, target: Difference): Difference | undefined {
		if (target.afterA !== -1 && target.afterA > origin.a) {
			return { ...origin, operation: 'order', b: target.afterB };
		}
		if (origin.afterB !== -1 && origin.afterB > target.b) {
			return { ...target, operation: 'order', a: origin.afterA };
		}
		return undefined;
	}

	/**
	 * A catch block that only one side reached doesn't say where the exception came from. If one of the calls right
	 * before it ended earlier than in the other tree, the deepest of those is the best guess.
	 */
	#findExceptions(): void {
		const caught = this.#differences.filter(({ operation }) => operation === 'exception');
		if (caught.length === 0) return;
		// The first difference after the last child that both trees have, by the call in which it is.
		const endedEarlyA = new Map<number, Difference>();
		const endedEarlyB = new Map<number, Difference>();
		const lastChildA = memoize((node) => lastChildOf(this.#a, node));
		const lastChildB = memoize((node) => lastChildOf(this.#b, node));
		for (const difference of this.#differences) {
			const { operation, parentA, parentB, afterA, afterB } = difference;
			if (operation === 'missing' && !endedEarlyB.has(parentB) && afterB === lastChildB(parentB)) {
				endedEarlyB.set(parentB, difference);
			}
			if (operation === 'extra' && !endedEarlyA.has(parentA) && afterA === lastChildA(parentA)) {
				endedEarlyA.set(parentA, difference);
			}
		}
		const explained = new Set<Difference>();
		for (const difference of caught) {
			const isInA = difference.a !== -1;
			const [tree, endedEarly] = isInA ? [this.#a, endedEarlyA] : [this.#b, endedEarlyB];
			const node = isInA ? difference.a : difference.b;
			let origin: Difference | undefined;
			let call = childBefore(tree, node);
			while (call !== -1 && tree.type[call] === NodeType.Call) {
				origin = endedEarly.get(call) ?? origin;
				call = lastChildOf(tree, call);
			}
			// Without an earlier difference, all that's known is which function caught it.
			const { parentA, parentB, positionA, positionB } = origin ?? difference;
			if (origin) explained.add(origin);
			difference.a = isInA ? parentA : -1;
			difference.b = isInA ? -1 : parentB;
			difference.positionA = positionA;
			difference.positionB = positionB;
			difference.caught = node;
			if (origin) difference.skipped = isInA ? origin.b : origin.a;
		}
		this.#differences = this.#differences.filter((difference) => !explained.has(difference));
	}

	/**
	 * Finds subtrees that are missing at one place and extra at another one that is unrelated in time. That's what a race
	 * looks like: whoever comes first initializes something, and whoever comes last handles the complete result.
	 */
	#findMoves(): void {
		for (let round = 0; round < MAX_MOVE_ROUNDS; round++) {
			// Usually only the turn is another one, and the place is the same. So those come first.
			const moves = [...this.#pairMoves(true), ...this.#pairMoves(false)];
			if (moves.length === 0) return;
			this.#differences = [...this.#differences, ...moves];
			for (const { a, b, loop } of moves) {
				if (!this.#hasEqualStructure(a, b)) this.#compareLater(a, b, outermost(loop, LoopKind.Callback));
			}
			this.#comparePending();
		}
	}

	#pairMoves(isSamePlace: boolean): Difference[] {
		const placeA = (parent: number): number => (isSamePlace ? this.#a.path[parent]! : 0);
		const placeB = (parent: number): number => (isSamePlace ? this.#b.path[parent]! : 0);
		const origins = new Map<string, Difference[]>();
		for (const difference of this.#differences) {
			const { a, parentA, operation } = difference;
			if (operation !== 'missing' && operation !== 'replaced') continue;
			addToList(origins, `equal ${structureKey(this.#a, a)} ${placeA(parentA)}`, difference);
			addToList(origins, `similar ${labelKey(this.#a, a)} ${placeA(parentA)}`, difference);
		}
		const moves: Difference[] = [];
		const settled = new Set<Difference>();
		for (const target of this.#differences) {
			const { b, parentB, operation } = target;
			if (operation !== 'extra' && operation !== 'replaced') continue;
			const equal = origins.get(`equal ${structureKey(this.#b, b)} ${placeB(parentB)}`);
			const similar = origins.get(`similar ${labelKey(this.#b, b)} ${placeB(parentB)}`);
			const origin = this.#findOrigin(equal, target, true) ?? this.#findOrigin(similar, target, false);
			if (!origin) continue;
			moves.push(this.#moveBetween(origin, target));
			splitReplacement(origin, target, settled);
		}
		this.#differences = this.#differences.filter((difference) => !settled.has(difference));
		return moves;
	}

	#findOrigin(candidates: Difference[] | undefined, target: Difference, isEqual: boolean): Difference | undefined {
		if (!candidates) return undefined;
		// Drop the ones at the start that were used already, so that they aren't looked at again and again.
		while (candidates.length > 0 && candidates[0]!.a === -1) candidates.shift();
		let best: Difference | undefined;
		let bestSimilarity = -1;
		let tried = 0;
		for (const candidate of candidates) {
			if (candidate.a === -1 || candidate === target) continue;
			if (tried++ >= MAX_MOVE_CANDIDATES) break;
			if (!this.#isUnrelated(candidate.a, target.b)) continue;
			if (isEqual) return candidate;
			const similarity = this.#similarity(candidate.a, target.b);
			if (similarity > bestSimilarity) {
				bestSimilarity = similarity;
				best = candidate;
			}
		}
		return best;
	}

	/** Whether neither of the two places is guaranteed to be reached before the other. */
	#isUnrelated(a: number, b: number): boolean {
		const unitA = this.#partners.get(this.#a.unit[a]!);
		const unitB = this.#b.unit[b]!;
		return unitA !== undefined && !isInside(this.#b, unitA, unitB) && !isInside(this.#b, unitB, unitA);
	}

	#moveBetween(origin: Difference, target: Difference): Difference {
		return {
			operation: 'moved',
			a: origin.a,
			b: target.b,
			parentA: origin.parentA,
			parentB: target.parentB,
			afterA: origin.afterA,
			afterB: target.afterB,
			positionA: origin.positionA,
			positionB: target.positionB,
			loop: outermost(origin.loop, target.loop),
		};
	}
}

/** When a call returned. Registering a callback takes no time, even if it's canceled later. */
export function endOf(tree: CausalTree, node: number): number {
	return tree.type[node] === NodeType.Registration ? tree.firstEvent[node]! : tree.lastEvent[node]!;
}

/** The loop that says less about the program. */
export function outermost(a: LoopKind, b: LoopKind): LoopKind {
	return a > b ? a : b;
}

const TIMERS = new Set(['timeout', 'interval', 'raf', 'idle']);

/** The kind of loop that a registration or an event with several firings is. */
export function callbackLoop(tree: CausalTree, node: number): LoopKind {
	const cause = tree.labels.labels[tree.label[node]!];
	return cause?.type === 'text' && TIMERS.has(cause.text) ? LoopKind.Timer : LoopKind.Callback;
}

/** Takes the call out of two differences that has been found on both sides. What else was replaced stays. */
function splitReplacement(origin: Difference, target: Difference, settled: Set<Difference>): void {
	if (origin.operation === 'replaced') origin.operation = 'extra';
	else settled.add(origin);
	origin.a = -1;
	if (target.operation === 'replaced') target.operation = 'missing';
	else settled.add(target);
	target.b = -1;
}

/** The same for nodes that could stand for the same thing: the same call, or the same callback for the same cause. */
export function labelKey(tree: CausalTree, node: number): number {
	return (tree.label[node]! * 8 + tree.type[node]!) * 0x4000000 + tree.callback[node]!;
}

/** Numbers the calls and registrations among the siblings with the same label. Other nodes get -1. */
function countByLabel(
	tree: CausalTree,
	siblings: number[],
): [ordinals: Int32Array, counts: Map<number, { count: number; unit: number; isOrdered: boolean }>] {
	const counts = new Map<number, { count: number; unit: number; isOrdered: boolean }>();
	const ordinals = Int32Array.from(siblings, (node) => {
		const isRegistration = tree.type[node] === NodeType.Registration;
		if (!isRegistration && tree.type[node] !== NodeType.Call) return -1;
		const key = labelKey(tree, node);
		const unit = tree.unit[node]!;
		const counted = counts.get(key) ?? { count: 0, unit, isOrdered: true };
		counts.set(key, counted);
		// Calls from several callbacks, or after an `await`, come in the order in which the network answered.
		if (!isRegistration && counted.unit !== unit) counted.isOrdered = false;
		return counted.count++;
	});
	return [ordinals, counts];
}

function structureKey(tree: CausalTree, node: number): number {
	return hashKey(tree.structure1[node]!, tree.structure2[node]!);
}

function memoize(compute: (node: number) => number): (node: number) => number {
	const results = new Map<number, number>();
	return (node) => {
		let result = results.get(node);
		if (result === undefined) results.set(node, (result = compute(node)));
		return result;
	};
}

/** The last compared child before `node` in the same parent, or -1. */
export function childBefore(tree: CausalTree, node: number): number {
	let last = -1;
	for (let child = tree.firstChild[tree.parent[node]!]!; child !== node; child = tree.nextSibling[child]!) {
		if (tree.isCompared[child] === 1) last = child;
	}
	return last;
}

/** The last compared child, or -1. */
export function lastChildOf(tree: CausalTree, node: number): number {
	let last = -1;
	for (let child = tree.firstChild[node]!; child !== -1; child = tree.nextSibling[child]!) {
		if (tree.isCompared[child] === 1) last = child;
	}
	return last;
}

/** Whether `node` is `ancestor` or below it. */
export function isInside(tree: CausalTree, node: number, ancestor: number): boolean {
	return node >= ancestor && node < tree.subtreeEnd[ancestor]!;
}

/** Whether a node stands for several iterations of a loop around an `await`, or for several firings. */
export function isFolded(tree: CausalTree, node: number): boolean {
	const type = tree.type[node];
	return tree.iterations[node]! > 1 && type !== NodeType.Registration && type !== NodeType.Event;
}

/** The children that count in a comparison. */
export function childrenOf(tree: CausalTree, node: number, limit: number = Infinity): number[] {
	const children: number[] = [];
	for (let child = tree.firstChild[node]!; child !== -1; child = tree.nextSibling[child]!) {
		if (children.length >= limit) break;
		if (tree.isCompared[child] === 1) children.push(child);
	}
	return children;
}

/** A call that happened `count` times in a row. */
interface Run {
	node: number;
	count: number;
}

function runsOf(tree: CausalTree, node: number): Run[] {
	return childrenOf(tree, node).map((child) => ({ node: child, count: tree.repeat[child]! }));
}

function groupByCause(tree: CausalTree, root: number): Map<string, number[]> {
	const groups = new Map<string, number[]>();
	for (const node of childrenOf(tree, root)) {
		const key = `${tree.type[node]} ${tree.label[node]} ${tree.callback[node]}`;
		for (let count = 0; count < Math.min(tree.repeat[node]!, MAX_RUN); count++) addToList(groups, key, node);
	}
	return groups;
}

function addToList<Key, Value>(lists: Map<Key, Value[]>, key: Key, value: Value): void {
	const list = lists.get(key);
	if (list) list.push(value);
	else lists.set(key, [value]);
}

function mostSimilar(nodes: number[], similarity: (node: number) => number): number {
	let best = nodes[0]!;
	let bestSimilarity = -1;
	for (const node of nodes.slice(0, SIMILARITY_SAMPLE)) {
		const value = similarity(node);
		if (value <= bestSimilarity) continue;
		best = node;
		bestSimilarity = value;
	}
	return best;
}

/** The registrations between two children whose callback didn't run. */
function waitingBetween(tree: CausalTree, parent: number, after: number, end: number): number[] {
	const nodes: number[] = [];
	let child = after === -1 ? tree.firstChild[parent]! : tree.nextSibling[after]!;
	for (; child !== -1 && child !== end; child = tree.nextSibling[child]!) {
		if (isWaiting(tree, child)) nodes.push(child);
	}
	return nodes;
}

function isWaiting(tree: CausalTree, node: number): boolean {
	return tree.state[node] === RegistrationState.Pending || tree.state[node] === RegistrationState.Cancelled;
}

/** Removes and returns the first waiting registration of the same kind as `node`, or returns -1. */
function takeWaiting(tree: CausalTree, node: number, other: CausalTree, waiting: number[]): number {
	if (tree.type[node] !== NodeType.Registration) return -1;
	const index = waiting.findIndex((candidate) => other.label[candidate] === tree.label[node]);
	return index === -1 ? -1 : waiting.splice(index, 1)[0]!;
}
