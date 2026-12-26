/**
 * Compares the causal trees of all recordings, and separates real differences from noise. There are two sources:
 *
 * - The first differences between the trees of a typical recording of each mode. Outside of loops, a difference is real
 *   if every recording of B shows it and no recordings of the same mode differ there. In a loop, that's only enough if
 *   recordings of the same mode are always equal.
 * - The number of calls from one function to another, in all recordings. If a function always does something in one mode
 *   and never in the other, that's real, however much noise there is around it. Small differences are only real if they
 *   are the same in many recordings, and rare calls in a library only if they are also at the same place in all of them.
 */

import { buildCausalTree, NodeType, type CausalTree } from '../trace/causal.ts';
import type { FunctionIndex } from '../trace/labels.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';
import {
	CallGraph,
	calleeOf,
	enclosingLabel,
	findCall,
	functionOf,
	pairOf,
	pairsOfNode,
	parseCalledKey,
	type CallPair,
	type PairDifference,
} from './call-graph.ts';
import { NodeDescriber } from './describe.ts';
import { ExtraScripts } from './extra-scripts.ts';
import type { ComparedMode } from './findings.ts';
import type { FunctionCatalog, FunctionSource } from './functions.ts';
import { joinNestedListeners } from './nested-listeners.ts';
import { NoiseModel, placeDifferences, siteOfNode, type PlacedDifference } from './noise.ts';
import type { ComparedTrees } from './scope.ts';
import type { ScriptOrder } from './script-order.ts';
import {
	callbackLoop,
	childBefore,
	childrenOf,
	diffTrees,
	endOf,
	isFolded,
	labelKey,
	lastChildOf,
	LoopKind,
	outermost,
	type Difference,
} from './tree-diff.ts';
import type { DiffReport } from './types.ts';

/** With this many recordings of each mode, a call that always happens 5 times in A and 6 times in B is no coincidence. */
export const MANY_RECORDINGS = 5;
/** A library has thousands of functions, so one that only runs once or twice in some recordings is a coincidence. */
const MIN_LIBRARY_CALLS = 3;

export interface ModeStatistics {
	/** Medians of all recordings. */
	calls: number;
	functions: number;
	unknownShare: number;
	orders: ScriptOrder[];
}

export interface TreeComparison {
	/** The most typical recording of each mode. The nodes of all differences are from these two. */
	typical: { a: ComparedMode; b: ComparedMode };
	/** The most important one comes first. */
	real: PlacedDifference[];
	/** Whether a call is only there because one mode loads another script, whose function it is. */
	isExtraCall: (difference: PlacedDifference) => boolean;
	moved: PlacedDifference[];
	noise: DiffReport['noise'];
	/** Differences in the application's code that can be a coincidence, because there are only a few recordings. */
	uncertain: number;
	/** Calls that didn't make the versions diverge, but happened more often in one of them. */
	repeats: PairDifference[];
	trees: ComparedTrees;
	/** Differences between two functions of libraries that were left out, because the application's own code differs. */
	inLibraries: number;
	modes: { a: ModeStatistics; b: ModeStatistics };
	/** How many calls the typical recording of A has, and how many of them are in loops. Return values aren't compared there. */
	calls: { all: number; repeated: number };
}

export interface TreeComparisonOptions {
	/** Both modes have the return values of calls. */
	values: boolean;
	/** Whether a function is from a package, and not from the application itself. */
	isLibrary: (script: ScriptRecord, fn: FunctionRecord) => boolean;
	/** Nobody reads more than this, and they can take a lot of memory. */
	/** Lists everything that can be a difference, also what is usually left out: small ones, and those in libraries. */
	isThorough: boolean;
	maxNoisePlaces: number;
}

/** Compares two lists of recordings. `catalog` has their functions, first the ones of all recordings of A. */
export function compareTrees(
	a: Recording[],
	b: Recording[],
	catalog: FunctionCatalog,
	{ values, isLibrary, maxNoisePlaces, isThorough }: TreeComparisonOptions,
): TreeComparison {
	const treesA = new TreeStore(a, catalog, 0);
	const treesB = new TreeStore(b, catalog, a.length);
	const graph = new CallGraph();
	const collect = (mode: 'a' | 'b', trees: TreeStore): { typical: number; statistics: ModeStatistics } => {
		const statistics = new StatisticsCollector(catalog.sources[mode === 'a' ? 0 : 1]!);
		for (let index = 0; index < trees.size; index++) {
			const tree = trees.get(index);
			graph.add(mode, tree);
			statistics.add(tree);
		}
		return { typical: graph.mostTypical(mode), statistics: statistics.summarize() };
	};
	const { typical: typicalA, statistics: statisticsA } = collect('a', treesA);
	const { typical: typicalB, statistics: statisticsB } = collect('b', treesB);
	const treeA = treesA.keep(typicalA);
	const treeB = treesB.keep(typicalB);
	const modeA = {
		tree: treeA,
		describer: new NodeDescriber(treeA, catalog.sources[0]!),
		recording: a[typicalA]!,
	};
	const modeB = {
		tree: treeB,
		describer: new NodeDescriber(treeB, catalog.sources[1]!),
		recording: b[typicalB]!,
	};

	const compare = (x: CausalTree, y: CausalTree): PlacedDifference[] =>
		placeDifferences(x, y, diffTrees(x, y, { values }));
	const noise = new NoiseModel();
	const places = new NoisePlaces(maxNoisePlaces);
	const addNoise = (mode: ComparedMode, other: CausalTree): void => {
		const differences = compare(mode.tree, other);
		noise.add(differences);
		// In a comparison of two recordings of the same mode, the typical one is "A".
		for (const { parentA } of differences) places.add(mode, parentA);
	};
	const differences = compare(treeA, treeB);
	const siteCounts = new SiteCounts(differences);
	for (let index = 0; index < a.length; index++) {
		const tree = treesA.get(index);
		siteCounts.add('a', tree);
		if (index !== typicalA) addNoise(modeA, tree);
	}
	/** In how many recordings of B a difference shows up. */
	const seen = new Map<string, number>();
	const countSignatures = (list: PlacedDifference[]): void => {
		for (const signature of new Set(list.map((difference) => difference.signature))) {
			seen.set(signature, (seen.get(signature) ?? 0) + 1);
		}
	};
	countSignatures(differences);
	for (let index = 0; index < b.length; index++) {
		const tree = treesB.get(index);
		siteCounts.add('b', tree);
		if (index === typicalB) continue;
		addNoise(modeB, tree);
		countSignatures(compare(treeA, tree));
	}

	const isLibraryLabel = memoize((label: number): boolean => {
		const entry = catalog.labels.labels[label];
		return entry?.type === 'function' && isLibrary(entry.script, entry.fn);
	});
	const isInLibrary = ({ caller, called }: CallPair): boolean =>
		isLibraryLabel(caller) && isLibraryLabel(functionOf(called));
	const isRare = ({ counts: { a, b }, ...pair }: PairDifference): boolean =>
		isInLibrary(pair) && Math.max(a[0], b[0]) < MIN_LIBRARY_CALLS;
	const allClearPairs = graph.clearDifferences();
	const clearPairs = allClearPairs.filter((pair) => !isRare(pair));
	const smallPairs = graph.smallDifferences().filter((pair) => !isInLibrary(pair));
	const hasMany = isThorough || Math.min(a.length, b.length) >= MANY_RECORDINGS;
	const certainPairs = hasMany ? [...clearPairs, ...smallPairs] : clearPairs;
	const certainKeys = new Set(certainPairs.map(keyOf));
	const isCertain = (tree: CausalTree, node: number): boolean => certainKeys.has(keyOf(pairOf(tree, node)));
	const rareKeys = new Set(hasMany ? allClearPairs.filter(isRare).map(keyOf) : []);
	/** For a difference that is at the same place in all recordings, so a rare call is no coincidence. */
	const isCertainAtPlace = (tree: CausalTree, node: number): boolean =>
		isCertain(tree, node) || rareKeys.has(keyOf(pairOf(tree, node)));
	const countDifferences = graph.countDifferences();
	const possibleKeys = new Set(countDifferences.map(keyOf));
	const isPossible = (tree: CausalTree, node: number): boolean =>
		isCertain(tree, node) || possibleKeys.has(keyOf(pairOf(tree, node)));
	const confirm = (difference: PlacedDifference): PlacedDifference | undefined => {
		const isRepeated = seen.get(difference.signature) === b.length && !noise.has(difference);
		if (difference.loop === LoopKind.None) {
			return isRepeated || siteCounts.differ(difference) ? difference : undefined;
		}
		const hasCounts = difference.operation !== 'order' && difference.operation !== 'await';
		if (!hasCounts) return isRepeated ? difference : undefined;
		const checks = { isCertain: isRepeated ? isCertainAtPlace : isCertain, isPossible };
		const certain = withCertainSides(difference, treeA, treeB, checks);
		if (!isRepeated || !noise.isEmpty) return certain;
		return certain ? difference : { ...difference, isUncounted: true };
	};

	const extraScripts = new ExtraScripts(catalog);
	/** Whether one of the sides only differs because of a script that the other mode doesn't load. */
	const isExplained = (tree: CausalTree, parent: number, node: number): boolean =>
		node !== -1 && extraScripts.explain(enclosingLabel(tree, parent), calleeOf(tree, node));
	const isExtraCall = ({ operation, a: nodeA, b: nodeB, parentA, parentB }: PlacedDifference): boolean =>
		(operation === 'missing' && isExplained(treeA, parentA, nodeA)) ||
		(operation === 'extra' && isExplained(treeB, parentB, nodeB));
	/** What an additional script does is no alternative to what the code itself does, so that's two differences. */
	const separate = (difference: PlacedDifference): PlacedDifference[] => {
		const sides = [
			{ ...difference, operation: 'missing', b: -1, signature: `${difference.signature}:a` } as const,
			{ ...difference, operation: 'extra', a: -1, signature: `${difference.signature}:b` } as const,
		];
		return difference.operation === 'replaced' && sides.some(isExtraCall) ? sides : [difference];
	};

	const real: PlacedDifference[] = [];
	const moved: PlacedDifference[] = [];
	for (const difference of differences) {
		if (difference.operation === 'moved') {
			if (seen.get(difference.signature) === b.length && !noise.has(difference)) moved.push(difference);
			continue;
		}
		const confirmed = confirm(difference);
		if (confirmed) real.push(...separate(withThrower(confirmed, treeA, treeB, isLibraryLabel)));
		else places.add(modeA, difference.parentA);
	}

	const rank = (difference: PlacedDifference): number =>
		isExtraCall(difference) ? CodeRank.Script : rankByCode(difference, treeA, treeB, isLibraryLabel);
	const placed = [...real, ...differences.filter(({ operation }) => operation === 'moved')];
	const covered = new Set(placed.flatMap((difference) => pairsOf(difference, treeA, treeB).map(keyOf)));
	const others = certainPairs
		.filter((pair) => !covered.has(keyOf(pair)))
		.flatMap((pair) => differenceForPair(pair, graph.countsOf(pair), treeA, treeB) ?? [])
		.map((difference) => withThrower(difference, treeA, treeB, isLibraryLabel));
	const ofLibraries = others.filter((difference) => rank(difference) === CodeRank.Library);
	real.push(...others.filter((difference) => rank(difference) < CodeRank.Library));
	const hasOwn = !isThorough && real.some((difference) => rank(difference) < CodeRank.Script);
	if (!hasOwn) real.push(...ofLibraries);
	const left = real.filter(
		(difference) => !hasOwn || difference.loop === LoopKind.None || rank(difference) < CodeRank.Library,
	);

	const reported = new Set(left.flatMap((difference) => pairsOf(difference, treeA, treeB).map(keyOf)));
	const repeats = countDifferences.filter(
		(pair) => !reported.has(keyOf(pair)) && !(hasOwn && certainKeys.has(keyOf(pair))) && !isInLibrary(pair),
	);
	return {
		typical: { a: modeA, b: modeB },
		real: rankDifferences(joinNestedListeners(left, treeA, treeB), rank),
		isExtraCall,
		moved,
		noise: places.list(),
		uncertain: hasMany ? 0 : smallPairs.length,
		repeats,
		trees: { typical: { a: treeA, b: treeB }, all: { a: treesA, b: treesB }, countsOf: (pair) => graph.countsOf(pair) },
		inLibraries: real.length - left.length + (hasOwn ? ofLibraries.length : 0),
		modes: { a: statisticsA, b: statisticsB },
		calls: countCalls(treeA),
	};
}

/**
 * Trees with this many nodes together are kept in memory. A node takes about 80 bytes. The trees of longer recordings
 * are created again when they are needed.
 */
const MAX_KEPT_NODES = 5_000_000;

/** The trees of one mode. */
class TreeStore {
	readonly size: number;
	#recordings: Recording[];
	#catalog: FunctionCatalog;
	#offset: number;
	#kept: Map<number, CausalTree> = new Map();
	#keptNodes: number = 0;

	/** `offset` is the position of the first recording in the catalog. */
	constructor(recordings: Recording[], catalog: FunctionCatalog, offset: number) {
		this.size = recordings.length;
		this.#recordings = recordings;
		this.#catalog = catalog;
		this.#offset = offset;
	}

	get(index: number): CausalTree {
		const kept = this.#kept.get(index);
		if (kept) return kept;
		const functions: FunctionIndex = this.#catalog.indexes[this.#offset + index]!;
		const tree = buildCausalTree(this.#recordings[index]!, { labels: this.#catalog.labels, functions });
		if (this.#keptNodes + tree.size <= MAX_KEPT_NODES) {
			this.#kept.set(index, tree);
			this.#keptNodes += tree.size;
		}
		return tree;
	}

	*[Symbol.iterator](): Generator<CausalTree> {
		for (let index = 0; index < this.size; index++) yield this.get(index);
	}

	/** Keeps a tree in any case. */
	keep(index: number): CausalTree {
		const tree = this.get(index);
		this.#kept.set(index, tree);
		return tree;
	}
}

/** Where the code of a difference is from. */
const CodeRank = {
	/** In a function of the application. */
	Application: 0,
	/** A library calls the application. */
	Callback: 1,
	/**
	 * A script that only one mode loads, or what it does in code that both modes have. It can belong to the framework, or
	 * it's the result of another difference.
	 */
	Script: 2,
	Library: 3,
} as const;

/**
 * Libraries are the same in both modes, so they only do something else because the application does. That's why the
 * application's own code comes first, even if the library's code ran earlier.
 */
function rankByCode(
	difference: PlacedDifference,
	treeA: CausalTree,
	treeB: CausalTree,
	isLibrary: (label: number) => boolean,
): number {
	const { operation, a, b, parentA, parentB } = difference;
	const isWholeScript = operation === 'missing' || operation === 'extra';
	if (isWholeScript && (a === -1 ? treeB.type[b] : treeA.type[a]) === NodeType.Script) return CodeRank.Script;
	const isOutside = isLibrary(a === -1 ? enclosingLabel(treeB, parentB) : enclosingLabel(treeA, parentA));
	if (!isOutside) return CodeRank.Application;
	const calls = [a === -1 ? undefined : calleeOf(treeA, a), b === -1 ? undefined : calleeOf(treeB, b)];
	if (!calls.some((label) => label && !isLibrary(label))) return CodeRank.Library;
	// The library only catches an error of the application.
	return operation === 'exception' ? CodeRank.Application : CodeRank.Callback;
}

/**
 * Sorts differences by the time at which the executions diverged, the earliest first. A difference is early only if it
 * is early in both recordings. Otherwise something unrelated that happened to run earlier in one of them would win.
 *
 * Code that a timer repeats comes after everything else, because its first run says little about when it changed.
 */
export function rankDifferences(
	differences: PlacedDifference[],
	rankByCode: (difference: PlacedDifference) => number = () => 0,
): PlacedDifference[] {
	const rankA = new Map<PlacedDifference, number>();
	const rankB = new Map<PlacedDifference, number>();
	differences.toSorted((x, y) => x.positionA - y.positionA).forEach((difference, rank) => rankA.set(difference, rank));
	differences.toSorted((x, y) => x.positionB - y.positionB).forEach((difference, rank) => rankB.set(difference, rank));
	const rank = (difference: PlacedDifference): number => Math.max(rankA.get(difference)!, rankB.get(difference)!);
	const isTimed = ({ loop }: PlacedDifference): number => Number(loop === LoopKind.Timer);
	return differences.toSorted(
		(x, y) =>
			rankByCode(x) - rankByCode(y) ||
			isTimed(x) - isTimed(y) ||
			rank(x) - rank(y) ||
			x.positionA - y.positionA ||
			(x.signature < y.signature ? -1 : 1),
	);
}

function keyOf({ caller, called }: CallPair): string {
	return `${caller} ${called}`;
}

/** The calls that a difference is about, as far as they can be counted. */
function pairsOf(difference: PlacedDifference, treeA: CausalTree, treeB: CausalTree): CallPair[] {
	const { operation, a, b, caught } = difference;
	if (operation === 'order' || operation === 'await' || operation === 'value') return [];
	if (caught !== undefined) {
		const [tree, other] = a === -1 ? [treeB, treeA] : [treeA, treeB];
		const skipped = difference.skipped === undefined ? [] : [pairOf(other, difference.skipped)];
		return [pairOf(tree, caught), ...skipped];
	}
	return [...(a === -1 ? [] : pairsOfNode(treeA, a)), ...(b === -1 ? [] : pairsOfNode(treeB, b))];
}

/**
 * When a library catches an error, the recordings don't say where it came from. The last function of the application that
 * the library called is the best guess, because the error must have left it if the library's own code works.
 */
function withThrower(
	difference: PlacedDifference,
	treeA: CausalTree,
	treeB: CausalTree,
	isLibrary: (label: number) => boolean,
): PlacedDifference {
	const { a, b, caught } = difference;
	if (caught === undefined) return difference;
	const [tree, left] = a === -1 ? [treeB, b] : [treeA, a];
	const isKnown = left !== tree.parent[caught];
	if (isKnown || !isLibrary(enclosingLabel(tree, left))) return difference;
	for (let call = childBefore(tree, caught); call !== -1; call = lastChildOf(tree, call)) {
		if (tree.type[call] !== NodeType.Call) break;
		if (!isLibrary(tree.label[call]!)) return { ...difference, ...(a === -1 ? { b: call } : { a: call }) };
	}
	return difference;
}

function isWaiting(tree: CausalTree, node: number): boolean {
	return tree.type[node] === NodeType.Registration && tree.callback[node] === 0;
}

interface PairChecks {
	/** The number of calls proves that the modes differ. */
	isCertain: (tree: CausalTree, node: number) => boolean;
	/** The number of calls is always different, but only a bit. */
	isPossible: (tree: CausalTree, node: number) => boolean;
}

/** Leaves out the side of a difference that is a coincidence. Returns `undefined` if none of them is certain. */
function withCertainSides(
	difference: PlacedDifference,
	treeA: CausalTree,
	treeB: CausalTree,
	{ isCertain, isPossible }: PairChecks,
): PlacedDifference | undefined {
	const { operation, a, b, caught } = difference;
	if (caught !== undefined) return isCertain(a === -1 ? treeB : treeA, caught) ? difference : undefined;
	const isCertainA = a !== -1 && !isWaiting(treeA, a) && isCertain(treeA, a);
	const isCertainB = b !== -1 && !isWaiting(treeB, b) && isCertain(treeB, b);
	if (!isCertainA && !isCertainB) return undefined;
	if (operation === 'not-fired') return difference;
	if (operation === 'replaced' && isPossible(treeA, a) && isPossible(treeB, b)) return difference;
	const counted = { ...difference, isCounted: true };
	return isCertainA ? { ...counted, operation: 'missing', b: -1 } : { ...counted, operation: 'extra', a: -1 };
}

/**
 * Finds a place in the trees for a difference that is only known from the number of calls. `total` is their number with
 * all iterations of loops around an `await`, which `pair` counts as one.
 */
function differenceForPair(
	pair: PairDifference,
	total: PairDifference['counts'],
	treeA: CausalTree,
	treeB: CausalTree,
): PlacedDifference | undefined {
	const { a: rangeA, b: rangeB } = pair.counts;
	const isMoreInA = rangeA[0] > rangeB[1];
	const hasMoreCalls = isMoreInA ? total.a[0] > total.b[1] : total.b[0] > total.a[1];
	const [tree, other, limit] = isMoreInA ? [treeA, treeB, rangeB[1]] : [treeB, treeA, rangeA[1]];
	// The first call that the other mode doesn't have.
	const node = findCall(tree, pair, limit);
	if (node === -1) return undefined;
	const parent = tree.parent[node]!;
	const after = childBefore(tree, node);
	const otherParent = findRun(other, tree, parent);
	const otherAfter = after === -1 ? -1 : findChild(other, otherParent, labelKey(tree, after));
	const { isCanceled } = parseCalledKey(pair.called);
	const position = isCanceled ? tree.lastEvent[node]! : tree.firstEvent[node]!;
	// If the other mode never gets to this place, there's probably an earlier reason for that. So it comes last there.
	const isSamePlace = other.path[otherParent] === tree.path[parent];
	const otherPosition = isSamePlace
		? otherAfter === -1
			? other.firstEvent[otherParent]!
			: endOf(other, otherAfter)
		: other.lastEvent[0]! + position;
	const loop = loopAround(tree, node);
	const signature = `pair:${siteOfNode(tree, parent, node)}`;
	const [parentA, parentB] = isMoreInA ? [parent, otherParent] : [otherParent, parent];
	const missingAwait = hasMoreCalls ? undefined : findMissingAwait(treeA, treeB, parentA, parentB, tree.label[node]!);
	if (missingAwait) return { ...missingAwait, isCounted: true, sites: [], signature };
	const [afterA, afterB] = isMoreInA ? [after, otherAfter] : [otherAfter, after];
	const [positionA, positionB] = isMoreInA ? [position, otherPosition] : [otherPosition, position];
	const isCaught = tree.type[node] === NodeType.Caught;
	const shown = isCaught ? parent : node;
	return {
		operation: isCaught ? 'exception' : isCanceled ? 'canceled' : isMoreInA ? 'missing' : 'extra',
		a: isMoreInA ? shown : -1,
		b: isMoreInA ? -1 : shown,
		...(isCaught && { caught: node }),
		parentA,
		parentB,
		afterA,
		afterB,
		positionA,
		positionB,
		loop,
		isCounted: true,
		sites: [],
		signature,
	};
}

/**
 * The iterations of a loop count as one if the function waits between them. So if it doesn't wait anymore, it seems to
 * make more calls than before, although their number is the same.
 */
function findMissingAwait(
	treeA: CausalTree,
	treeB: CausalTree,
	parentA: number,
	parentB: number,
	label: number,
): Difference | undefined {
	const a = findRepeatedCalls(treeA, parentA, label);
	const b = findRepeatedCalls(treeB, parentB, label);
	if (!a || !b || a.waits === b.waits) return undefined;
	return {
		operation: 'await',
		a: a.next,
		b: b.next,
		parentA,
		parentB,
		afterA: a.first,
		afterB: b.first,
		positionA: endOf(treeA, a.first),
		positionB: endOf(treeB, b.first),
		loop: outermost(loopAround(treeA, a.next), loopAround(treeB, b.next)),
		waitsIn: a.waits ? 'a' : 'b',
	};
}

/**
 * Finds out whether a function waits before it calls another one again, or makes all these calls in one stretch. Returns
 * `undefined` if it's neither of them.
 */
function findRepeatedCalls(
	tree: CausalTree,
	parent: number,
	label: number,
): { first: number; next: number; waits: boolean } | undefined {
	const children = childrenOf(tree, parent);
	const calls = children.filter((child) => tree.type[child] === NodeType.Call && tree.label[child] === label);
	const [first, second] = calls;
	if (first === undefined) return undefined;
	const folded = calls.find((call) => isFolded(tree, call));
	if (folded !== undefined) return { first, next: folded, waits: true };
	const next = tree.repeat[first]! > 1 ? first : second;
	const between = children.slice(children.indexOf(first) + 1, children.indexOf(calls.at(-1)!) + 1);
	if (next === undefined || between.some((child) => tree.isAfterAwait[child] === 1)) return undefined;
	return { first, next, waits: false };
}

/** Finds a run of the same function as `node`, at the same place if there is one. */
function findRun(tree: CausalTree, other: CausalTree, node: number): number {
	let first = 0;
	for (let candidate = 0; candidate < tree.size; candidate++) {
		if (tree.type[candidate] !== other.type[node] || tree.label[candidate] !== other.label[node]) continue;
		if (tree.path[candidate] === other.path[node]) return candidate;
		if (first === 0) first = candidate;
	}
	return first;
}

function findChild(tree: CausalTree, parent: number, key: number): number {
	let child = tree.firstChild[parent]!;
	while (child !== -1 && labelKey(tree, child) !== key) child = tree.nextSibling[child]!;
	return child;
}

/** Counts the calls, and those in callbacks and loops that ran several times. Calls that are folded into one count once. */
function countCalls(tree: CausalTree): TreeComparison['calls'] {
	const isRepeated = new Uint8Array(tree.size);
	const calls = { all: 0, repeated: 0 };
	for (let node = 1; node < tree.size; node++) {
		const isLoop = isFolded(tree, node) || tree.iterations[node]! > 1;
		isRepeated[node] = isLoop ? 1 : isRepeated[tree.parent[node]!]!;
		if (tree.type[node] !== NodeType.Call) continue;
		calls.all++;
		calls.repeated += isRepeated[node]!;
	}
	return calls;
}

function loopAround(tree: CausalTree, node: number): LoopKind {
	let loop: LoopKind = LoopKind.None;
	for (let current = node; current > 0; current = tree.parent[current]!) {
		const parent = tree.parent[current]!;
		const isFiring = tree.type[current] === NodeType.Firing;
		if (isFiring ? tree.iterations[parent]! === 1 : !isFolded(tree, current)) continue;
		const kind = isFiring ? callbackLoop(tree, parent) : LoopKind.Await;
		if (kind > loop) loop = kind;
	}
	return loop;
}

/**
 * How often calls happen at the places of some differences, in every recording.
 *
 * When the application does the same thing several times, such as loading three widgets, a comparison can pair a widget
 * with another one, and then the only widget that fails looks like noise. So if the number of calls at a place is the
 * same in all recordings of a mode, and another one in all recordings of the other mode, the difference is real.
 */
class SiteCounts {
	/** The number of calls in each recording, by the place. */
	readonly #counts: Map<number, { a: number[]; b: number[] }>;

	constructor(differences: PlacedDifference[]) {
		const counted = differences.filter(
			({ operation, loop }) => loop === LoopKind.None && operation !== 'moved' && operation !== 'value',
		);
		this.#counts = new Map(counted.flatMap(({ sites }) => sites.map((site) => [site, { a: [], b: [] }])));
	}

	/** Adds a recording. */
	add(mode: 'a' | 'b', tree: CausalTree): void {
		if (this.#counts.size === 0) return;
		for (const count of this.#counts.values()) count[mode].push(0);
		for (let node = 1; node < tree.size; node++) {
			if (isWaiting(tree, node)) continue;
			const count = this.#counts.get(siteOfNode(tree, tree.parent[node]!, node));
			if (count) count[mode][count[mode].length - 1]! += timesOf(tree, node);
		}
	}

	/** Whether each mode always has the same number of calls, and the modes have different numbers. */
	differ({ sites }: PlacedDifference): boolean {
		return sites.some((site) => {
			const { a = [], b = [] } = this.#counts.get(site) ?? {};
			const [first] = a;
			const [second] = b;
			return first !== second && a.every((count) => count === first) && b.every((count) => count === second);
		});
	}
}

/** How many calls a node stands for, together with the nodes around it. */
function timesOf(tree: CausalTree, node: number): number {
	let times = 1;
	for (let current = node; current > 0; current = tree.parent[current]!) times *= tree.repeat[current]!;
	return times;
}

/** Counts the differences between recordings of the same mode by the place where they are. */
class NoisePlaces {
	#maxPlaces: number;
	#places: Map<number, { mode: ComparedMode; node: number; count: number }> = new Map();

	constructor(maxPlaces: number) {
		this.#maxPlaces = maxPlaces;
	}

	add(mode: ComparedMode, node: number): void {
		// The same place has the same hash in all trees.
		const key = mode.tree.path[node]!;
		const place = this.#places.get(key);
		if (place) place.count++;
		else this.#places.set(key, { mode, node, count: 1 });
	}

	list(): DiffReport['noise'] {
		return [...this.#places.values()]
			.sort((x, y) => y.count - x.count)
			.map(({ mode, node, count }, index) => ({
				// The rest isn't shown, only counted.
				path: index < this.#maxPlaces ? mode.describer.pathFrom(node) : [],
				count,
			}));
	}
}

class StatisticsCollector {
	#sources: Map<number, FunctionSource>;
	#calls: number[] = [];
	#functions: number[] = [];
	#unknownShares: number[] = [];
	#orders: ScriptOrder[] = [];

	/** `sources` has the scripts of this mode, because the same script can have another URL in the other mode. */
	constructor(sources: Map<number, FunctionSource>) {
		this.#sources = sources;
	}

	add(tree: CausalTree): void {
		const functions = new Set<number>();
		const order: ScriptOrder = new Map();
		for (let node = 1; node < tree.size; node++) {
			const type = tree.type[node];
			if (type !== NodeType.Call && type !== NodeType.Script) continue;
			const label = tree.label[node]!;
			functions.add(label);
			if (type !== NodeType.Script) continue;
			const source = this.#sources.get(label);
			const position = tree.firstEvent[node]!;
			if (source && position < (order.get(label)?.position ?? Infinity)) {
				order.set(label, { url: source.script.url, position });
			}
		}
		this.#calls.push(tree.calls);
		this.#functions.push(functions.size);
		this.#unknownShares.push(tree.turns === 0 ? 0 : tree.unknownTurns / tree.turns);
		this.#orders.push(order);
	}

	summarize(): ModeStatistics {
		return {
			calls: median(this.#calls),
			functions: median(this.#functions),
			unknownShare: median(this.#unknownShares),
			orders: this.#orders,
		};
	}
}

/** With an even count, the lower one of the two numbers in the middle, so that it's always one that was observed. */
function median(numbers: number[]): number {
	return numbers.toSorted((x, y) => x - y)[(numbers.length - 1) >> 1] ?? 0;
}

function memoize<Result>(compute: (label: number) => Result): (label: number) => Result {
	const results = new Map<number, Result>();
	return (label) => {
		let result = results.get(label);
		if (result === undefined) results.set(label, (result = compute(label)));
		return result;
	};
}
