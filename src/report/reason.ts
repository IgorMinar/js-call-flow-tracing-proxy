/**
 * Finds out why only one version makes a call: which condition decided it, or whether both versions get to the call and
 * another function runs there.
 *
 * It follows each call of the function in which the versions diverge, with the values that its expressions had. A wrong
 * reason would be worse than none, so it only says something if all recordings agree and nothing is left open.
 */

import type { FunctionRef, UnrecordedFunction } from '../diff/types.ts';
import { hasOptionalPart, withoutParentheses, type Node } from '../instrument/syntax.ts';
import type { ObservedCall, ObservedStep } from '../record/observed-calls.ts';
import type { FunctionRecord } from '../trace/types.ts';
import { conditionsFor, conditionsInChain, pathTo, type Condition, type Need } from './conditions.ts';

/** What to look for in the calls of a function. */
export interface Divergence {
	/** The function in which the versions diverge, and the syntax of its script. */
	fn: FunctionRecord;
	program: Node;
	target: Target;
}

/** What only one version does: it calls a function, or schedules a callback of a kind such as `timeout`. */
export type Target = { textHash: string } | { scheduled: string };

/** Offsets are in the script. */
export type FoundReason =
	/** The condition, with the values that decided. */
	| { kind: 'condition'; start: number; end: number; withTarget: string[]; withoutTarget: string[] }
	/** What is called, and what runs in the version without the target. */
	| { kind: 'callee'; start: number; end: number; alternatives: (FunctionRef | UnrecordedFunction)[] };

/** Where the function makes the call. */
interface Site {
	/** The expression whose value is observed. */
	node: Node;
	/** What has to be true to get there. */
	conditions: Condition[];
	/**
	 * How many of them, at the end, are for a `?.` in the expression. If one of them ends it, the expression has a value
	 * without the call.
	 */
	chainLength: number;
}

type Test = Condition & { type: 'test' };
type Seen = ObservedStep & { type: 'seen' };

/** What a call of the function did about the target. */
interface Outcome {
	/** The same for calls that did the same. */
	key: string;
	/** The condition that kept it from getting to the target. */
	test?: Test;
}

const RAN: Outcome = { key: 'ran' };
/** It got to the place of the call, and something else happened there. */
const REACHED: Outcome = { key: 'reached' };
const UNKNOWN: Outcome = { key: 'unknown' };

/**
 * @param withTarget The calls of the function in each recording of the version that has the target.
 * @param withoutTarget The same for the other version.
 */
export function findReason(
	divergence: Divergence,
	withTarget: readonly ObservedCall[][],
	withoutTarget: readonly ObservedCall[][],
): FoundReason | undefined {
	if (withTarget.length === 0 || withTarget.length !== withoutTarget.length) return undefined;
	const finder = new ReasonFinder(divergence, withTarget.flat());
	const outcomes = withTarget.map((calls, run) => finder.differentOutcome(calls, withoutTarget[run]!));
	const [first] = outcomes;
	if (!first || outcomes.some((outcome) => outcome?.key !== first.key)) return undefined;
	const others = withoutTarget.flat();
	return first.test ? finder.decision(first.test, others) : finder.otherCallee(others);
}

class ReasonFinder {
	readonly #divergence: Divergence;
	/** The calls that have the target. */
	readonly #successful: ObservedCall[];
	/** The values in each of them. */
	readonly #neededValues: Values[];
	readonly #site: Site | undefined;

	constructor(divergence: Divergence, calls: ObservedCall[]) {
		this.#divergence = divergence;
		this.#successful = calls.filter((call) => this.#hasTarget(call));
		this.#neededValues = this.#successful.map((call) => this.#valuesOf(call));
		this.#site = this.#findSite();
	}

	/**
	 * What the calls without the target did instead. Undefined if they didn't all do the same, or if it isn't certain.
	 *
	 * Nobody knows whether a call in one version is about the same thing as a call in the other one, such as the same item
	 * of a list. So the other version must never do it. If it does, the call with the target can be missing instead.
	 */
	differentOutcome(withTarget: ObservedCall[], withoutTarget: ObservedCall[]): Outcome | undefined {
		if (!this.#site) return undefined;
		const some = withTarget.map((call) => this.#outcomeOf(call));
		const others = withoutTarget.map((call) => this.#outcomeOf(call));
		if (!some.includes(RAN) || others.includes(RAN) || [...some, ...others].includes(UNKNOWN)) return undefined;
		// Calls that did the same in both versions don't matter if the rest matches one by one.
		const isSamePair = (other: Outcome, index: number): boolean => some[index]!.key === other.key;
		const isPaired =
			some.length === others.length && others.every((other, i) => some[i] === RAN || isSamePair(other, i));
		const different = isPaired ? others.filter((other, i) => !isSamePair(other, i)) : others;
		const [first] = different;
		const isAlwaysDifferent =
			different.every(({ key }) => key === first!.key) && !some.some(({ key }) => key === first?.key);
		return isAlwaysDifferent ? first : undefined;
	}

	/** The condition with its values in both versions. */
	decision(test: Test, withoutTarget: ObservedCall[]): FoundReason {
		const { node, need } = test;
		const key = keyOf(test);
		const blocked = withoutTarget.filter((call) => this.#outcomeOf(call).key === key);
		const valuesIn = (calls: Values[], isFitting: boolean): string[] => {
			const values = calls.flatMap((values) => values.of(node)).filter((value) => value !== undefined);
			// The test of a loop has both outcomes.
			return [...new Set(values.filter((value) => fits(value, need) === isFitting))];
		};
		const withoutValues = blocked.map((call) => this.#valuesOf(call));
		return {
			kind: 'condition',
			start: node.start,
			end: node.end,
			withTarget: valuesIn(this.#neededValues, true),
			withoutTarget: valuesIn(withoutValues, false),
		};
	}

	/** Both versions get to the call. Finds out whether it's certain that other functions run, and which ones. */
	otherCallee(withoutTarget: ObservedCall[]): FoundReason | undefined {
		const { node } = this.#site!;
		const { target } = this.#divergence;
		const call = callIn(node);
		if (!call || 'scheduled' in target) return undefined;
		const callee = withoutParentheses(call.callee);
		const own = this.#neededValues.flatMap((values) => values.seen(callee));
		const others = withoutTarget.flatMap((call) => this.#valuesOf(call).seen(callee));
		// The target can also be something that the called function runs, such as a callback, a getter or a trap of a proxy.
		if (own.some(({ fn }) => fn?.textHash !== target.textHash)) return undefined;
		if (others.length === 0) return undefined;
		const { start, end } = callee;
		const functions = others.map(({ fn, value }) => {
			if (fn) return { key: `recorded ${fn.textHash}`, fn: fn.ref };
			const unrecorded = unrecordedFunction(value);
			return { key: JSON.stringify(unrecorded), fn: unrecorded };
		});
		const alternatives = [...Map.groupBy(functions, ({ key }) => key).values()]
			.toSorted((x, y) => y.length - x.length)
			.map(([first]) => first!.fn);
		return { kind: 'callee', start, end, alternatives };
	}

	#valuesOf({ steps }: ObservedCall): Values {
		return new Values(steps, this.#divergence.fn.start);
	}

	#isTarget(step: ObservedStep): boolean {
		const { target } = this.#divergence;
		if ('scheduled' in target) return step.type === 'scheduled' && step.kind === target.scheduled;
		return step.type === 'ran' && step.fn.textHash === target.textHash;
	}

	#hasTarget({ steps }: ObservedCall): boolean {
		return steps.some((step) => this.#isTarget(step));
	}

	/**
	 * The first expression that gets its value after the target ran. Usually, that's the call. If there are several, all
	 * of them have to depend on the same conditions.
	 */
	#findSite(): Site | undefined {
		const places = new Set<string>();
		for (const { steps } of this.#successful) {
			for (const [index, step] of steps.entries()) {
				if (!this.#isTarget(step)) continue;
				const after = steps.slice(index + 1).find(isSeen);
				if (!after) return undefined;
				places.add(JSON.stringify([after.start, after.end]));
			}
		}
		const [first, ...others] = Array.from(places, (place) => this.#siteAt(...(JSON.parse(place) as [number, number])));
		if (!first || others.length === 0) return first;
		const conditions = textOf(first.conditions);
		const isSame = others.every((site) => site && textOf(site.conditions) === conditions);
		return isSame ? first : undefined;
	}

	#siteAt(start: number, end: number): Site | undefined {
		const { fn, program } = this.#divergence;
		const path = pathTo(program, fn.start + start, fn.start + end)?.filter(
			(node) => fn.start <= node.start && node.end <= fn.end,
		);
		const node = path?.at(-1);
		if (!path || !node) return undefined;
		return { node, conditions: conditionsFor(path), chainLength: conditionsInChain(node).length };
	}

	#outcomeOf(call: ObservedCall): Outcome {
		if (this.#hasTarget(call)) return RAN;
		const { node, conditions, chainLength } = this.#site!;
		const values = this.#valuesOf(call);
		let index: number;
		if (values.of(node).length > 0) {
			const chainStart = conditions.length - chainLength;
			index = conditions.findIndex((condition, i) => i >= chainStart && evaluate(condition, values) !== 'passed');
			if (index === -1) return this.#isSameInEachStep(conditions.length, values) ? REACHED : UNKNOWN;
		} else {
			// The code stopped at the last condition that it evaluated, or somewhere after it.
			index = conditions.findLastIndex((condition) => evaluate(condition, values) !== 'not evaluated');
		}
		const condition = conditions[index];
		if (!condition || evaluate(condition, values) !== 'blocked') return UNKNOWN;
		const test = this.#decidingTest(condition, values);
		if (!test) return UNKNOWN;
		if (isInLoop(condition) && !this.#isSameInEachStep(index, values)) return UNKNOWN;
		// A step that the other version doesn't have can be about something that it doesn't have, either.
		const count = values.of(test.node).length;
		if (test.isRepeated && this.#neededValues.some((needed) => needed.of(test.node).length < count)) return UNKNOWN;
		return { key: keyOf(test), test };
	}

	/**
	 * Whether all steps of a loop went the same way, up to the condition at this index. Otherwise, nobody knows which step
	 * of one version belongs to a step of the other one, because the lists can have other elements.
	 */
	#isSameInEachStep(index: number, values: Values): boolean {
		return this.#site!.conditions.every((condition, i) => {
			if (!isInLoop(condition)) return true;
			const all = i < index ? [...this.#neededValues, values] : this.#neededValues;
			return all.every((some) => evaluate(condition, some) === 'passed');
		});
	}

	/** The part of a condition that made the difference. */
	#decidingTest(condition: Condition, values: Values): Test | undefined {
		if (condition.type === 'unknown') return undefined;
		if (condition.type === 'test') {
			return this.#neededValues.every((some) => evaluate(condition, some) === 'passed') ? condition : undefined;
		}
		if (condition.type === 'all') {
			const part = condition.parts.find((part) => evaluate(part, values) === 'blocked');
			return part && this.#decidingTest(part, values);
		}
		// Which part was enough in the other version? In a loop, the values of the parts can be from different steps.
		const [enough, ...others] = new Set(
			this.#neededValues.map((some) => condition.parts.findIndex((part) => evaluate(part, some) === 'passed')),
		);
		const part = enough === undefined ? undefined : condition.parts[enough];
		if (!condition.isInLoop && part && others.length === 0 && evaluate(part, values) === 'blocked') {
			return this.#decidingTest(part, values);
		}
		const { whole } = condition;
		return whole && this.#decidingTest(whole, values);
	}
}

/** The values of the expressions in a call. */
class Values {
	readonly #seen = new Map<string, Seen[]>();

	/** @param functionStart Where the function starts in its script. */
	constructor(steps: readonly ObservedStep[], functionStart: number) {
		for (const step of steps) {
			if (!isSeen(step)) continue;
			const key = `${functionStart + step.start}:${functionStart + step.end}`;
			const known = this.#seen.get(key);
			if (known) known.push(step);
			else this.#seen.set(key, [step]);
		}
	}

	/** In their order. */
	seen({ start, end }: Node): readonly Seen[] {
		return this.#seen.get(`${start}:${end}`) ?? [];
	}

	/** The same in words. An unknown value is undefined. */
	of(node: Node): (string | undefined)[] {
		return this.seen(node).map(({ value }) => value);
	}
}

type State = 'passed' | 'blocked' | 'unknown' | 'not evaluated';

/** Whether the code got past a condition. In a loop, all steps have to agree. */
function evaluate(condition: Condition, values: Values): State {
	switch (condition.type) {
		case 'unknown':
			return 'not evaluated';
		case 'test': {
			const results = values.of(condition.node).map((value) => fits(value, condition.need));
			if (results.length === 0) return 'not evaluated';
			if (results.includes(undefined)) return 'unknown';
			if (condition.isRepeated) {
				// Each step before the last one stayed in the function.
				return results.includes(false) ? 'blocked' : 'passed';
			}
			if (condition.isLoopTest) {
				// Inside another loop, nobody knows which step of that one a value belongs to.
				return condition.isInLoop ? 'unknown' : results.includes(true) ? 'passed' : 'blocked';
			}
			if (results.every((isFitting) => isFitting)) return 'passed';
			return results.includes(true) ? 'unknown' : 'blocked';
		}
		case 'all': {
			const states = condition.parts.map((part) => evaluate(part, values));
			if (states.includes('blocked')) return 'blocked';
			if (states.every((state) => state === 'not evaluated')) return 'not evaluated';
			return states.every((state) => state === 'passed') ? 'passed' : 'unknown';
		}
		case 'any': {
			const whole = condition.whole && evaluate(condition.whole, values);
			if (whole && whole !== 'not evaluated') return whole;
			const states = condition.parts.map((part) => evaluate(part, values));
			if (states.every((state) => state === 'not evaluated')) return 'not evaluated';
			if (states.includes('passed')) return 'passed';
			return states.every((state) => state === 'blocked') ? 'blocked' : 'unknown';
		}
	}
}

function isInLoop(condition: Condition): boolean {
	return 'isInLoop' in condition;
}

/** Whether a value is what a condition needs. Undefined if the words for the value don't tell. */
function fits(value: string | undefined, need: Need): boolean | undefined {
	if (value === undefined || value === 'number of a callback') return undefined;
	switch (need.type) {
		case 'truthy':
			return !FALSY.has(value) === need.is;
		case 'nullish':
			return (value === 'undefined' || value === 'null') === need.is;
		case 'one-of':
			return need.values.includes(value) === need.is;
		case 'filled': {
			const [, length] = /^(?:Array|NodeList|HTMLCollection)\((\d+)\)$/.exec(value) ?? [];
			return length === undefined ? undefined : (length !== '0') === need.is;
		}
	}
}

const FALSY = new Set(['undefined', 'null', 'false', '0', '-0', 'NaN', '""', '0n']);

/** The same for equal conditions. */
function textOf(conditions: readonly Condition[]): string {
	return JSON.stringify(conditions, (key, value: unknown) => {
		if (key !== 'node') return value;
		const { start, end } = value as Node;
		return [start, end];
	});
}

function keyOf({ node }: Test): string {
	return `${node.start}:${node.end}`;
}

/** Reads the words for a function that isn't recorded. */
function unrecordedFunction(value = ''): UnrecordedFunction {
	const { groups } = UNRECORDED.exec(value) ?? {};
	if (!groups) return { from: 'unknown', name: '' };
	const { name = '', browser, frame } = groups;
	return { from: browser ? 'browser' : 'script', name, ...(frame && { ofAnotherFrame: true }) };
}

const UNRECORDED =
	/^function(?: (?<name>.*))? of (?:(?<browser>the browser)(?<frame> in another frame)?|another script)$/s;

function isSeen(step: ObservedStep): step is Seen {
	return step.type === 'seen';
}

/** The call that an expression is, or the last one in a chain such as `a?.b().c`, which is observed in one piece. */
function callIn(node: Node): Node | undefined {
	const canBeInside = hasOptionalPart(node);
	for (let current = node; ; current = current.object) {
		if (current.type === 'CallExpression' || current.type === 'NewExpression') return current;
		if (!canBeInside || current.type !== 'MemberExpression') return undefined;
	}
}
