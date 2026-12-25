/**
 * Counts how often each function called each other one, in all recordings.
 *
 * Libraries such as React do everything in one callback that runs again and again, at places in the tree that differ
 * from run to run. Such places can't be compared one by one. But a function that a component always calls five times
 * and never in the other mode is a real difference, wherever the calls are. These counts also don't depend on which
 * recordings are compared with each other.
 */

import { NodeType, RegistrationState, type CausalTree } from '../trace/causal.ts';
import { labelKey, LoopKind, callbackLoop } from './tree-diff.ts';
import type { CountRange } from './types.ts';

/** A function and what it calls, or a callback that it schedules. */
export interface CallPair {
	/** The label of the function, or 0 for what the page itself does. */
	caller: number;
	/** One of the `calledKeys()` of the call or registration. */
	called: number;
}

/** Stands for a callback that was canceled. No node of a causal tree has this type. */
const CANCELED = 7;
const CALLBACKS = 0x4000000;

/**
 * What a node stands for, the same in all trees: a call, a callback that ran, and a callback that was canceled. The
 * callback of an interval or a listener can run before it's canceled, and one that never ran stands for nothing.
 */
function calledKeys(tree: CausalTree, node: number): number[] {
	const keys = isCallback(tree, node) && tree.callback[node] === 0 ? [] : [labelKey(tree, node)];
	const isCanceled = tree.state[node] === RegistrationState.Cancelled || tree.state[node] === RegistrationState.Stopped;
	if (isCanceled) keys.push(canceledKey(tree, node));
	return keys;
}

/** Without the callback, because it's only known if it ran. */
function canceledKey(tree: CausalTree, node: number): number {
	return (tree.label[node]! * 8 + CANCELED) * CALLBACKS;
}

function isCallback(tree: CausalTree, node: number): boolean {
	return tree.type[node] === NodeType.Registration || tree.type[node] === NodeType.Event;
}

/** The parts of one of the `calledKeys()`. */
export function parseCalledKey(called: number): { label: number; callback: number; isCanceled: boolean } {
	const callback = called % CALLBACKS;
	const node = Math.floor(called / CALLBACKS);
	return { label: Math.floor(node / 8), callback, isCanceled: node % 8 === CANCELED };
}

/** How often something happened in each recording. */
interface Counts {
	a: number[];
	b: number[];
}

export interface PairDifference extends CallPair {
	counts: { a: CountRange; b: CountRange };
}

/**
 * - `logical`: without the repeats of timers and of loops around an `await`, whose number depends on time.
 * - `total`: every single call.
 */
type Weight = 'logical' | 'total';

/** Larger differences than this between recordings of two modes are no coincidence. */
const CLEAR_FACTOR = 2;
const CLEAR_DISTANCE = 3;

export class CallGraph {
	#size: { a: number; b: number } = { a: 0, b: 0 };
	/** By caller and called. */
	#pairs: Map<number, Map<number, Record<Weight, Counts>>> = new Map();
	#callers: Map<number, Record<Weight, Counts>> = new Map();

	/** Adds a recording. */
	add(mode: 'a' | 'b', tree: CausalTree): void {
		const recording = this.#size[mode]++;
		const add = (counts: Record<Weight, Counts>, logical: number, total: number): void => {
			counts.logical[mode][recording] = (counts.logical[mode][recording] ?? 0) + logical;
			counts.total[mode][recording] = (counts.total[mode][recording] ?? 0) + total;
		};
		forEachCall(tree, (_, caller, called, logical, total) => {
			let calls = this.#pairs.get(caller);
			if (!calls) this.#pairs.set(caller, (calls = new Map()));
			let counts = calls.get(called);
			if (!counts) calls.set(called, (counts = emptyCounts()));
			add(counts, logical, total);
		});
		forEachRun(tree, (label, logical, total) => {
			let counts = this.#callers.get(label);
			if (!counts) this.#callers.set(label, (counts = emptyCounts()));
			add(counts, logical, total);
		});
	}

	/** How often a call happened in the recordings of each mode. */
	countsOf({ caller, called }: CallPair): PairDifference['counts'] {
		const counts = this.#pairs.get(caller)?.get(called)?.total ?? emptyCounts().total;
		return { a: rangeOf(this.#fill(counts.a, 'a')), b: rangeOf(this.#fill(counts.b, 'b')) };
	}

	/**
	 * Lists the calls that happen always in one mode and never in the other, or much more often. If a function itself
	 * runs more often, what it calls is only listed if the number of calls in one run is different too.
	 */
	clearDifferences(): PairDifference[] {
		return this.#findDifferences('logical', isClear).differences;
	}

	/**
	 * Lists calls that always happen equally often in one mode, and always a bit more often in the other. With a few
	 * recordings, that can be a coincidence.
	 */
	smallDifferences(): PairDifference[] {
		const isSmall = (a: number[], b: number[]): boolean =>
			isConstant(a) && isConstant(b) && a[0] !== b[0] && !isClear(a, b);
		return this.#findDifferences('logical', isSmall).differences;
	}

	/**
	 * Lists all calls whose numbers in the two modes never overlap. This includes repeats of loops that depend on time,
	 * and small differences.
	 */
	countDifferences(): PairDifference[] {
		const { differences, inherited } = this.#findDifferences('total', areSeparate);
		return [...differences, ...withoutCause(differences, inherited)].filter(
			({ called }) => !parseCalledKey(called).isCanceled,
		);
	}

	/** The recording whose counts are the closest to those of all others of its mode. */
	mostTypical(mode: 'a' | 'b'): number {
		const distances = Array.from({ length: this.#size[mode] }, () => 0);
		for (const calls of this.#pairs.values()) {
			for (const { logical } of calls.values()) {
				const counts = this.#fill(logical[mode], mode);
				const middle = counts.toSorted((x, y) => x - y)[counts.length >> 1]!;
				counts.forEach((count, recording) => (distances[recording]! += Math.abs(count - middle)));
			}
		}
		return distances.indexOf(Math.min(...distances));
	}

	/** Also returns the calls that are only `inherited`: they happen more often because their caller runs more often. */
	#findDifferences(
		weight: Weight,
		differ: (a: number[], b: number[]) => boolean,
	): { differences: PairDifference[]; inherited: PairDifference[] } {
		const differences: PairDifference[] = [];
		const inherited: PairDifference[] = [];
		for (const [caller, calls] of this.#pairs) {
			const runs = this.#callers.get(caller)?.[weight];
			// The page itself runs once.
			const [runsA, runsB] = (['a', 'b'] as const).map((mode) =>
				caller === 0 ? this.#fill([], mode).map(() => 1) : this.#fill(runs?.[mode] ?? [], mode),
			) as [number[], number[]];
			const hasRun = runsA.some((count) => count > 0) && runsB.some((count) => count > 0);
			if (!hasRun) continue;
			const isCallerDifferent = areSeparate(runsA, runsB);
			for (const [called, counts] of calls) {
				const a = this.#fill(counts[weight].a, 'a');
				const b = this.#fill(counts[weight].b, 'b');
				if (!differ(a, b)) continue;
				const perRun = (values: number[], all: number[]): number[] =>
					values.map((value, index) => (all[index] === 0 ? 0 : value / all[index]!));
				const isInherited = isCallerDifferent && !hasClearRatio(perRun(a, runsA), perRun(b, runsB));
				const difference = { caller, called, counts: { a: rangeOf(a), b: rangeOf(b) } };
				(isInherited ? inherited : differences).push(difference);
			}
		}
		return { differences, inherited };
	}

	/** Adds zeros for the recordings in which something never happened. */
	#fill(counts: number[], mode: 'a' | 'b'): number[] {
		return Array.from({ length: this.#size[mode] }, (_, recording) => counts[recording] ?? 0);
	}
}

/**
 * Lists the inherited differences that nothing else explains. A function that schedules itself, such as one that polls,
 * runs more often because of its own calls, so none of its calls would be in the list.
 */
function withoutCause(differences: PairDifference[], inherited: PairDifference[]): PairDifference[] {
	const explained = new Set(differences.map(({ called }) => functionOf(called)));
	const chosen: PairDifference[] = [];
	let left = inherited;
	while (left.length > 0) {
		const count = left.length;
		left = left.filter(({ caller, called }) => {
			if (!explained.has(caller)) return true;
			explained.add(functionOf(called));
			return false;
		});
		if (left.length < count) continue;
		const next = left.find(({ caller, called }) => functionOf(called) === caller) ?? left[0]!;
		chosen.push(next);
		explained.add(functionOf(next.called));
		left = left.filter((difference) => difference !== next);
	}
	return chosen;
}

/** The label of the function that is called or scheduled. */
export function functionOf(called: number): number {
	const { label, callback } = parseCalledKey(called);
	return callback || label;
}

/** The label of the function that a node calls or schedules, or 0. */
export function calleeOf(tree: CausalTree, node: number): number {
	return isRun(tree, node) ? tree.label[node]! : tree.callback[node]!;
}

/** The pair for a call, or for a callback that ran. */
export function pairOf(tree: CausalTree, node: number): CallPair {
	return { caller: enclosingLabel(tree, tree.parent[node]!), called: labelKey(tree, node) };
}

/** The pairs for everything that a node stands for. */
export function pairsOfNode(tree: CausalTree, node: number): CallPair[] {
	const caller = enclosingLabel(tree, tree.parent[node]!);
	return calledKeys(tree, node).map((called) => ({ caller, called }));
}

/** The pair for a callback that was canceled. */
export function canceledPairOf(tree: CausalTree, node: number): CallPair {
	return { caller: enclosingLabel(tree, tree.parent[node]!), called: canceledKey(tree, node) };
}

/** The label of the function or script that a node is in, or 0. */
export function enclosingLabel(tree: CausalTree, node: number): number {
	return tree.label[enclosingRun(tree, node)]!;
}

/** The run of a function or script that a node is in, or the root. */
export function enclosingRun(tree: CausalTree, node: number): number {
	let current = node;
	while (current > 0 && !isRun(tree, current)) current = tree.parent[current]!;
	return current;
}

/** Lists where a run of a function itself makes a call, and not the functions that it calls. */
export function findOwnCalls(tree: CausalTree, run: number, called: number): number[] {
	const found: number[] = [];
	const end = tree.subtreeEnd[run]!;
	for (let node = run + 1; node < end; node = isRun(tree, node) ? tree.subtreeEnd[node]! : node + 1) {
		if (isCounted(tree, node) && calledKeys(tree, node).includes(called)) found.push(node);
	}
	return found;
}

/** Finds the node at which a mode has called something more than `count` times. */
export function findCall(tree: CausalTree, pair: CallPair, count: number): number {
	let found = -1;
	let calls = 0;
	forEachCall(tree, (node, caller, called, logical) => {
		if (calls > count || caller !== pair.caller || called !== pair.called) return;
		calls += logical;
		found = node;
	});
	return found;
}

export function isRun(tree: CausalTree, node: number): boolean {
	return tree.type[node] === NodeType.Call || tree.type[node] === NodeType.Script;
}

/** Calls `visit` for each function that ran, with its label and how many runs the node stands for. */
function forEachRun(tree: CausalTree, visit: (label: number, logical: number, total: number) => void): void {
	const { logical, total } = weightsOf(tree);
	for (let node = 1; node < tree.size; node++) {
		if (isRun(tree, node)) visit(tree.label[node]!, logical[node]!, total[node]!);
	}
}

/** Calls `visit` for each call, callback, canceled callback and catch block, with the function that it's in. */
function forEachCall(
	tree: CausalTree,
	visit: (node: number, caller: number, called: number, logical: number, total: number) => void,
): void {
	const { logical, total } = weightsOf(tree);
	const callers = new Int32Array(tree.size);
	for (let node = 1; node < tree.size; node++) {
		const parent = tree.parent[node]!;
		callers[node] = isRun(tree, parent) ? tree.label[parent]! : callers[parent]!;
		if (!isCounted(tree, node)) continue;
		for (const called of calledKeys(tree, node)) {
			const firings = isCallback(tree, node) && !parseCalledKey(called).isCanceled ? tree.iterations[node]! : 1;
			visit(node, callers[node]!, called, logical[node]!, total[node]! * firings);
		}
	}
}

/** The call of a callback is counted together with its registration. */
function isCounted(tree: CausalTree, node: number): boolean {
	if (tree.type[node] === NodeType.Firing) return false;
	const parent = tree.parent[node]!;
	const isCalledBack = tree.type[parent] === NodeType.Firing && tree.firstChild[parent] === node;
	return !isCalledBack || tree.label[node] !== tree.callback[tree.parent[parent]!];
}

/** How many calls each node stands for, together with the nodes around it. */
function weightsOf(tree: CausalTree): Record<Weight, Float64Array> {
	const logical = new Float64Array(tree.size).fill(1);
	const total = new Float64Array(tree.size).fill(1);
	for (let node = 1; node < tree.size; node++) {
		const parent = tree.parent[node]!;
		const repeat = tree.repeat[node]!;
		const isFiring = tree.type[node] === NodeType.Firing;
		const iterations = isCallback(tree, node) ? 1 : tree.iterations[node]!;
		const isTimed = !isFiring || callbackLoop(tree, parent) === LoopKind.Timer;
		logical[node] = logical[parent]! * repeat * (isTimed ? 1 : iterations);
		total[node] = total[parent]! * repeat * iterations;
	}
	return { logical, total };
}

function emptyCounts(): Record<Weight, Counts> {
	return { logical: { a: [], b: [] }, total: { a: [], b: [] } };
}

function rangeOf(counts: number[]): CountRange {
	return [Math.min(...counts), Math.max(...counts)];
}

/** Orders two lists of numbers by size, or returns `undefined` if they overlap. */
function separate(a: number[], b: number[]): { low: CountRange; high: CountRange } | undefined {
	const [rangeA, rangeB] = [rangeOf(a), rangeOf(b)];
	if (rangeA[1] < rangeB[0]) return { low: rangeA, high: rangeB };
	return rangeB[1] < rangeA[0] ? { low: rangeB, high: rangeA } : undefined;
}

function areSeparate(a: number[], b: number[]): boolean {
	return separate(a, b) !== undefined;
}

function isClear(a: number[], b: number[]): boolean {
	const ranges = separate(a, b);
	if (!ranges) return false;
	const { low, high } = ranges;
	if (low[1] === 0) return true;
	const distance = high[0] - low[1];
	const variation = Math.max(low[1] - low[0], high[1] - high[0]);
	return high[0] >= low[1] * CLEAR_FACTOR && distance >= CLEAR_DISTANCE && distance > 2 * variation;
}

function isConstant(counts: number[]): boolean {
	return counts.every((count) => count === counts[0]);
}

function hasClearRatio(a: number[], b: number[]): boolean {
	const ranges = separate(a, b);
	return ranges !== undefined && ranges.high[0] >= ranges.low[1] * CLEAR_FACTOR;
}
