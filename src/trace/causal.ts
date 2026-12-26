/**
 * The causal tree: what an application did, and why, without when.
 *
 * Every call is a child of its caller, and every callback a child of the call that asked for it, at the place where it
 * asked. So the tree doesn't depend on the network, on timers or on the order in which the browser ran things, and two
 * recordings of the same application have the same tree unless the application itself took another path.
 *
 * - Code after an `await` stays in its own function. The tree says between which calls the function waited, because it
 *   makes a difference whether a function waits for something or goes on.
 * - Script evaluations and events that nobody registered for are at the top, in no particular order.
 * - Transparent functions are replaced by their children.
 * - How often a loop ran is not part of the tree if it depends on time: repeated firings of the same callback, chains of
 *   callbacks that schedule themselves again, and loops around an `await`. A loop in one stretch of synchronous code is
 *   kept as it is, because it doesn't depend on time.
 * - Registrations whose callback didn't run are in the tree, but don't count when trees are compared. They never called
 *   anything, and whether a callback runs before the end of the recording is often a coincidence.
 */

import { finish, hashKey, joinSequences, LANE_1, LANE_2, mix, repeatElement } from './hashing.ts';
import { labelFunctions, LabelTable, type FunctionIndex } from './labels.ts';
import { buildRawTree, NodeType, RegistrationState, UNKNOWN_CAUSE, type RawTree } from './raw-tree.ts';
import type { Recording } from './types.ts';

export { NodeType, RegistrationState } from './raw-tree.ts';

/** Loops around an `await` are folded if an iteration has at most this many parts between awaits. */
const MAX_LOOP_PERIOD = 8;

/**
 * Columns of numbers, because a recording can have millions of nodes. Nodes are numbered in depth-first order, starting
 * with the root, which is node 0. So the descendants of a node are the nodes from `node + 1` up to `subtreeEnd[node]`.
 */
export interface CausalTree {
	labels: LabelTable;
	size: number;
	type: Uint8Array;
	/** For `Script` and `Call` the function, for `Event` and `Registration` the cause. */
	label: Int32Array;
	parent: Int32Array;
	/** -1 if there is none. */
	firstChild: Int32Array;
	nextSibling: Int32Array;
	/** The first node that isn't a descendant anymore. */
	subtreeEnd: Int32Array;
	/** How many times in a row the call happened. */
	repeat: Int32Array;
	/** How often this part of a loop ran, if that isn't compared. For a registration, how often its callback ran. */
	iterations: Int32Array;
	/** For `Event`, `Registration` and `Firing`: the label of the first function that the callback called, or 0. */
	callback: Int32Array;
	/** Hash of the value that the call returned, or 0. */
	value: Int32Array;
	/** A `RegistrationState`. */
	state: Uint8Array;
	/** 1 for a listener that was added after its event had happened. */
	isLate: Uint8Array;
	/** For a listener that ran while the application was in another call, the label of its cause, or 0. */
	nestedCause: Int32Array;
	/** 1 for nodes that count when trees are compared, and 0 for registrations whose callback called nothing. */
	isCompared: Uint8Array;
	/** Positions in the order in which things were observed. The last event of a registration is when it was canceled. */
	firstEvent: Int32Array;
	lastEvent: Int32Array;
	/**
	 * 1 if the function around this node came back from an `await` between the previous call in it and this one. Loops
	 * around an `await` have it from their first iteration.
	 */
	isAfterAwait: Uint8Array;
	/** 1 for a call that left the stack to wait for something, such as an async function at its first `await`. */
	hasWaited: Uint8Array;
	/** The hash of everything in the subtree except values, in two halves. */
	structure1: Int32Array;
	structure2: Int32Array;
	/** The same with values. It's only 32 bits, because it's only compared for nodes at the same place. */
	content: Int32Array;
	/** Hash of the labels on the way from the root to this node. */
	path: Int32Array;
	/**
	 * The node with which this node runs in one synchronous stretch: a firing, a script, or the async function after
	 * whose `await` it runs. The order of nodes with different units isn't guaranteed.
	 */
	unit: Int32Array;
	/** Number of calls, without those of transparent functions. */
	calls: number;
	turns: number;
	/** Turns without a known cause. Many of them mean that callbacks are missing at the places where they belong. */
	unknownTurns: number;
}

export interface CausalTreeOptions {
	/** Share the labels between trees that you want to compare. */
	labels?: LabelTable;
	/** The labels of the recording's functions. By default, every function gets its own label. */
	functions?: FunctionIndex;
}

export function buildCausalTree(recording: Recording, options: CausalTreeOptions = {}): CausalTree {
	const labels = options.labels ?? new LabelTable();
	const functions = options.functions ?? labelFunctions(recording.scripts, labels);
	const raw = buildRawTree(recording.agents, labels, functions);
	const callback = findCallbacks(raw);
	mergeExternalEvents(raw, callback, labels.text(UNKNOWN_CAUSE));
	settleHiddenRegistrations(raw, callback, labels);
	liftChains(raw, callback);
	const hashes = hashSubtrees(raw);
	return numberNodes(raw, callback, hashes, labels);
}

/** The nodes that have a compared call below them have a callback: the label of the first one. */
function findCallbacks(raw: RawTree): Int32Array {
	const callback = new Int32Array(raw.size);
	// Backwards, so that children come before their parents, and the first child wins.
	for (let node = raw.size - 1; node > 0; node--) {
		const type = raw.type[node]!;
		if (type === NodeType.Call || type === NodeType.Script) callback[node] = raw.label[node]!;
		const isOwnCode = type === NodeType.Call || type === NodeType.Hidden || type === NodeType.Firing;
		if (isOwnCode && callback[node] !== 0) callback[raw.parent[node]!] = callback[node]!;
	}
	return callback;
}

/** Collects the firings of the same external cause and the same callback under one node. */
function mergeExternalEvents(raw: RawTree, callback: Int32Array, unknownCause: number): void {
	const events = new Map<number, number>();
	let previous = -1;
	for (let node = raw.firstChild[0]!; node !== -1; node = raw.nextSibling[node]!) {
		if (raw.type[node] === NodeType.Event && raw.label[node] === unknownCause) {
			// Without a cause, calls are the same as the calls of a transparent function without a cause.
			raw.type[node] = NodeType.Hidden;
			for (let firing = raw.firstChild[node]!; firing !== -1; firing = raw.nextSibling[firing]!) {
				raw.type[firing] = NodeType.Hidden;
			}
		} else if (raw.type[node] === NodeType.Event) {
			const key = pairKey(raw.label[node]!, callback[node]!);
			const event = events.get(key);
			if (event !== undefined) {
				moveChildren(raw, node, event);
				raw.nextSibling[previous] = raw.nextSibling[node]!;
				continue;
			}
			events.set(key, node);
		}
		previous = node;
	}
	raw.lastChild[0] = previous;
}

/**
 * Finds out what the registrations of transparent functions are for the application.
 *
 * A transparent function that adds the same listener for the same event to several targets does it on behalf of one
 * `addEventListener()` call of the application. Web Fragments does this to redirect events. Usually only one of the
 * targets gets the event, so nobody knows which listener the others had.
 */
function settleHiddenRegistrations(raw: RawTree, callback: Int32Array, labels: LabelTable): void {
	/** For each transparent function, the outermost one that led to it. */
	const outermost = new Int32Array(raw.size);
	const groups = new Map<number, number[]>();
	for (let node = 1; node < raw.size; node++) {
		const parent = raw.parent[node]!;
		if (raw.type[node] === NodeType.Hidden) outermost[node] = outermost[parent] || node;
		if (raw.type[node] !== NodeType.Registration || outermost[parent] === 0) continue;
		const cause = labels.labels[raw.label[node]!]!;
		const isListener = cause.type === 'text' && cause.text.startsWith('on:');
		const key = isListener ? pairKey(outermost[parent]!, raw.label[node]!) : -node;
		const group = groups.get(key);
		if (group) group.push(node);
		else groups.set(key, [node]);
	}
	for (const group of groups.values()) {
		for (const { called, registrations } of groupByCallback(group, callback)) {
			const [first, ...others] = registrations as [number, ...number[]];
			const states = registrations.map((registration) => raw.state[registration]!);
			raw.state[first] = joinStates(states, called !== 0);
			callback[first] = called;
			for (const other of others) {
				moveChildren(raw, other, first);
				raw.lastEvent[first] = Math.max(raw.lastEvent[first]!, raw.lastEvent[other]!);
				// Without firings, this one is left out.
				raw.state[other] = RegistrationState.None;
			}
		}
	}
}

/** Puts registrations together that have the same callback. If nobody knows it, it can be any of the others. */
function groupByCallback(nodes: number[], callback: Int32Array): { called: number; registrations: number[] }[] {
	const groups: { called: number; registrations: number[] }[] = [];
	for (const node of nodes) {
		const called = callback[node]!;
		const group = groups.find((other) => other.called === called || other.called === 0 || called === 0);
		if (group) {
			group.called ||= called;
			group.registrations.push(node);
		} else {
			groups.push({ called, registrations: [node] });
		}
	}
	return groups;
}

/** What became of several listeners that stand for one. It's only removed if it's removed from all targets. */
function joinStates(states: number[], hasCalled: boolean): number {
	const { None, Pending, Cancelled, Fired, Stopped } = RegistrationState;
	const has = (state: number): boolean => states.includes(state);
	const isCanceled = (has(Cancelled) || has(Stopped)) && !has(Pending) && !has(Fired);
	if (hasCalled) return isCanceled ? Stopped : Fired;
	// They ran without calling the application, so they are the framework's own business.
	if (!has(Pending) && !has(Cancelled)) return None;
	return isCanceled ? Cancelled : Pending;
}

function pairKey(first: number, second: number): number {
	return first * 0x4000000 + second;
}

/** Appends the children of a node to those of another one, which has a lower number. */
function moveChildren(raw: RawTree, from: number, to: number): void {
	const first = raw.firstChild[from]!;
	if (first === -1) return;
	for (let child = first; child !== -1; child = raw.nextSibling[child]!) raw.parent[child] = to;
	const last = raw.lastChild[to]!;
	if (last === -1) raw.firstChild[to] = first;
	else raw.nextSibling[last] = first;
	raw.lastChild[to] = raw.lastChild[from]!;
	raw.firstChild[from] = -1;
	raw.lastChild[from] = -1;
}

/**
 * Turns chains into loops. A callback that schedules itself again, for example to poll or to animate, would otherwise
 * be nested as deep as it ran often. Its firings are moved to the first registration of the chain.
 */
function liftChains(raw: RawTree, callback: Int32Array): void {
	/** The registrations above the current node, by cause and callback. */
	const open = new Map<number, number>();
	/** The path from the root to the current node, and for each of its nodes the child to visit next. */
	const path = [0];
	const nextChild = [raw.firstChild[0]!];
	while (path.length > 0) {
		const node = path.at(-1)!;
		const child = nextChild.at(-1)!;
		if (child === -1) {
			path.pop();
			nextChild.pop();
			if (raw.type[node] === NodeType.Registration) open.delete(pairKey(raw.label[node]!, callback[node]!));
			// Read the parent's next child only now, because firings may have been added to it.
			if (path.length > 0) nextChild[path.length - 1] = raw.nextSibling[node]!;
			continue;
		}
		if (raw.type[child] === NodeType.Registration && callback[child] !== 0) {
			const key = pairKey(raw.label[child]!, callback[child]!);
			const start = open.get(key);
			if (start !== undefined) {
				moveChildren(raw, child, start);
				nextChild[path.length - 1] = raw.nextSibling[child]!;
				continue;
			}
			open.set(key, child);
		}
		path.push(child);
		nextChild.push(raw.firstChild[child]!);
	}
}

interface Hashes {
	structure1: Int32Array;
	structure2: Int32Array;
	content: Int32Array;
	isCompared: Uint8Array;
	iterations: Int32Array;
	/** How a node runs relative to its parent. */
	timing: Uint8Array;
	isAfterAwait: Uint8Array;
}

const Timing = {
	/** In the same stretch as the start of the parent. */
	Synchronous: 0,
	/** After an `await` of the parent. */
	AfterAwait: 1,
	/** After an `await` of a transparent function that was between the node and its parent. */
	AfterHiddenAwait: 2,
} as const;

/** A sequence of siblings and its hash. */
interface Sequence {
	first: number;
	last: number;
	/** Number of compared nodes, with repeats. */
	length: number;
	structure1: number;
	structure2: number;
	content: number;
	/** How many iterations of a loop it stands for. */
	iterations: number;
}

/**
 * Computes the hashes from the leaves to the root. On the way it replaces transparent functions by their children, and
 * drops repeated iterations, by linking the remaining nodes to each other. The tree stays in `raw`.
 */
function hashSubtrees(raw: RawTree): Hashes {
	const hashes: Hashes = {
		structure1: new Int32Array(raw.size),
		structure2: new Int32Array(raw.size),
		content: new Int32Array(raw.size),
		isCompared: new Uint8Array(raw.size),
		iterations: new Int32Array(raw.size).fill(1),
		timing: new Uint8Array(raw.size),
		isAfterAwait: new Uint8Array(raw.size),
	};
	/** For hidden nodes, the number of compared nodes that replace them. */
	const lengths = new Int32Array(raw.size);

	for (let node = raw.size - 1; node >= 0; node--) {
		const type = raw.type[node]!;
		if (type === NodeType.Registration || type === NodeType.Event) {
			hashFirings(raw, hashes, node);
			continue;
		}
		const children =
			raw.resumptions[node] === 0
				? joinChildren(raw, hashes, lengths, raw.firstChild[node]!)
				: joinSegments(raw, hashes, lengths, node);
		if (type === NodeType.Root) removeNotCompared(raw, hashes, children);
		raw.firstChild[node] = children.first;
		raw.lastChild[node] = children.last;
		if (type === NodeType.Hidden) {
			lengths[node] = children.length;
			hashes.structure1[node] = children.structure1;
			hashes.structure2[node] = children.structure2;
			hashes.content[node] = children.content;
			continue;
		}
		if (type === NodeType.Root) sumChildren(raw, hashes, children);
		const kind = kindOf(raw, node);
		const structure1 = mix(mix(kind, children.structure1, LANE_1), children.length, LANE_1);
		const structure2 = mix(mix(kind, children.structure2, LANE_2), children.length, LANE_2);
		hashes.structure1[node] = finish(structure1);
		hashes.structure2[node] = finish(structure2);
		hashes.content[node] = finish(mix(mix(structure1, raw.value[node]!, LANE_1), children.content, LANE_1));
		hashes.isCompared[node] = type === NodeType.Firing && children.length === 0 ? 0 : 1;
	}
	return hashes;
}

/**
 * The type and the label of a node in one number. `mix()` can't join them, because both are small: a script and a call
 * with other labels would get the same hash.
 */
function kindOf({ type, label }: Pick<RawTree, 'type' | 'label'>, node: number): number {
	return label[node]! * 8 + type[node]!;
}

/**
 * Removes registrations whose callback called nothing from the top of the tree. The application's own ones are always in
 * a call or a script, so these are from transparent code that nobody called. What such code does isn't part of the tree.
 */
function removeNotCompared(raw: RawTree, hashes: Hashes, children: Sequence): void {
	let previous = -1;
	for (let child = children.first; child !== -1; child = raw.nextSibling[child]!) {
		if (hashes.isCompared[child] === 0) continue;
		if (previous === -1) children.first = child;
		else raw.nextSibling[previous] = child;
		previous = child;
	}
	if (previous === -1) children.first = -1;
	else raw.nextSibling[previous] = -1;
	children.last = previous;
}

/** The nodes at the top have no order, so their hashes are added up. */
function sumChildren(raw: RawTree, hashes: Hashes, children: Sequence): void {
	children.structure1 = 0;
	children.structure2 = 0;
	children.content = 0;
	for (let child = children.first; child !== -1; child = raw.nextSibling[child]!) {
		if (hashes.isCompared[child] === 0) continue;
		const repeat = raw.repeat[child]!;
		children.structure1 = (children.structure1 + Math.imul(hashes.structure1[child]!, repeat)) | 0;
		children.structure2 = (children.structure2 + Math.imul(hashes.structure2[child]!, repeat)) | 0;
		children.content = (children.content + Math.imul(hashes.content[child]!, repeat)) | 0;
	}
}

/** What an async function did between two awaits. */
interface Segment extends Sequence {
	/** Not set after an `await` in a transparent function, because the application didn't write it. */
	isAfterAwait: boolean;
}

/** Stands for an `await` in the hash of a function. */
const AWAIT_HASH = 0x3c6ef372;

function emptySequence(): Sequence {
	return { first: -1, last: -1, length: 0, structure1: 0, structure2: 0, content: 0, iterations: 1 };
}

/** Joins the siblings from `first` up to `end`, and replaces the hidden ones by their children. */
function joinChildren(raw: RawTree, hashes: Hashes, lengths: Int32Array, first: number, end: number = -1): Sequence {
	const result = emptySequence();
	let next = -1;
	for (let node = first; node !== end; node = next) {
		next = raw.nextSibling[node]!;
		if (raw.type[node] === NodeType.Hidden) {
			if (raw.firstChild[node] === -1) continue;
			append(raw, result, {
				first: raw.firstChild[node]!,
				last: raw.lastChild[node]!,
				length: lengths[node]!,
				structure1: hashes.structure1[node]!,
				structure2: hashes.structure2[node]!,
				content: hashes.content[node]!,
				iterations: 1,
			});
			continue;
		}
		const isCompared = hashes.isCompared[node] === 1;
		// These are kept, so that a report can say that the callback didn't run, or that it was canceled.
		if (!isCompared && !isWaiting(raw, node) && raw.state[node] !== RegistrationState.Stopped) continue;
		const repeat = raw.repeat[node]!;
		append(raw, result, {
			first: node,
			last: node,
			length: isCompared ? repeat : 0,
			structure1: isCompared ? repeatElement(hashes.structure1[node]!, repeat, LANE_1) : 0,
			structure2: isCompared ? repeatElement(hashes.structure2[node]!, repeat, LANE_2) : 0,
			content: isCompared ? repeatElement(hashes.content[node]!, repeat, LANE_1) : 0,
			iterations: 1,
		});
	}
	return result;
}

function isWaiting(raw: RawTree, node: number): boolean {
	const state = raw.state[node];
	return state === RegistrationState.Pending || state === RegistrationState.Cancelled;
}

function append(raw: RawTree, target: Sequence, added: Sequence): void {
	if (added.first === -1) return;
	if (target.last === -1) target.first = added.first;
	else raw.nextSibling[target.last] = added.first;
	raw.nextSibling[added.last] = -1;
	target.last = added.last;
	if (added.length === 0) return;
	target.structure1 = joinSequences(target.structure1, added.structure1, added.length, LANE_1);
	target.structure2 = joinSequences(target.structure2, added.structure2, added.length, LANE_2);
	target.content = joinSequences(target.content, added.content, added.length, LANE_1);
	target.length += added.length;
}

/** Joins the children of an async function that was suspended, and folds the loops around its awaits. */
function joinSegments(raw: RawTree, hashes: Hashes, lengths: Int32Array, node: number): Sequence {
	const timing = raw.type[node] === NodeType.Hidden ? Timing.AfterHiddenAwait : Timing.AfterAwait;
	const segments: Segment[] = [];
	for (let start = raw.firstChild[node]!; start !== -1;) {
		const number = raw.segment[start]!;
		let end = start;
		while (end !== -1 && raw.segment[end] === number) end = raw.nextSibling[end]!;
		const segment = joinChildren(raw, hashes, lengths, start, end);
		start = end;
		if (segment.first === -1) continue;
		if (number > 0) markTiming(raw, hashes.timing, segment.first, timing);
		if (segment.length === 0 && segments.length > 0) {
			// It only has registrations that wait. They aren't compared, so they must not interrupt a loop.
			append(raw, segments.at(-1)!, segment);
			continue;
		}
		segments.push({ ...segment, isAfterAwait: number > 0 && timing === Timing.AfterAwait });
		foldLastLoop(segments);
	}
	const result = emptySequence();
	for (const segment of segments) {
		// The `await` counts like a call between two others. This comes after the loops are folded, because the first
		// iteration of a loop often starts without an `await`, and all others after one.
		if (segment.isAfterAwait && segment.length > 0) {
			hashes.isAfterAwait[firstCompared(raw, hashes, segment)] = 1;
			result.structure1 = joinSequences(result.structure1, AWAIT_HASH, 1, LANE_1);
			result.structure2 = joinSequences(result.structure2, AWAIT_HASH, 1, LANE_2);
			result.content = joinSequences(result.content, AWAIT_HASH, 1, LANE_1);
			result.length++;
		}
		append(raw, result, segment);
		if (segment.iterations === 1) continue;
		for (let part = segment.first; part !== -1; part = raw.nextSibling[part]!) {
			hashes.iterations[part]! *= segment.iterations;
			if (part === segment.last) break;
		}
	}
	return result;
}

function firstCompared(raw: RawTree, hashes: Hashes, { first }: Sequence): number {
	let node = first;
	while (hashes.isCompared[node] === 0) node = raw.nextSibling[node]!;
	return node;
}

function markTiming(raw: RawTree, timing: Uint8Array, first: number, value: number): void {
	for (let node = first; node !== -1; node = raw.nextSibling[node]!) {
		if (timing[node] === Timing.Synchronous) timing[node] = value;
	}
}

/** If the last segments repeat the ones before them, removes them. */
function foldLastLoop(segments: Segment[]): void {
	for (let period = 1; period <= MAX_LOOP_PERIOD && period * 2 <= segments.length; period++) {
		const second = segments.length - period;
		let isRepeated = true;
		for (let index = 0; index < period && isRepeated; index++) {
			isRepeated = hasSameStructure(segments[second - period + index]!, segments[second + index]!);
		}
		if (!isRepeated) continue;
		for (let index = 0; index < period; index++) {
			segments[second - period + index]!.iterations += segments[second + index]!.iterations;
		}
		segments.length = second;
		return;
	}
}

function hasSameStructure(a: Sequence, b: Sequence): boolean {
	return a.structure1 === b.structure1 && a.structure2 === b.structure2 && a.length === b.length;
}

/** Keeps one firing of each shape. How often each of them ran, and in which order, isn't compared. */
function hashFirings(raw: RawTree, hashes: Hashes, node: number): void {
	const shapes = new Map<number, number>();
	let sum1 = 0;
	let sum2 = 0;
	let count = 0;
	let last = -1;
	let next = -1;
	for (let firing = raw.firstChild[node]!; firing !== -1; firing = next) {
		next = raw.nextSibling[firing]!;
		if (hashes.isCompared[firing] === 0) continue;
		count++;
		const key = hashKey(hashes.structure1[firing]!, hashes.structure2[firing]!);
		const sameShape = shapes.get(key);
		if (sameShape !== undefined) {
			hashes.iterations[sameShape]!++;
			continue;
		}
		shapes.set(key, firing);
		if (last === -1) raw.firstChild[node] = firing;
		else raw.nextSibling[last] = firing;
		raw.nextSibling[firing] = -1;
		last = firing;
		sum1 = (sum1 + hashes.structure1[firing]!) | 0;
		sum2 = (sum2 + hashes.structure2[firing]!) | 0;
	}
	raw.lastChild[node] = last;
	if (last === -1) {
		raw.firstChild[node] = -1;
		return;
	}
	const kind = kindOf(raw, node);
	hashes.structure1[node] = finish(mix(kind, sum1, LANE_1));
	hashes.structure2[node] = finish(mix(kind, sum2, LANE_2));
	const values = count === 1 ? hashes.content[last]! : 0;
	hashes.content[node] = finish(mix(hashes.structure1[node]!, values, LANE_1));
	hashes.isCompared[node] = 1;
	hashes.iterations[node] = count;
}

/** Copies the nodes that are left into a new tree, in depth-first order. */
function numberNodes(raw: RawTree, callback: Int32Array, hashes: Hashes, labels: LabelTable): CausalTree {
	const order = new Int32Array(raw.size);
	const parent = new Int32Array(raw.size);
	const subtreeEnd = new Int32Array(raw.size);
	let size = 0;

	// Walk down to first children, and up to the next sibling of an ancestor.
	let source = 0;
	let up = -1;
	while (source !== -1) {
		const node = size++;
		order[node] = source;
		parent[node] = up;
		const child = raw.firstChild[source]!;
		if (child !== -1) {
			up = node;
			source = child;
			continue;
		}
		subtreeEnd[node] = size;
		source = node === 0 ? -1 : raw.nextSibling[source]!;
		while (source === -1 && up !== -1) {
			subtreeEnd[up] = size;
			source = up === 0 ? -1 : raw.nextSibling[order[up]!]!;
			up = parent[up]!;
		}
	}

	const pick = (column: Int32Array): Int32Array => {
		const result = new Int32Array(size);
		for (let node = 0; node < size; node++) result[node] = column[order[node]!]!;
		return result;
	};
	const pickBytes = (column: Uint8Array): Uint8Array => {
		const result = new Uint8Array(size);
		for (let node = 0; node < size; node++) result[node] = column[order[node]!]!;
		return result;
	};
	const tree: CausalTree = {
		labels,
		size,
		type: pickBytes(raw.type),
		label: pick(raw.label),
		parent: parent.slice(0, size),
		firstChild: new Int32Array(size).fill(-1),
		nextSibling: new Int32Array(size).fill(-1),
		subtreeEnd: subtreeEnd.slice(0, size),
		repeat: pick(raw.repeat),
		iterations: pick(hashes.iterations),
		callback: pick(callback),
		value: pick(raw.value),
		state: pickBytes(raw.state),
		isLate: pickBytes(raw.isLate),
		nestedCause: pick(raw.nestedCause),
		isCompared: pickBytes(hashes.isCompared),
		isAfterAwait: pickBytes(hashes.isAfterAwait),
		hasWaited: pickBytes(raw.hasWaited),
		firstEvent: pick(raw.firstEvent),
		lastEvent: pick(raw.lastEvent),
		structure1: pick(hashes.structure1),
		structure2: pick(hashes.structure2),
		content: pick(hashes.content),
		path: new Int32Array(size),
		unit: new Int32Array(size),
		calls: raw.calls,
		turns: raw.turns,
		unknownTurns: raw.unknownTurns,
	};
	for (let node = 1; node < size; node++) {
		const above = tree.parent[node]!;
		const type = tree.type[node]!;
		if (node === above + 1) tree.firstChild[above] = node;
		const next = tree.subtreeEnd[node]!;
		if (next < tree.subtreeEnd[above]!) tree.nextSibling[node] = next;
		tree.path[node] = finish(mix(tree.path[above]!, kindOf(tree, node), LANE_1));
		const timing = hashes.timing[order[node]!]!;
		if (type === NodeType.Firing || type === NodeType.Script || timing === Timing.AfterHiddenAwait) {
			tree.unit[node] = node;
		} else {
			tree.unit[node] = timing === Timing.AfterAwait ? above : tree.unit[above]!;
		}
	}
	return tree;
}
