/**
 * The sentences that the text and HTML reports share. They are for a developer who has never seen this tool, so they
 * talk about A and B, and about calls, callbacks and errors, and not about trees or registrations.
 */
import type {
	CountRange,
	DiffReport,
	Finding,
	FindingKind,
	FunctionRef,
	PathStep,
	RepeatDifference,
} from '../diff/types.ts';
import { TOP_LEVEL } from './source-maps.ts';

/** A sentence that mentions functions. Each report decides how it shows their names. */
export type Phrase = readonly (string | FunctionRef)[];

/** The verdict in one sentence. */
export function headline(report: DiffReport): Phrase {
	const [first] = report.findings;
	switch (report.verdict) {
		case 'equivalent': {
			const exceptions = [
				...(report.reorderings.length > 0 ? ['some of them in a different order'] : []),
				...(report.repeats.length > 0 ? ['some of them more often in one version'] : []),
			];
			return [['A and B made the same calls', exceptions.join(', and ')].filter(Boolean).join(', but ') + '.'];
		}
		case 'inconclusive':
			// The first note is the most important reason.
			return [["These recordings don't give a clear answer yet.", ...report.notes.slice(0, 1)].join(' ')];
		case 'diverged':
			if (!first) return ['A and B ran differently.'];
			// These already say where it is.
			if (first.kind === 'outcome' || first.kind === 'nested') return phrase`A and B diverge: ${difference(first)}.`;
			return phrase`A and B diverge in ${placeName(first.in)}: ${difference(first)}.`;
	}
}

/** What the verdict is based on, in one or two sentences. */
export function verdictDetails(report: DiffReport): string {
	const { a, b, findings, reorderings, repeats, noise } = report;
	const recordings = `${count(a.recordings, 'recording')} of A and ${b.recordings} of B`;
	const sentences = [
		findings.length > 0 ? `Found ${count(findings.length, 'difference')} in ${recordings}.` : `Compared ${recordings}.`,
	];
	const results = findings.filter(({ consequenceOf }) => consequenceOf !== undefined).length;
	if (results > 0) {
		sentences.push(
			results === 1
				? '1 of them is probably a result of another one.'
				: `${results} of them are probably results of others.`,
		);
	}
	if (reorderings.length > 0) {
		sentences.push(`${count(reorderings.length, 'part')} of the code ran in a different order.`);
	}
	if (repeats.length > 0) {
		sentences.push(`${count(repeats.length, 'call')} always happened more often in one of the versions.`);
	}
	if (noise.length > 0) {
		sentences.push(
			`Ignored ${count(noise.length, 'difference')} that can be noise, because recordings of the same version also differ there or in other repeated code.`,
		);
	}
	const warnings = new Set([...a.warnings, ...b.warnings]).size;
	if (report.verdict === 'equivalent' && warnings > 0) {
		sentences.push(`${warnings === 1 ? 'A warning says' : `${warnings} warnings say`} what the recordings may miss.`);
	}
	return sentences.join(' ');
}

/** What is different, as part of a sentence. */
export function difference(finding: Finding): Phrase {
	const { kind, a, b, after, counts } = finding;
	const fn = a ?? b;
	switch (kind) {
		case 'missing':
			if (a && isRepeat(finding)) return phrase`${inSomeRuns(finding)}A ${verb(a)} ${a} more often than B`;
			return a ? phrase`${inSomeRuns(finding)}only A ${verb(a)} ${a}` : ["A does something that B doesn't"];
		case 'extra':
			if (b && isRepeat(finding)) return phrase`${inSomeRuns(finding)}B ${verb(b)} ${b} more often than A`;
			return b ? phrase`${inSomeRuns(finding)}only B ${verb(b)} ${b}` : ["B does something that A doesn't"];
		case 'replaced': {
			if (!a || !b) return ['A and B continue in different ways'];
			const { a: actionA, b: actionB } = actions(finding, a, b);
			return phrase`A ${actionA}, but B ${actionB}`;
		}
		case 'count':
			return fn && counts
				? phrase`A ${verb(fn)} ${fn} ${times(counts.a)}, but B ${times(counts.b)}`
				: ['one version makes a call more often'];
		case 'order':
			return a && b
				? phrase`A ${verb(a)} ${a} before ${b}, but B ${b} before ${a}`
				: ['the order of two calls is different'];
		case 'await':
			return phrase`only ${finding.waitsIn === 'b' ? 'B' : 'A'} waits for a promise before it ${continuation(fn)}`;
		case 'outcome': {
			const place = placeName(finding.in);
			const thrower = throwerOf(finding);
			if (thrower) return phrase`${place} catches an error from ${thrower} ${onlyIn(a, b)}`;
			const catches = phrase`${place} catches an error ${onlyIn(a, b)}`;
			return after ? phrase`${catches}, right after it called ${after}` : catches;
		}
		case 'value':
			return fn ? phrase`${fn} returns different values` : ['a call returns different values'];
		case 'not-fired':
			return fn
				? phrase`A and B both schedule ${fn}, but it runs ${onlyIn(a, b)}`
				: [`A and B both schedule a callback, but it runs ${onlyIn(a, b)}`];
		case 'canceled': {
			const side = a && !b ? 'A' : b && !a ? 'B' : 'one version';
			return [`only ${side} ${cancelVerb(finding)}s a ${callbackName(finding)}`];
		}
		case 'nested': {
			const [version, other] = finding.side === 'a' ? ['A', 'B'] : ['B', 'A'];
			return phrase`${version} runs ${listener(finding)} inside of ${placeName(finding.in)}, but ${other} runs it on its own`;
		}
	}
}

/** The function of a `nested` finding, for example "the load listener `showPage`". */
function listener({ a, b, scheduledAs }: Finding): Phrase {
	const cause = scheduledAs?.a ?? scheduledAs?.b;
	const fn = a ?? b;
	return [`the ${cause ? describeCause(cause) : 'listener'}`, ...(fn ? [' ', fn] : [])];
}

/** Whether both versions make the call, but one of them once more in a row, for example in a loop. */
function isRepeat({ kind, after, a, b }: Finding): boolean {
	return (kind === 'missing' || kind === 'extra') && isSameFunction(after, a ?? b);
}

/**
 * The same code can run several times, for example in a loop. If a finding is only about some of these runs, the numbers of
 * all runs don't confirm it: both versions make the call, or the other version even makes more of them.
 */
function inSomeRuns(finding: Finding): string {
	if (!finding.counts) return '';
	const { a, b } = finding.counts;
	const [more, less] = finding.kind === 'missing' ? [a, b] : [b, a];
	const isInAllRuns = isRepeat(finding) ? more[0] > less[1] : less[1] === 0;
	return isInAllRuns ? '' : 'in some runs, ';
}

/** What both versions do with the functions of a `replaced` finding. */
function actions({ scheduledAs }: Finding, a: FunctionRef, b: FunctionRef): { a: Phrase; b: Phrase } {
	const isSame = isSameFunction(a, b);
	const act = (fn: FunctionRef, cause: string | undefined): Phrase => {
		if (cause) return phrase`${cause.startsWith('on:') ? 'adds' : 'schedules'} ${fn} as a ${describeCause(cause)}`;
		return phrase`${verb(fn)} ${fn}${isSame ? ' directly' : ''}`;
	};
	return { a: act(a, scheduledAs?.a), b: act(b, scheduledAs?.b) };
}

/** The first error that a finding probably led to, and the index of the finding about it. */
export function errorAfter(
	findings: readonly Finding[],
	index: number,
): { finding: number; error: string } | undefined {
	const finding = findings.findIndex(({ consequenceOf, error }) => consequenceOf === index && error !== undefined);
	return finding === -1 ? undefined : { finding, error: findings[finding]!.error! };
}

/** The function that an error came from, if it isn't the one that caught it. */
function throwerOf({ in: place, a, b }: Finding): FunctionRef | undefined {
	const thrower = a ?? b;
	return place.type === 'call' && isSameFunction(place.fn, thrower) ? undefined : thrower;
}

function isSameFunction(x: FunctionRef | undefined, y: FunctionRef | undefined): boolean {
	if (!x || !y) return false;
	const [place, other] = [x.location, y.location];
	return place.script === other.script && place.line === other.line && place.column === other.column;
}

/** The callback that nobody knows the function of, for example `setTimeout callback`. */
function callbackName({ path }: Finding): string {
	const [first] = path;
	return first?.type === 'async' ? describeCause(first.cause) : 'callback';
}

/** Listeners are removed, and everything else is canceled. */
function cancelVerb({ path }: Finding): 'cancel' | 'remove' {
	const [first] = path;
	return first?.type === 'async' && first.cause.startsWith('on:') ? 'remove' : 'cancel';
}

function continuation(fn: FunctionRef | undefined): Phrase {
	return fn ? phrase`${verb(fn)} ${fn}` : ['continues'];
}

/** `3 times`, `3 to 5 times`, or `never`. */
export function times([min, max]: CountRange): string {
	if (max === 0) return 'never';
	if (min !== max) return `${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')} times`;
	return min === 1 ? 'once' : `${min.toLocaleString('en-US')} times`;
}

/** What repeats the code around a finding. Undefined if nothing does. */
export function describeLoop({ inLoop, loop }: Finding): string | undefined {
	if (!inLoop) return undefined;
	switch (loop) {
		case 'timer':
			return 'a timer or an animation that runs again and again';
		case 'await':
			return 'a loop around an await';
		default:
			return 'a callback that ran several times, such as an event listener';
	}
}

/** Who makes a call more often, for example "`poll` calls `load` 3 times in A, and 300 times in B". */
export function describeRepeat({ in: place, fn, a, b }: RepeatDifference): Phrase {
	return phrase`${placeName(place)} ${verb(fn)} ${fn} ${times(a)} in A, and ${times(b)} in B`;
}

/** What each version does at the place of a finding, for a side by side view. Both start with a verb. */
export function sides(finding: Finding): { a: Phrase; b: Phrase } {
	const { kind, a, b, counts } = finding;
	const again = isRepeat(finding) ? ' again' : '';
	const sometimes = inSomeRuns(finding) ? ' in some runs' : '';
	const calls = (fn: FunctionRef | undefined, other: FunctionRef | undefined): Phrase => {
		if (fn) return phrase`${verb(fn)} ${fn}${again}`;
		return other ? phrase`doesn't ${verb(other).slice(0, -1)} ${other}${again}${sometimes}` : ['does something else'];
	};
	const fn = a ?? b ?? 'the function';
	switch (kind) {
		case 'missing':
		case 'extra':
			return { a: calls(a, b), b: calls(b, a) };
		case 'replaced':
			return a && b ? actions(finding, a, b) : { a: calls(a, undefined), b: calls(b, undefined) };
		case 'count':
			return {
				a: phrase`calls ${fn} ${counts ? times(counts.a) : ''}`,
				b: phrase`calls ${fn} ${counts ? times(counts.b) : ''}`,
			};
		case 'order': {
			const [first, second] = [a ?? 'one function', b ?? 'another one'];
			return { a: phrase`calls ${first} before ${second}`, b: phrase`calls ${second} before ${first}` };
		}
		case 'await': {
			const waits = phrase`waits for a promise, and then ${continuation(a ?? b)}`;
			const continues = phrase`${continuation(a ?? b)} without waiting`;
			return finding.waitsIn === 'b' ? { a: continues, b: waits } : { a: waits, b: continues };
		}
		case 'outcome': {
			const thrower = throwerOf(finding);
			const catches = thrower ? phrase`catches an error from ${thrower}` : ['catches an error'];
			const succeeds = ["doesn't catch an error"];
			return a ? { a: catches, b: succeeds } : { a: succeeds, b: catches };
		}
		case 'canceled': {
			const cancels = [`${cancelVerb(finding)}s a ${callbackName(finding)}`];
			const keeps = [`doesn't ${cancelVerb(finding)} a ${callbackName(finding)}`];
			return a ? { a: cancels, b: keeps } : { a: keeps, b: cancels };
		}
		case 'value':
			return { a: phrase`gets one value from ${fn}`, b: phrase`gets another value from ${fn}` };
		case 'not-fired': {
			const runs = phrase`schedules ${fn}, and runs it`;
			const waits = phrase`schedules ${fn}, but never runs it`;
			return a ? { a: runs, b: waits } : { a: waits, b: runs };
		}
		case 'nested': {
			const inside = phrase`runs ${listener(finding)} inside of this call`;
			const alone = phrase`runs ${listener(finding)} on its own`;
			return finding.side === 'a' ? { a: inside, b: alone } : { a: alone, b: inside };
		}
	}
}

/** The kinds of findings, as choices in a filter. */
export const KIND_LABELS: Record<FindingKind, string> = {
	missing: 'Calls only in A',
	extra: 'Calls only in B',
	replaced: 'Different calls',
	count: 'Calls that one version makes more often',
	order: 'Calls in another order',
	await: 'Waiting in one version',
	outcome: 'Errors in one version',
	value: 'Different return values',
	'not-fired': 'Callbacks that ran in one version',
	canceled: 'Callbacks that one version cancels',
	nested: 'Listeners that run inside of a call in one version',
};

/**
 * What to do about a finding, as a full sentence. `line` says where to look in the source code, and `hidingPattern` how
 * to hide the script that only one version loads.
 */
export function nextStep(finding: Finding, line: Phrase, hidingPattern: string | undefined): Phrase {
	const { kind, a, b, counts, consequenceOf } = finding;
	if (consequenceOf !== undefined) {
		return [`Look at #${consequenceOf + 1} first. This difference is probably a result of it.`];
	}
	const fn = a ?? b;
	switch (kind) {
		case 'missing':
		case 'extra': {
			const other = kind === 'missing' ? 'B' : 'A';
			if (fn?.name === TOP_LEVEL && finding.in.type === 'root') {
				const advice = `If it only belongs to the framework that you are testing, hide it with --transparent ${hidingPattern}`;
				return [`Find out why ${other} doesn't load this script.${hidingPattern ? ` ${advice}` : ''}`];
			}
			if (fn && isRepeat(finding)) {
				const where = inSomeRuns(finding) ? ' in these runs' : '';
				return phrase`Open ${line}, and find out why ${other} calls ${fn} less often${where}.`;
			}
			return fn
				? phrase`Open ${line}, and find out why ${other} doesn\'t call ${fn} there.`
				: phrase`Open ${line}, and find out why ${other} doesn't get there.`;
		}
		case 'replaced':
			if (isSameFunction(a, b)) return phrase`Open ${line}, and find out what decides how ${a!} is called.`;
			return a && b
				? phrase`Open ${line}, and find out what decides between ${a} and ${b}.`
				: phrase`Open ${line}, and find out why A and B continue differently from there.`;
		case 'count': {
			const more = counts && counts.a[0] > counts.b[1] ? 'A' : 'B';
			return phrase`Open ${line}, and find out why ${more} calls ${fn ?? 'the function'} more often.`;
		}
		case 'order':
			return phrase`Open ${line}, and find out what changes the order of ${a ?? 'one call'} and ${b ?? 'the other'}.`;
		case 'await':
			return phrase`Open ${line}, and look for a missing or additional await before the call of ${fn ?? 'the function'}.`;
		case 'outcome':
			if (finding.error !== undefined)
				return phrase`Open ${line}, and find out why the error only happens in ${a ? 'A' : 'B'}.`;
			return phrase`Turn on "Pause on caught exceptions" in the browser\'s debugger, and see which error ${placeName(finding.in)} catches.`;
		case 'canceled':
			return phrase`Open ${line}, and find out why only ${a ? 'A' : 'B'} ${cancelVerb(finding)}s the ${callbackName(finding)}.`;
		case 'value':
			return phrase`Set a breakpoint where ${fn ?? 'the function'} returns, and compare the values and what they were computed from.`;
		case 'not-fired':
			return phrase`Open ${line}, and find out why ${fn ?? 'the callback'} didn\'t run everywhere: it may have been canceled, its event may never have happened, or the recording ended first.`;
		case 'nested': {
			const event = (finding.scheduledAs?.a ?? finding.scheduledAs?.b)?.replace('on:', '') ?? 'same';
			return phrase`Open ${line}, and find out why the ${event} event happens there only in ${finding.side.toUpperCase()}.`;
		}
	}
}

/** A script isn't called, it runs. */
function verb(fn: FunctionRef): 'calls' | 'runs' {
	return fn.name === TOP_LEVEL ? 'runs' : 'calls';
}

function onlyIn(a: FunctionRef | undefined, b: FunctionRef | undefined): string {
	if (a && !b) return 'only in A';
	if (b && !a) return 'only in B';
	return 'in only one of them';
}

/** Where something happens, as part of a sentence: a function, a callback or a script. */
export function placeName(step: PathStep): FunctionRef | string {
	switch (step.type) {
		case 'call':
			return step.fn;
		case 'async':
			return `a ${describeCause(step.cause)}`;
		case 'root':
			return step.label;
	}
}

const CAUSES: Record<string, string> = {
	script: 'script',
	timeout: 'setTimeout callback',
	interval: 'setInterval callback',
	raf: 'requestAnimationFrame callback',
	idle: 'requestIdleCallback callback',
	microtask: 'queueMicrotask callback',
	// oxlint-disable-next-line unicorn/no-thenable -- It's a string, so this isn't a promise.
	then: 'promise callback',
	'post-task': 'scheduler.postTask callback',
	'mutation-observer': 'MutationObserver callback',
	'resize-observer': 'ResizeObserver callback',
	'intersection-observer': 'IntersectionObserver callback',
	'performance-observer': 'PerformanceObserver callback',
	'view-transition': 'startViewTransition callback',
	unknown: 'callback',
};

/** `timeout` is `setTimeout callback`, and `on:click` is `click listener`. */
export function describeCause(cause: string): string {
	const [, prefix, type] = /^(on|event):(.*)$/s.exec(cause) ?? [];
	if (prefix) return `${type} ${prefix === 'on' ? 'listener' : 'event'}`;
	return Object.hasOwn(CAUSES, cause) ? CAUSES[cause]! : cause;
}

/** `1 call`, `2 calls`, `12,345 calls`. */
export function count(number: number, noun: string): string {
	return `${number.toLocaleString('en-US')} ${noun}${number === 1 ? '' : 's'}`;
}

function phrase(strings: TemplateStringsArray, ...values: (string | FunctionRef | Phrase)[]): Phrase {
	return strings.flatMap((text, index) => {
		const value = values[index];
		if (value === undefined) return [text];
		return isPhrase(value) ? [text, ...value] : [text, value];
	});
}

function isPhrase(value: string | FunctionRef | Phrase): value is Phrase {
	return Array.isArray(value);
}
