/**
 * The focused pass: looks for the values that made two versions diverge.
 *
 * A comparison says in which function that happened. `focusOf()` picks the functions around the first differences, the
 * application runs again while the values of their expressions are recorded, and `addValues()` adds the ones that
 * differ to the report.
 */
import { AuthoredPaths } from '../diff/authored-paths.ts';
import type { DiffReport, Finding, FunctionRef, StepDifference, ValueDifference } from '../diff/types.ts';
import type { Observation } from '../record/recorder.ts';
import type { Recording } from '../trace/types.ts';
import { RecordedSources } from './source-maps.ts';
import { draftTest, type ObservedExpression } from './test-draft.ts';

/** The first differences usually have the same cause as the later ones. */
const MAX_FINDINGS = 3;
/** How many functions to look at on the way from a difference to the script or event that led to it. */
const MAX_CALLERS = 5;
const MAX_DIFFERENCES = 8;
const MAX_VALUES = 5;
const MAX_STEPS = 8;

/** How deep to follow the calls of these functions, whose results can be the reason, and how many to look at. */
const MAX_DEPTH = 3;
const MAX_CALLEES = 30;

/** A function whose expressions to look at. */
interface FocusedFunction {
	fn: FunctionRef;
	textHash: string;
	/** Offset in its script. */
	start: number;
}

/** The findings to explain, with the functions that can have the reason. */
export type Focus = { finding: Finding; functions: FocusedFunction[] }[];

/** Picks the functions around the first findings: the callers, and what the innermost one calls. */
export function focusOf(report: DiffReport, a: readonly Recording[], b: readonly Recording[]): Focus {
	if (report.verdict !== 'diverged') return [];
	const sources = new RecordedSources([...a, ...b]);
	const known = new Set<string>();
	/** Unless an earlier finding already looks at it. */
	const focusOn = (fn: FunctionRef): FocusedFunction[] => {
		const record = sources.record(fn);
		if (!record || known.has(record.textHash)) return [];
		known.add(record.textHash);
		return [{ fn, textHash: record.textHash, start: record.start }];
	};
	return report.findings
		.filter(({ consequenceOf }) => consequenceOf === undefined)
		.slice(0, MAX_FINDINGS)
		.map((finding) => {
			const callers = [finding.in, ...finding.path].flatMap((step) => (step.type === 'call' ? [step.fn] : []));
			const others = [finding.changed, finding.after, finding.a, finding.b].flatMap((fn) => fn ?? []);
			const functions = [...callers.slice(0, MAX_CALLERS + 1), ...others].flatMap(focusOn);
			const innermost = callers[0] && sources.record(callers[0])?.textHash;
			const callees =
				innermost === undefined ? [] : [a[0], b[0]].flatMap((run) => (run ? calleesOf(innermost, run) : []));
			return { finding, functions: [...functions, ...callees.flatMap(focusOn).slice(0, MAX_CALLEES)] };
		})
		.filter(({ functions }) => functions.length > 0);
}

/** The functions that a function calls, directly or through others. */
function calleesOf(textHash: string, { scripts, agents }: Recording): FunctionRef[] {
	const byId = new Map(
		scripts.flatMap((script) => script.functions.map((fn) => [script.baseId + fn.index, { script, fn }] as const)),
	);
	const found = new Map<number, number>();
	for (const { events } of agents) {
		/** For each frame, how far it is from the function. Infinity if it isn't in it. */
		const depths: number[] = [];
		const activations = new Map<number, number>();
		const enter = (id: number): void => {
			const depth = byId.get(id)?.fn.textHash === textHash ? 0 : (depths.at(-1) ?? Infinity) + 1;
			depths.push(depth);
			if (depth > 0 && depth <= MAX_DEPTH) found.set(id, Math.min(depth, found.get(id) ?? Infinity));
		};
		for (const event of events) {
			switch (event.type) {
				case 'enter':
					enter(event.fn);
					if (event.activation !== undefined) activations.set(event.activation, event.fn);
					break;
				case 'resume':
					enter(activations.get(event.activation) ?? -1);
					break;
				case 'turn':
					// Some events are dispatched by a call, such as `click()`.
					depths.push((depths.at(-1) ?? Infinity) + 1);
					break;
				case 'exit':
				case 'suspend':
				case 'turn-end':
					depths.pop();
			}
		}
	}
	return [...found]
		.sort(([, x], [, y]) => x - y)
		.flatMap(([id]) => {
			const { script, fn } = byId.get(id) ?? {};
			if (!script || !fn) return [];
			const { line, column, name } = fn;
			return [{ name, location: { script: script.hash, url: script.url, line, column } }];
		});
}

/** What was observed in each recording of a version. */
export interface Observations {
	a: Observation[][];
	b: Observation[][];
}

/** Adds the values that differ to the findings, and a test to start with. */
export function addValues(
	report: DiffReport,
	focus: Focus,
	observations: Observations,
	recordings: readonly Recording[],
	/** What a framework changes on purpose. */
	toOriginalValue: (value: string) => string = (value) => value,
): void {
	const sources = new RecordedSources(recordings);
	const authoredPaths = new AuthoredPaths(recordings);
	const normalize = (runs: Observation[][], url: string): Observation[][] => {
		const withoutAddress = withoutOrigin(url);
		const known = new Map<string, string>();
		const normalizeValue = (value: string): string => {
			const normalized = known.get(value) ?? toOriginalValue(withoutAddress(value));
			known.set(value, normalized);
			return normalized;
		};
		return runs.map((run) =>
			run.map(({ value, steps, ...observation }) => ({
				...observation,
				value: normalizeValue(value),
				...(steps && { steps: steps.map(normalizeValue) }),
			})),
		);
	};
	const a = normalize(observations.a, report.a.url);
	const b = normalize(observations.b, report.b.url);
	const ownFunctions = namesOfFunctions(recordings);
	let found = 0;
	for (const { finding, functions } of focus) {
		const differences = functions
			.flatMap(({ fn, textHash, start }) => {
				const source = sources.served(fn.location.script);
				const script = sources.script(fn.location.script);
				const record = sources.record(fn);
				if (!source || !script || !record) return [];
				const isLibrary = authoredPaths.isLibrary(script, record);
				const expressions = observedIn(textHash, a, b);
				return expressions.flatMap((expression) => {
					const { onlyInA, onlyInB } = expression;
					if (onlyInA.length + onlyInB.length === 0) return [];
					const inputs = expressions.filter((other) => other !== expression && isInside(other, expression));
					const text = source.content.slice(start + expression.start, start + expression.end);
					const isVariable = /^[\p{ID_Continue}$]+$/u.test(text);
					const startsHere =
						!isVariable &&
						inputs.every((input) => input.onlyInA.length + input.onlyInB.length === 0) &&
						!dependsOnOthers(expression, inputs, text) &&
						!callsApplication(expression, inputs, text, ownFunctions);
					const place = { ...fn.location, ...source.positionAt(start + expression.start) };
					const original = sources.originalPosition(place);
					const difference: ValueDifference = {
						expression: text,
						in: fn,
						location: { ...place, ...(original ? { original } : {}) },
						a: valuesToShow(onlyInA, expression.a),
						b: valuesToShow(onlyInB, expression.b),
						startsHere,
					};
					if (!original) delete difference.location.original;
					Object.assign(difference, stepDifferences(textHash, expression, a, b));
					const test = startsHere
						? draftTest({ ...expression, text }, { inputs, source: source.content, functionStart: start })
						: undefined;
					if (test !== undefined) difference.test = test;
					return [{ difference, isVariable, isLibrary, order: expression.order }];
				});
			})
			.sort(
				(x, y) =>
					Number(x.isLibrary) - Number(y.isLibrary) ||
					Number(y.difference.startsHere) - Number(x.difference.startsHere) ||
					Number(x.isVariable) - Number(y.isVariable) ||
					x.order - y.order,
			);
		const shown = new Set<string>();
		const values = differences
			// What happens inside of a library is usually a result of what the application does with it.
			.filter(({ isLibrary }) => isLibrary === differences[0]!.isLibrary)
			.filter(({ difference: { expression, a, b }, isVariable }) => {
				const values = JSON.stringify([a, b]);
				const key = expression + values;
				// The same expression at another place, or a variable that got its value from an expression before.
				if (shown.has(key) || (isVariable && shown.has(values))) return false;
				shown.add(key).add(values);
				return true;
			})
			.map(({ difference }) => difference)
			.slice(0, MAX_DIFFERENCES);
		if (values.length > 0) finding.values = values;
		found += values.length;
	}
	if (found > 0) return;
	report.notes.push(
		'The versions ran again to compare the values in the functions around the first differences, but none of them ' +
			'always differ. The reason can be in another function, or in what the values are used for.',
	);
}

/**
 * Whether other code decides about the value: it's read from an object of the application, which that code changed before,
 * or it's about a variable that isn't observed.
 */
function dependsOnOthers(expression: ObservedExpression, inputs: readonly ObservedExpression[], text: string): boolean {
	if (/\btypeof\s/.test(text)) return true;
	const objects = inputs.filter(({ start }) => start === expression.start);
	const object = objects.reduce<ObservedExpression | undefined>(
		(longest, input) => (longest && longest.end >= input.end ? longest : input),
		undefined,
	);
	return object !== undefined && [...object.a, ...object.b].some((value) => APPLICATION_OBJECT.test(value));
}

/** Whether it's the call of a function that the application defines. Then the difference starts in that function. */
function callsApplication(
	{ start }: ObservedExpression,
	inputs: readonly ObservedExpression[],
	text: string,
	ownFunctions: ReadonlySet<string>,
): boolean {
	let own = text;
	for (const input of inputs) {
		const [from, to] = [input.start - start, input.end - start];
		own = own.slice(0, from) + ' '.repeat(to - from) + own.slice(to);
	}
	return [...own.matchAll(/([\p{ID_Continue}$]+)\s*\(/gu)].some(([, name = '']) => ownFunctions.has(name));
}

/** The names of all functions, without what they belong to: `load` for `Cart#load`. */
function namesOfFunctions(recordings: readonly Recording[]): Set<string> {
	const names = recordings.flatMap(({ scripts }) => scripts.flatMap(({ functions }) => functions));
	return new Set(names.flatMap(({ name }) => /[\p{ID_Continue}$]+$/u.exec(name)?.[0] ?? []));
}

/** How the page describes objects whose properties belong to the application. */
const APPLICATION_OBJECT = /^(?:.*\{\}|Array\(\d+\)|function.*|Map|Set|WeakMap)$/;

/** Two versions often only differ in their address, and then every URL differs. */
function withoutOrigin(url: string): (value: string) => string {
	const { origin, host } = URL.parse(url) ?? { origin: '', host: '' };
	if (!host) return (value) => value;
	return (value) => value.replaceAll(origin, '{origin}').replaceAll(host, '{host}');
}

/** The expressions of a function that both versions evaluated. */
function observedIn(fn: string, a: Observation[][], b: Observation[][]): ObservedExpression[] {
	const expressions = new Map<
		string,
		{ start: number; end: number; order: number; a: Set<string>[]; b: Set<string>[] }
	>();
	for (const [mode, runs] of [['a', a] as const, ['b', b] as const]) {
		for (const [run, observations] of runs.entries()) {
			for (const [order, { fn: textHash, start, end, value }] of observations.entries()) {
				if (textHash !== fn) continue;
				const key = `${start}:${end}`;
				let expression = expressions.get(key);
				if (!expression) {
					expression = { start, end, order, a: a.map(() => new Set()), b: b.map(() => new Set()) };
					expressions.set(key, expression);
				}
				expression.order = Math.min(expression.order, order);
				expression[mode][run]!.add(value);
			}
		}
	}
	return [...expressions.values()].flatMap(({ a, b, ...expression }) => {
		const all = { a: union(a), b: union(b) };
		if (all.a.length === 0 || all.b.length === 0) return [];
		// What changes from run to run, such as a time, says nothing about the version.
		const always = { a: inAllOf(a), b: inAllOf(b) };
		const isStable = always.a.length > 0 && always.b.length > 0;
		const onlyInA = isStable ? always.a.filter((value) => !all.b.includes(value)) : [];
		const onlyInB = isStable ? always.b.filter((value) => !all.a.includes(value)) : [];
		return [{ ...expression, ...all, onlyInA, onlyInB }];
	});
}

/**
 * Compares what an expression was in each step of a loop. Its function can run many times, with other loops. So this
 * looks for a call in each version that starts in the same way, and then differs.
 */
function stepDifferences(
	fn: string,
	{ start, end, onlyInA, onlyInB }: ObservedExpression,
	a: Observation[][],
	b: Observation[][],
): Pick<ValueDifference, 'steps' | 'hasMoreSteps'> {
	const inExpression = (run: Observation[]): Observation[] =>
		run.filter((observation) => observation.fn === fn && observation.start === start && observation.end === end);
	const runs = { a: a.map(inExpression), b: b.map(inExpression) };
	const calls = { a: callsInAllOf(runs.a), b: callsInAllOf(runs.b) };
	const different = new Set([...onlyInA, ...onlyInB]);
	let best: { a: string[]; b: string[]; common: number } | undefined;
	for (const stepsA of calls.a) {
		for (const stepsB of calls.b) {
			if (![...stepsA, ...stepsB].some((value) => different.has(value))) continue;
			const firstDifference = stepsA.findIndex((value, index) => value !== stepsB[index]);
			const common = firstDifference === -1 ? stepsA.length : firstDifference;
			if (!best || common > best.common) best = { a: stepsA, b: stepsB, common };
		}
	}
	// Without a common start, they're only about the same if there's no other call.
	const isOnlyCall = calls.a.length === 1 && calls.b.length === 1;
	if (!best || (best.common === 0 && !isOnlyCall)) return {};
	const lengths = [best.a.length, best.b.length];
	if (Math.max(...lengths) === 1) return {};
	// If the recording is cut, nobody knows whether there was another step.
	const isCut = [...runs.a, ...runs.b].some((run) => run.some(({ steps }) => !steps));
	const count = isCut ? Math.min(...lengths) : Math.max(...lengths);
	const differences: StepDifference[] = [];
	for (let index = best.common; index < count; index++) {
		const [valueA, valueB] = [best.a[index], best.b[index]];
		if (valueA === valueB) continue;
		const previous = differences.at(-1);
		if (previous?.to === index && previous.a === valueA && previous.b === valueB) previous.to++;
		else {
			differences.push({
				from: index + 1,
				to: index + 1,
				...(valueA !== undefined && { a: valueA }),
				...(valueB !== undefined && { b: valueB }),
			});
		}
	}
	if (differences.length === 0) return {};
	const hasMoreSteps = isCut || differences.length > MAX_STEPS;
	return { steps: differences.slice(0, MAX_STEPS), ...(hasMoreSteps && { hasMoreSteps }) };
}

/** The complete sequences of values that an expression had in some call of each run. */
function callsInAllOf(runs: readonly Observation[][]): string[][] {
	const calls = runs.map((run) => {
		const sequences = new Map(run.flatMap(({ steps }) => (steps ? [[JSON.stringify(steps), steps] as const] : [])));
		// Each step has the ones before it, so only the last one of a call is of interest.
		for (const steps of sequences.values()) sequences.delete(JSON.stringify(steps.slice(0, -1)));
		return sequences;
	});
	const [first = new Map<string, string[]>(), ...others] = calls;
	return [...first].filter(([key]) => others.every((run) => run.has(key))).map(([, steps]) => steps);
}

function inAllOf(runs: readonly Set<string>[]): string[] {
	return union(runs).filter((value) => runs.every((run) => run.has(value)));
}

function union(runs: readonly Set<string>[]): string[] {
	return [...new Set(runs.flatMap((run) => [...run]))];
}

function isInside(inner: ObservedExpression, outer: ObservedExpression): boolean {
	return outer.start <= inner.start && inner.end <= outer.end;
}

function valuesToShow(different: string[], all: string[]): string[] {
	return (different.length > 0 ? different : all).slice(0, MAX_VALUES);
}
