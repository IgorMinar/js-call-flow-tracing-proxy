/**
 * The focused pass: looks for the values that made two versions diverge.
 *
 * A comparison says in which function that happened. `focusOf()` picks the functions around the first differences, the
 * application runs again while the values of their expressions are recorded, and `explain()` adds the ones that differ
 * to the report. It also adds which condition or function made the difference, if that's certain.
 */
import { AuthoredPaths } from '../diff/authored-paths.ts';
import type { DiffReport, Finding, FunctionRef, StepDifference, ValueDifference } from '../diff/types.ts';
import { parseWithMeriyah } from '../instrument/parse-meriyah.ts';
import type { Node } from '../instrument/syntax.ts';
import type { ObservedCall } from '../record/observed-calls.ts';
import type { Observations } from '../record/record.ts';
import type { Observation } from '../record/recorder.ts';
import type { Recording, ScriptKind } from '../trace/types.ts';
import { findReason, type Target } from './reason.ts';
import { leadsTo } from './value-flow.ts';
import { RecordedSources } from './source-maps.ts';
import { draftTest, type ObservedExpression } from './test-draft.ts';

/** The first differences usually have the same cause as the later ones. */
const MAX_FINDINGS = 3;
/** For how many findings to look for the reason of a call. That only needs the function that makes it. */
const MAX_REASONS = 10;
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
export type Focus = {
	finding: Finding;
	functions: FocusedFunction[];
	/** The report doesn't show the values of this one. */
	isOnlyForReason?: boolean;
}[];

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
	const main = report.findings.filter(({ consequenceOf }) => consequenceOf === undefined).slice(0, MAX_FINDINGS);
	const others = findingsWithReason(report).filter((finding) => !main.includes(finding));
	return main
		.map((finding): Focus[number] => {
			const callers = [finding.in, ...finding.path].flatMap((step) => (step.type === 'call' ? [step.fn] : []));
			const others = [finding.changed, finding.after, finding.a, finding.b].flatMap((fn) => fn ?? []);
			const functions = [...callers.slice(0, MAX_CALLERS + 1), ...others].flatMap(focusOn);
			const innermost = callers[0] && sources.record(callers[0])?.textHash;
			const callees =
				innermost === undefined ? [] : [a[0], b[0]].flatMap((run) => (run ? calleesOf(innermost, run) : []));
			return { finding, functions: [...functions, ...callees.flatMap(focusOn).slice(0, MAX_CALLEES)] };
		})
		.concat(
			others.map((finding) => ({
				finding,
				functions: finding.in.type === 'call' ? focusOn(finding.in.fn) : [],
				isOnlyForReason: true,
			})),
		)
		.filter(({ functions }) => functions.length > 0);
}

/** The first findings about a call that one version makes and the other one doesn't. */
function findingsWithReason({ findings }: DiffReport): Finding[] {
	return findings
		.filter(({ kind, in: caller, changed, consequenceOf, doubt }) => {
			// With other code in the function, the conditions aren't the same ones.
			if (caller.type !== 'call' || changed || consequenceOf !== undefined || doubt) return false;
			return kind === 'missing' || kind === 'extra' || kind === 'replaced';
		})
		.slice(0, MAX_REASONS);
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

/** Adds what the focused runs say about the findings. */
export function explain(
	report: DiffReport,
	focus: Focus,
	observations: Observations,
	recordings: readonly Recording[],
	/** What a framework changes on purpose. */
	toOriginalValue: (value: string) => string = (value) => value,
): void {
	addValues(report, focus, observations, recordings, toOriginalValue);
	addReasons(report, observations, recordings, toOriginalValue);
	if (report.findings.some(({ values, reason }) => values ?? reason)) return;
	report.notes.push(
		'The versions ran again to compare the values in the functions around the first differences, but none of them ' +
			'always differ. The reason can be in another function, or in what the values are used for.',
	);
}

/** Adds the values that differ to the findings, and a test to start with. */
function addValues(
	report: DiffReport,
	focus: Focus,
	observations: Observations,
	recordings: readonly Recording[],
	toOriginalValue: (value: string) => string,
): void {
	const sources = new RecordedSources(recordings);
	const authoredPaths = new AuthoredPaths(recordings);
	const normalize = (runs: Observation[][], url: string): Observation[][] => {
		const normalizeValue = createNormalizer(url, toOriginalValue);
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
	for (const { finding, functions, isOnlyForReason } of focus) {
		if (isOnlyForReason) continue;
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
					const values = {
						a: valuesToShow(onlyInA, expression.a, expression.b),
						b: valuesToShow(onlyInB, expression.b, expression.a),
					};
					const more = {
						a: Math.max(values.a.length - MAX_VALUES, 0),
						b: Math.max(values.b.length - MAX_VALUES, 0),
					};
					const difference: ValueDifference = {
						expression: text,
						in: fn,
						location: { ...place, ...(original ? { original } : {}) },
						a: values.a.slice(0, MAX_VALUES),
						b: values.b.slice(0, MAX_VALUES),
						startsHere,
						...(more.a + more.b > 0 && { moreValues: more }),
					};
					const withoutOwn = onlyInA.length === 0 ? 'a' : onlyInB.length === 0 ? 'b' : undefined;
					const others = expression[withoutOwn === 'a' ? 'b' : 'a'];
					if (withoutOwn && difference[withoutOwn].every((value) => others.includes(value))) {
						difference.shared = withoutOwn;
					}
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
	}
}

/** Adds why only one version makes a call, for the findings where that's certain. */
function addReasons(
	report: DiffReport,
	{ calls }: Observations,
	recordings: readonly Recording[],
	toOriginalValue: (value: string) => string,
): void {
	const sources = new RecordedSources(recordings);
	const normalize = {
		a: createNormalizer(report.a.url, toOriginalValue),
		b: createNormalizer(report.b.url, toOriginalValue),
	};
	const programs = new Map<string, Node>();
	for (const finding of findingsWithReason(report)) {
		if (finding.in.type !== 'call') continue;
		const { script: hash } = finding.in.fn.location;
		const [fn, script, source] = [sources.record(finding.in.fn), sources.script(hash), sources.served(hash)];
		if (!fn || !script || !source) continue;
		// The page only knows the text of a function, so nobody can tell apart what two equal ones did.
		if (script.functions.filter(({ textHash }) => textHash === fn.textHash).length > 1) continue;
		const program = programs.get(hash) ?? parse(source.content, script.kind);
		if (!program) continue;
		programs.set(hash, program);

		// The function can also run for other reasons, and those calls say nothing about this finding.
		const callers = callersOf(finding, sources);
		const callsOf = (runs: ObservedCall[][]): ObservedCall[][] =>
			runs.map((run) => run.filter((call) => call.fn === fn.textHash && isCalledThrough(callers, call.callers)));
		const observed = { a: callsOf(calls.a), b: callsOf(calls.b) };
		for (const side of ['a', 'b'] as const) {
			const target = targetOf(finding, side, sources);
			if (!target) continue;
			const other = side === 'a' ? 'b' : 'a';
			const found = findReason({ fn, program, target }, observed[side], observed[other]);
			if (!found) continue;

			const { start, end } = found;
			const { original: _, ...location } = { ...finding.in.fn.location, ...source.positionAt(start) };
			const original = sources.originalPosition(location);
			const what = {
				expression: source.content.slice(start, end),
				location: { ...location, ...(original && { original }) },
			};
			if (found.kind === 'callee') {
				const { alternatives } = found;
				const [first, ...others] = alternatives;
				const instead = first && 'location' in first && others.length === 0 ? { instead: first } : {};
				finding.reason = { kind: 'callee', ...what, missingIn: other, ...instead, alternatives };
				break;
			}
			const values = { a: found.withTarget, b: found.withoutTarget };
			if (side === 'b') [values.a, values.b] = [values.b, values.a];
			const [a, b] = [unique(values.a.map(normalize.a)), unique(values.b.map(normalize.b))];
			// Without the address of the version, the values can be the same.
			if (a.some((value) => b.includes(value))) continue;
			finding.reason = { kind: 'condition', ...what, a: a.slice(0, MAX_VALUES), b: b.slice(0, MAX_VALUES) };
			for (const value of finding.values ?? []) {
				if (value.location.script !== hash) continue;
				const offset = source.offsetAt(value.location.line, value.location.column);
				if (leadsTo(program, fn, offset, found)) value.leadsToReason = true;
			}
			break;
		}
	}
}

/** The text hashes of the functions that lead to a finding, innermost first, up to the last callback. */
function callersOf({ path }: Finding, sources: RecordedSources): string[] {
	const callers: string[] = [];
	// If the function schedules a callback, that's the first step.
	const start = path.findIndex(({ type }) => type === 'call') + 1;
	for (const step of path.slice(start, start + MAX_CALLERS)) {
		const record = step.type === 'call' ? sources.record(step.fn) : undefined;
		if (!record) break;
		callers.push(record.textHash);
	}
	return callers;
}

/** Whether these functions are on the stack in this order. Others can be between them, because the comparison hides some. */
function isCalledThrough(callers: readonly string[], stack: readonly string[]): boolean {
	let index = 0;
	for (const fn of stack) if (fn === callers[index]) index++;
	return index === callers.length;
}

/** What only this version does in the finding. */
function targetOf(finding: Finding, side: 'a' | 'b', sources: RecordedSources): Target | undefined {
	const { kind, path } = finding;
	if ((kind === 'missing' && side === 'b') || (kind === 'extra' && side === 'a')) return undefined;
	const [first] = path;
	const scheduled = kind === 'replaced' || first?.type !== 'async' ? finding.scheduledAs?.[side] : first.cause;
	if (scheduled !== undefined) return { scheduled };
	const record = finding[side] && sources.record(finding[side]);
	return record && { textHash: record.textHash };
}

function parse(source: string, kind: ScriptKind): Node | undefined {
	try {
		return parseWithMeriyah(source, kind);
	} catch {
		// Without a reason, the report is still useful.
		return undefined;
	}
}

/** Removes what differs between the versions although it means the same. */
function createNormalizer(url: string, toOriginalValue: (value: string) => string): (value: string) => string {
	const withoutAddress = withoutOrigin(url);
	const known = new Map<string, string>();
	return (value) => {
		const normalized = known.get(value) ?? toOriginalValue(withoutAddress(value));
		known.set(value, normalized);
		return normalized;
	};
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
	return unique(runs.flatMap((run) => [...run]));
}

function unique(values: readonly string[]): string[] {
	return [...new Set(values)];
}

function isInside(inner: ObservedExpression, outer: ObservedExpression): boolean {
	return outer.start <= inner.start && inner.end <= outer.end;
}

/** The values that only this version has. Without any, the ones that both have, because the others vary between runs. */
function valuesToShow(different: string[], all: string[], others: string[]): string[] {
	const shared = all.filter((value) => others.includes(value));
	return [different, shared, all].find((values) => values.length > 0)!;
}
