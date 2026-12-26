/** Turns the differences between two trees into the findings of a report. */

import { NodeType, type CausalTree } from '../trace/causal.ts';
import type { Recording } from '../trace/types.ts';
import { findCanceledCallback } from './canceled-callbacks.ts';
import { calleeOf, enclosingLabel } from './call-graph.ts';
import type { NodeDescriber } from './describe.ts';
import type { PlacedDifference } from './noise.ts';
import { claimsOf, findScopes, type ComparedTrees } from './scope.ts';
import { childBefore, isInside, LoopKind, type Operation } from './tree-diff.ts';
import type { Finding, FindingKind, FunctionRef } from './types.ts';

const KINDS: Record<Exclude<Operation, 'moved'>, FindingKind> = {
	missing: 'missing',
	extra: 'extra',
	replaced: 'replaced',
	exception: 'outcome',
	value: 'value',
	'not-fired': 'not-fired',
	canceled: 'canceled',
	order: 'order',
	await: 'await',
	nested: 'nested',
};

const LOOPS: Record<LoopKind, Finding['loop']> = {
	[LoopKind.None]: undefined,
	[LoopKind.Callback]: 'callback',
	[LoopKind.Await]: 'await',
	[LoopKind.Timer]: 'timer',
};

export interface ComparedMode {
	tree: CausalTree;
	describer: NodeDescriber;
	/** The recording that the tree is from. */
	recording: Recording;
}

/**
 * Groups the differences between the same functions, because one cause often shows up at many places. `differences` has
 * to be ranked, without moved calls. The groups are in the order of their most important difference, which comes first.
 */
export function groupDifferences(
	a: ComparedMode,
	b: ComparedMode,
	differences: PlacedDifference[],
): PlacedDifference[][] {
	const groups = new Map<string, PlacedDifference[]>();
	for (const difference of differences) {
		const key = [
			difference.operation,
			isInCall(difference) ? '' : enclosingLabel(a.tree, difference.parentA),
			difference.a === -1 ? '' : calledLabel(a.tree, difference.a),
			difference.b === -1 ? '' : calledLabel(b.tree, difference.b),
		].join();
		const group = groups.get(key);
		if (group) group.push(difference);
		else groups.set(key, [difference]);
	}
	return [...groups.values()];
}

/** Creates one finding for each group. The ones that are probably a result of another one come last. */
export function createFindings(
	a: ComparedMode,
	b: ComparedMode,
	groups: PlacedDifference[][],
	trees: ComparedTrees,
): { finding: Finding; difference: PlacedDifference }[] {
	const representatives = groups.map((group) => group[0]!);
	const scopes = findScopes(representatives, trees);
	const errorsA = readErrors(a, representatives.filter(isInA));
	const errorsB = readErrors(
		b,
		representatives.filter((difference) => !isInA(difference)),
	);
	const causes = findCauses(a.tree, b.tree, representatives);
	const indexes = [...groups.keys()];
	const order = [
		...indexes.filter((index) => causes[index] === -1),
		...indexes.filter((index) => causes[index] !== -1),
	];
	return order.map((index) => {
		const group = groups[index]!;
		const difference = representatives[index]!;
		const finding: Finding = {
			...describeDifference(a, b, difference),
			inLoop: difference.loop !== LoopKind.None,
			contexts: new Set(group.map(({ signature }) => signature)).size,
		};
		const error = (isInA(difference) ? errorsA : errorsB).get(difference);
		if (error) finding.error = error;
		const loop = LOOPS[difference.loop];
		if (loop) finding.loop = loop;
		const scope = scopes.get(difference);
		const counts = loop || scope || difference.isCounted ? countsFor(difference, trees) : undefined;
		if (counts) finding.counts = counts;
		const fn = finding.a ?? finding.b;
		if (fn && counts && isOnlyMoreOften(difference, counts)) Object.assign(finding, { kind: 'count', a: fn, b: fn });
		else if (scope) finding.scope = scope;
		const cause = causes[index]!;
		if (cause !== -1) finding.consequenceOf = order.indexOf(cause);
		return { finding, difference };
	});
}

/** A difference is described from the side of A, unless what it's about only exists in B. */
function isInA({ a, nestedIn }: PlacedDifference): boolean {
	return nestedIn ? nestedIn === 'a' : a !== -1;
}

/** What was thrown before the catch blocks that only ran in this mode, as far as the recording says so. */
function readErrors({ tree, recording }: ComparedMode, differences: PlacedDifference[]): Map<PlacedDifference, string> {
	const byPosition = new Map<number, PlacedDifference>();
	for (const difference of differences) {
		if (difference.caught !== undefined) byPosition.set(tree.firstEvent[difference.caught]!, difference);
	}
	const errors = new Map<PlacedDifference, string>();
	if (byPosition.size === 0) return errors;
	let position = 0;
	for (const { events } of recording.agents) {
		for (const event of events) {
			const difference = byPosition.get(position++);
			if (difference && event.type === 'caught' && event.error) errors.set(difference, event.error);
		}
	}
	return errors;
}

/** How often it happened what a finding is about, if that's a single thing. */
function countsFor(difference: PlacedDifference, { typical, countsOf }: ComparedTrees): Finding['counts'] {
	const [claim, ...others] = claimsOf(difference, typical);
	return claim && others.length === 0 && difference.operation !== 'nested' ? countsOf(claim.pair) : undefined;
}

/** Whether both modes make the call, and the difference was only found because of the number of calls. */
function isOnlyMoreOften({ operation, isCounted }: PlacedDifference, counts: NonNullable<Finding['counts']>): boolean {
	if (!isCounted || (operation !== 'missing' && operation !== 'extra')) return false;
	return counts.a[0] > 0 && counts.b[0] > 0 && !overlap(counts);
}

function overlap({ a, b }: NonNullable<Finding['counts']>): boolean {
	return a[0] <= b[1] && b[0] <= a[1];
}

/** Whether the difference is in the call itself, and not in what is around it. */
function isInCall({ operation }: PlacedDifference): boolean {
	return operation === 'exception' || operation === 'value';
}

function calledLabel(tree: CausalTree, node: number): string {
	return `${tree.type[node]} ${tree.label[node]} ${tree.callback[node]}`;
}

/**
 * The same function in the other mode, if its code is different there. The code of the functions inside of it and the
 * names of variables don't count, because every build of the same code can have other names.
 */
function changedFunction(mode: ComparedMode, other: ComparedMode, label: number): FunctionRef | undefined {
	const [source, otherSource] = [mode.describer.sourceOf(label), other.describer.sourceOf(label)];
	if (!source || !otherSource || source.fn.shapeHash === otherSource.fn.shapeHash) return undefined;
	return other.describer.functionWith(label);
}

type Description = Omit<Finding, 'inLoop' | 'contexts'>;

function describeDifference(a: ComparedMode, b: ComparedMode, difference: PlacedDifference): Description {
	const { operation, a: nodeA, b: nodeB } = difference;
	const [side, mode, other, node, parent, after] = isInA(difference)
		? (['a', a, b, nodeA, difference.parentA, difference.afterA] as const)
		: (['b', b, a, nodeB, difference.parentB, difference.afterB] as const);
	const { tree, describer } = mode;
	const { caught } = difference;
	// An exception is described where it was caught.
	const place = caught !== undefined ? tree.parent[caught]! : operation === 'value' ? node : parent;
	const lastCommon = caught !== undefined ? childBefore(tree, caught) : operation === 'value' ? -1 : after;
	const path = describer.pathFrom(place, caught ?? node);
	const isOneCall = operation !== 'replaced' && operation !== 'order';
	if (tree.type[node] === NodeType.Registration && isOneCall) {
		// Say that the callback is scheduled and not called.
		path.unshift(describer.stepOf(node)!);
	}
	const description: Description = {
		kind: KINDS[operation as Exclude<Operation, 'moved'>],
		side,
		in: describer.placeOf(place),
		path,
	};
	const changed = changedFunction(mode, other, enclosingLabel(tree, place));
	if (changed) description.changed = changed;
	const last = lastCommon === -1 ? undefined : describer.functionOf(lastCommon);
	if (last) description.after = last;
	if (difference.waitsIn) description.waitsIn = difference.waitsIn;
	if (operation === 'replaced' || operation === 'nested') {
		const causes = { a: causeOf(a, nodeA), b: causeOf(b, nodeB) };
		if (causes.a ?? causes.b) {
			description.scheduledAs = { ...(causes.a && { a: causes.a }), ...(causes.b && { b: causes.b }) };
		}
	}
	if (operation === 'canceled') {
		const callback = describer.functionWith(findCanceledCallback(tree, other.tree, node));
		if (callback) description[side] = callback;
		return description;
	}
	if (operation === 'not-fired') {
		const [name, waiting, registration] =
			a.tree.callback[nodeA] === 0 ? (['a', a, nodeA] as const) : (['b', b, nodeB] as const);
		const cause = causeOf(waiting, registration);
		if (cause && waiting.tree.isLate[registration] === 1) {
			description.tooLate = { in: name, event: cause.replace(/^on:/, '') };
		}
	}
	// For `not-fired`, the registration whose callback didn't run has no function.
	const fnA = nodeA === -1 ? undefined : a.describer.functionOf(nodeA);
	const fnB = nodeB === -1 ? undefined : b.describer.functionOf(nodeB);
	if (fnA) description.a = fnA;
	if (fnB) description.b = fnB;
	return description;
}

/** What a callback waits for, or `undefined` for a call. */
function causeOf({ tree, describer }: ComparedMode, node: number): string | undefined {
	const step = tree.type[node] === NodeType.Registration ? describer.stepOf(node) : undefined;
	return step?.type === 'async' ? step.cause : undefined;
}

/**
 * Finds the difference that probably caused each one, or -1. If that one has a cause itself, it's the cause of both, so
 * that a reader gets to the place to start in one step.
 */
function findCauses(a: CausalTree, b: CausalTree, differences: PlacedDifference[]): number[] {
	const causes: number[] = [];
	for (const index of differences.keys()) {
		const cause = findCause(a, b, differences, index);
		causes.push(cause === -1 || causes[cause] === -1 ? cause : causes[cause]!);
	}
	return causes;
}

/**
 * Finds the earliest difference that probably caused another one, or returns -1. After a divergence in a function,
 * everything that ran later in its callers can differ because of it, and so can everything that the function started
 * after that point. For unrelated callbacks there is usually no way to tell.
 *
 * But if one mode makes a call that the other one never makes, for example to find out the priority of an update, a
 * framework can do the same work as before in other runs of its callbacks. This can be a difference in every function
 * that takes part. The number of calls doesn't show any of them, so they are taken for results of the last difference
 * before them that it does show.
 *
 * A script that only one mode loads explains why its functions are called, if the callers didn't change. When a caller
 * did change, that finding comes before the script.
 */
function findCause(a: CausalTree, b: CausalTree, differences: PlacedDifference[], index: number): number {
	const later = differences[index]!;
	const script = differences.findIndex(
		(earlier) => isCallIntoScript(a, earlier.a, later.a) || isCallIntoScript(b, earlier.b, later.b),
	);
	if (script !== -1 && script < index) return script;
	for (let candidate = 0; candidate < index; candidate++) {
		const earlier = differences[candidate]!;
		if (earlier.loop > later.loop) continue;
		// Other callbacks of the function that scheduled this one don't wait for it. Only an `await` can.
		if (earlier.operation === 'not-fired' && !isAfterAwait(a, b, later)) continue;
		if (isInSameFunction(a, b, earlier, later)) continue;
		const inA = isConsequence(a, placeInA(earlier), placeInA(later));
		if (inA && isConsequence(b, placeInB(earlier), placeInB(later))) return candidate;
	}
	if (!later.isUncounted) return -1;
	return differences
		.slice(0, index)
		.findLastIndex(
			({ isUncounted, positionA, positionB }) =>
				!isUncounted && positionA <= later.positionA && positionB <= later.positionB,
		);
}

/**
 * Whether the earlier difference is only how a function is called, for example directly or as a callback, and the later
 * one is in this function. Both modes run it, so what is different in it probably has its own reason.
 */
function isInSameFunction(
	treeA: CausalTree,
	treeB: CausalTree,
	{ operation, a, b }: PlacedDifference,
	{ parentA, parentB }: PlacedDifference,
): boolean {
	if (operation !== 'replaced' || calleeOf(treeA, a) !== calleeOf(treeB, b)) return false;
	return isInside(treeA, parentA, a) && isInside(treeB, parentB, b);
}

function isAfterAwait(treeA: CausalTree, treeB: CausalTree, { a, b, parentA, parentB }: PlacedDifference): boolean {
	return a === -1 ? treeB.unit[b] === parentB : treeA.unit[a] === parentA;
}

/** Whether `script` is a script that only one mode runs, and `call` calls or schedules one of its functions. */
function isCallIntoScript(tree: CausalTree, script: number, call: number): boolean {
	if (script === -1 || call === -1 || tree.type[script] !== NodeType.Script) return false;
	const hashOf = (label: number): string | undefined => {
		const entry = tree.labels.labels[label]!;
		return entry.type === 'function' ? entry.script.hash : undefined;
	};
	return hashOf(tree.label[script]!) === hashOf(calleeOf(tree, call));
}

/** Where a difference is in one of the trees. */
interface Place {
	parent: number;
	after: number;
	position: number;
}

function placeInA({ parentA, afterA, positionA }: PlacedDifference): Place {
	return { parent: parentA, after: afterA, position: positionA };
}

function placeInB({ parentB, afterB, positionB }: PlacedDifference): Place {
	return { parent: parentB, after: afterB, position: positionB };
}

function isConsequence(tree: CausalTree, earlier: Place, later: Place): boolean {
	// At the top, scripts and events are independent of each other.
	if (earlier.parent === 0 || later.position < earlier.position) return false;
	if (later.parent === earlier.parent) return later.after === earlier.after;
	if (isInside(tree, earlier.parent, later.parent)) {
		// A caller goes on only when the function returns, and not when a callback of the function does.
		const unit = tree.unit[earlier.parent];
		return unit === tree.unit[later.parent] || unit === later.parent;
	}
	const start = earlier.after === -1 ? earlier.parent : tree.subtreeEnd[earlier.after]!;
	return isInside(tree, later.parent, earlier.parent) && later.parent >= start;
}
