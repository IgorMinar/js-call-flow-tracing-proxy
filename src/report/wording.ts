/**
 * The sentences that the text and HTML reports share. They are for a developer who has never seen this tool, so they
 * talk about the two versions, and about calls, callbacks and errors, and not about trees or registrations.
 */
import type {
	CallReason,
	CountRange,
	DiffReport,
	Finding,
	FindingKind,
	FunctionRef,
	PathStep,
	RepeatDifference,
	UnrecordedFunction,
	ValueDifference,
} from '../diff/types.ts';
import type { Place } from './report-view.ts';
import { TOP_LEVEL } from './source-maps.ts';

/** A version in a sentence. Users can choose their names. */
export interface Version {
	readonly version: 'a' | 'b';
}

/** A sentence that mentions functions, versions and places. Each report decides how it shows them. */
export type Phrase = readonly PhrasePart[];
type PhrasePart = string | FunctionRef | Version | Place | Code;

/** An expression or a value from the application. It can have any characters. */
export interface Code {
	readonly code: string;
}

const A: Version = { version: 'a' };
const B: Version = { version: 'b' };
const VERSIONS = { a: A, b: B };

/** The verdict in one sentence. */
export function headline(report: DiffReport): Phrase {
	const [first] = report.findings;
	switch (report.verdict) {
		case 'equivalent': {
			const exceptions = [
				...(report.reorderings.length > 0 ? ['some of them in a different order'] : []),
				...(report.repeats.length > 0 ? ['some of them more often in one version'] : []),
			];
			const exception = exceptions.length > 0 ? `, but ${exceptions.join(', and ')}` : '';
			return phrase`${A} and ${B} made the same calls${exception}.`;
		}
		case 'inconclusive':
			// The first note is the most important reason.
			return [["These recordings don't give a clear answer yet.", ...report.notes.slice(0, 1)].join(' ')];
		case 'diverged':
			if (!first) return phrase`${A} and ${B} ran differently.`;
			return phrase`${A} and ${B} executions start to diverge ${scopeOf(first)}: ${difference(first)}.`;
	}
}

/** What the verdict is based on, in one or two sentences. */
export function verdictDetails(report: DiffReport): Phrase {
	const { a, b, reorderings, repeats, noise } = report;
	const sentences: string[] = [];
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
	const others = sentences.map((sentence) => ` ${sentence}`).join('');
	const compared = phrase`${count(a.recordings, 'recording')} of ${A} with ${b.recordings.toLocaleString('en-US')} of ${B}`;
	const found = findingCounts(report);
	return found ? phrase`Comparing ${compared} found ${found}.${others}` : phrase`Compared ${compared}.${others}`;
}

/** For example "11 more differences: 4 likely bugs, 2 likely not bugs, and 5 likely side effects". */
function findingCounts({ verdict, findings }: DiffReport): string | undefined {
	if (verdict === 'inconclusive') {
		return findings.length > 0 ? `${count(findings.length, 'difference')} without enough evidence` : undefined;
	}
	const [first, ...others] = findings;
	if (!first) return undefined;
	const doubt = first.doubt ? ', and it is likely not a bug' : '';
	if (others.length === 0) return `only this difference${doubt}`;
	const effects = others.filter(({ consequenceOf }) => consequenceOf !== undefined).length;
	const doubtful = others.filter((finding) => finding.doubt && finding.consequenceOf === undefined).length;
	const bugs = others.length - effects - doubtful;
	const groups = [
		...(bugs > 0 ? [count(bugs, 'likely bug')] : []),
		...(doubtful > 0
			? [doubtful === 1 ? '1 likely not a bug' : `${doubtful.toLocaleString('en-US')} likely not bugs`]
			: []),
		...(effects > 0 ? [count(effects, 'likely side effect')] : []),
	];
	const list = new Intl.ListFormat('en-US').format(groups);
	return `${others.length.toLocaleString('en-US')} more ${others.length === 1 ? 'difference' : 'differences'}: ${list}`;
}

/** What a finding says, as a sentence without a period. */
export function describeFinding(finding: Finding): Phrase {
	return phrase`${scopeOf(finding)}, ${difference(finding)}`;
}

/**
 * Where a finding is true, for example "in `render`". The same code can run several times, and then the other version
 * often does the same in another run of it. So this must not sound like it's about all of them.
 */
export function scopeOf(finding: Finding): Phrase {
	const { in: place, scope } = finding;
	if (!scope || isMoreOften(finding)) return phrase`in ${placeName(place)}`;
	const isFunction = place.type === 'call' && place.fn.name !== TOP_LEVEL;
	return phrase`${scope === 'some-calls' && isFunction ? 'in some calls of' : 'at some point in'} ${placeName(place)}`;
}

/** Whether both versions make the call at the place of a finding, but one of them always makes it more often. */
function isMoreOften({ kind, scope, counts }: Finding): boolean {
	if (scope !== 'some-point' || !counts) return false;
	const { a, b } = counts;
	return (kind === 'missing' && a[0] > b[1]) || (kind === 'extra' && b[0] > a[1]);
}

/** What is different at the place of a finding, as part of a sentence. */
function difference(finding: Finding): Phrase {
	const { kind, side, a, b, after, counts } = finding;
	const fn = a ?? b;
	switch (kind) {
		case 'missing':
			if (!a) return phrase`${A} does something that ${B} doesn't`;
			return isMoreOften(finding)
				? phrase`${A} ${verb(a)} ${a} more often than ${B}`
				: phrase`only ${A} ${verb(a)} ${a}`;
		case 'extra':
			if (!b) return phrase`${B} does something that ${A} doesn't`;
			return isMoreOften(finding)
				? phrase`${B} ${verb(b)} ${b} more often than ${A}`
				: phrase`only ${B} ${verb(b)} ${b}`;
		case 'replaced': {
			if (!a || !b) return phrase`${A} and ${B} continue in different ways`;
			const { a: actionA, b: actionB } = actions(finding, a, b);
			return phrase`${A} ${actionA}, but ${B} ${actionB}`;
		}
		case 'count':
			return fn && counts
				? phrase`${A} ${verb(fn)} ${fn} ${times(counts.a)}, but ${B} ${times(counts.b)}`
				: ['one version makes a call more often'];
		case 'order':
			return a && b
				? phrase`${A} ${verb(a)} ${a} before ${b}, but ${B} ${b} before ${a}`
				: ['the order of two calls is different'];
		case 'await':
			return phrase`only ${finding.waitsIn === 'b' ? B : A} waits for a promise before it ${continuation(fn)}`;
		case 'outcome': {
			const thrower = throwerOf(finding);
			if (thrower) return phrase`only ${VERSIONS[side]} catches an error from ${thrower}`;
			const catches = phrase`only ${VERSIONS[side]} catches an error`;
			return after ? phrase`${catches}, right after calling ${after}` : catches;
		}
		case 'value':
			return fn ? phrase`${fn} returns different values` : ['a call returns different values'];
		case 'not-fired':
			return fn
				? phrase`${A} and ${B} both schedule ${fn}, but it runs ${onlyIn(a, b)}`
				: phrase`${A} and ${B} both schedule a callback, but it runs ${onlyIn(a, b)}`;
		case 'canceled':
			return phrase`only ${VERSIONS[side]} ${cancelVerb(finding)}s ${canceledCallback(finding)}`;
		case 'nested': {
			const [version, other] = side === 'a' ? [A, B] : [B, A];
			return phrase`${version} runs ${listener(finding)} during the call, but ${other} runs it on its own`;
		}
	}
}

/** The function of a `nested` finding, for example "the load listener `showPage`". */
function listener({ a, b, scheduledAs }: Finding): Phrase {
	const cause = scheduledAs?.a ?? scheduledAs?.b;
	const fn = a ?? b;
	return [`the ${cause ? describeCause(cause) : 'listener'}`, ...(fn ? [' ', fn] : [])];
}

/** What the values are that `--explain` found, and which ones are missing. */
export function describeValues(values: readonly ValueDifference[]): string {
	const inLoop = values.filter(({ steps }) => steps).length;
	if (inLoop === values.length) return 'These expressions differ in the steps of a loop, in one call of the function.';
	return (
		'These are from all calls of the function that the expression is in, not only from the call above. ' +
		"Values that both versions have are left out, and so are the ones that aren't in every recording." +
		(inLoop > 0 ? ' The steps of a loop are from one call.' : '')
	);
}

/**
 * How often each version does what a finding is about, wherever in the function it is. The recordings don't always know
 * which callback was canceled or where an error came from, so these are counted together.
 */
export function describeCounts(finding: Finding): Phrase | undefined {
	const { kind, counts } = finding;
	if (!counts) return undefined;
	const numbers = phrase`${times(counts.a)} in ${A}, ${times(counts.b)} in ${B}`;
	if (kind === 'outcome') return phrase`${numbers}, counting all errors`;
	return kind === 'canceled' ? phrase`${numbers}, counting all ${callbackName(finding)}s` : numbers;
}

/** What both versions do with the functions of a `replaced` finding. */
function actions({ scheduledAs }: Finding, a: FunctionRef, b: FunctionRef): { a: Phrase; b: Phrase } {
	const isSame = isSameFunction(a, b);
	const act = (fn: FunctionRef, cause: string | undefined): Phrase => {
		if (cause) {
			return phrase`${cause.startsWith('on:') ? 'adds' : 'schedules'} ${fn} as ${withArticle(describeCause(cause))}`;
		}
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

function displayName({ name, location }: FunctionRef): string {
	return location.original?.name ?? name;
}

function isSameFunction(x: FunctionRef | undefined, y: FunctionRef | undefined): boolean {
	if (!x || !y) return false;
	const [place, other] = [x.location, y.location];
	return place.script === other.script && place.line === other.line && place.column === other.column;
}

/** For example "the keydown listener `onKey`", or "a keydown listener" if nobody knows its function. */
function canceledCallback(finding: Finding): Phrase {
	const fn = finding.a ?? finding.b;
	return fn ? phrase`the ${callbackName(finding)} ${fn}` : [withArticle(callbackName(finding))];
}

/** What a canceled callback waits for, for example `setTimeout callback`. */
function callbackName({ path }: Finding): string {
	const [first] = path;
	return first?.type === 'async' ? describeCause(first.cause) : 'callback';
}

/** Why a listener never ran, as a sentence without a period. */
export function describeTooLate({ tooLate }: Finding): Phrase | undefined {
	if (!tooLate) return undefined;
	return phrase`in ${VERSIONS[tooLate.in]}, \`${tooLate.event}\` had already happened when the listener was added`;
}

/**
 * Why only one version makes the call of a finding, as a sentence without a period.
 *
 * @param placeOf Where something is, in the words of the report.
 */
export function describeReason({ reason }: Finding, placeOf: (fn: FunctionRef) => Place): Phrase | undefined {
	if (!reason) return undefined;
	const expression = expressionOf(reason);
	const place = placeOf({ name: reason.expression, location: reason.location });
	if (reason.kind === 'condition') {
		return phrase`decided by ${expression} (${place}): ${valuesOf(reason.a)} in ${A}, ${valuesOf(reason.b)} in ${B}`;
	}
	const { missingIn, alternatives } = reason;
	const what = alternatives.length > 1 ? 'one of several others' : 'another function';
	return phrase`both versions get to the call of ${expression} (${place}), but in ${VERSIONS[missingIn]}, it runs ${what}: ${describeAlternatives(alternatives, placeOf)}`;
}

/** How many functions to name. */
const MAX_ALTERNATIVES = 3;

/** The functions that run instead, for example "`patched` or the browser's `push`". */
function describeAlternatives(
	alternatives: readonly (FunctionRef | UnrecordedFunction)[],
	placeOf?: (fn: FunctionRef) => Place,
): Phrase {
	const names = alternatives.slice(0, MAX_ALTERNATIVES).map((fn): Phrase => {
		if (!('location' in fn)) return describeUnrecorded(fn);
		return placeOf ? phrase`${fn} (${placeOf(fn)})` : [fn];
	});
	const more = alternatives.length - names.length;
	if (more > 0) names.push([`${more} more`]);
	return names.flatMap((name, i) => {
		if (i === 0) return name;
		return [i < names.length - 1 ? ', ' : ' or ', ...name];
	});
}

/** For example "the browser's `addEventListener` of another frame". */
function describeUnrecorded({ from, name, ofAnotherFrame }: UnrecordedFunction): Phrase {
	switch (from) {
		case 'browser':
			return phrase`the browser's ${{ code: name }}${ofAnotherFrame ? ' of another frame' : ''}`;
		case 'script':
			return phrase`${name ? { code: name } : 'a function without a name'} from a script that isn't recorded`;
		case 'unknown':
			return ['a function of unknown origin, such as a proxy'];
	}
}

function expressionOf({ expression }: CallReason): Code {
	return { code: expression.replaceAll(/\s+/g, ' ') };
}

/** The values of a condition. */
function valuesOf(values: readonly string[]): Phrase {
	const [first = '', ...others] = values;
	if (others.length === 0) return [{ code: first }];
	return phrase`one of several values (${[{ code: first }, ...others.flatMap((code) => [', ', { code }])]})`;
}

/** Why a finding is likely not a bug. */
export function describeDoubt({ doubt }: Finding): Phrase | undefined {
	switch (doubt) {
		case 'extra-code':
			return phrase`only ${B} loads this script, so it can be a part of what ${B} adds on purpose`;
		case 'timing':
			return [
				"it doesn't happen when the user waits before each step, so it's a race that a fast user can still cause",
			];
		case undefined:
			return undefined;
	}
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
	return phrase`${placeName(place)} ${verb(fn)} ${fn} ${times(a)} in ${A}, and ${times(b)} in ${B}`;
}

/** What each version does where `scopeOf()` says, for a side by side view. Both start with a verb. */
export function sides(finding: Finding): { a: Phrase; b: Phrase } {
	const { kind, side, a, b, counts, reason } = finding;
	const calls = (fn: FunctionRef | undefined, other: FunctionRef | undefined): Phrase => {
		const called = fn ?? other;
		if (!called) return ['does something else'];
		if (isMoreOften(finding)) return phrase`${verb(called)} ${called} ${fn ? 'more' : 'less'} often`;
		// The version gets to the call as well, so "doesn't call" would sound like a condition that differs.
		if (!fn && reason?.kind === 'callee') {
			const { instead, alternatives } = reason;
			return instead && displayName(instead) === displayName(called)
				? phrase`calls another ${instead}`
				: phrase`calls ${describeAlternatives(alternatives)} instead`;
		}
		return fn ? phrase`${verb(fn)} ${fn}` : phrase`doesn't ${verb(called).slice(0, -1)} ${called}`;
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
			return side === 'a' ? { a: catches, b: succeeds } : { a: succeeds, b: catches };
		}
		case 'canceled': {
			const cancels = phrase`${cancelVerb(finding)}s ${canceledCallback(finding)}`;
			const keeps = phrase`doesn't ${cancelVerb(finding)} ${canceledCallback(finding)}`;
			return side === 'a' ? { a: cancels, b: keeps } : { a: keeps, b: cancels };
		}
		case 'value':
			return { a: phrase`gets one value from ${fn}`, b: phrase`gets another value from ${fn}` };
		case 'not-fired': {
			const runs = phrase`schedules ${fn}, and runs it`;
			const waits = phrase`schedules ${fn}, but doesn't run it`;
			return a ? { a: runs, b: waits } : { a: waits, b: runs };
		}
		case 'nested': {
			const inside = phrase`runs ${listener(finding)} during this call`;
			const alone = phrase`runs ${listener(finding)} on its own`;
			return side === 'a' ? { a: inside, b: alone } : { a: alone, b: inside };
		}
	}
}

/** The kinds of findings, as choices in a filter. */
export const KIND_LABELS: Record<FindingKind, Phrase> = {
	missing: phrase`Additional calls in ${A}`,
	extra: phrase`Additional calls in ${B}`,
	replaced: ['Different calls'],
	count: ['Calls that one version makes more often'],
	order: ['Calls in another order'],
	await: ['Waiting for a promise'],
	outcome: ['Caught errors'],
	value: ['Different return values'],
	'not-fired': ["Callbacks that didn't run"],
	canceled: ['Canceled callbacks'],
	nested: ['Listeners that run during a call'],
};

/** What `nextStep()` needs to know about the source code. */
export interface NextStepSources {
	/** Where to look, as part of a sentence. */
	line: Phrase;
	/** How to hide the script that only one version loads. */
	hidingPattern: string | undefined;
	/** Where something is, in the words of the report. */
	placeOf: (fn: FunctionRef) => Place;
}

/** What to do about a finding, as a full sentence. */
export function nextStep(finding: Finding, { line, hidingPattern, placeOf }: NextStepSources): Phrase {
	const { kind, side, a, b, scope, counts, consequenceOf, reason } = finding;
	if (consequenceOf !== undefined) {
		return [`Look at #${consequenceOf + 1} first. This difference is likely a side effect of it.`];
	}
	if (reason?.kind === 'callee') {
		const { missingIn, alternatives } = reason;
		const isOfAnotherFrame = alternatives.some((fn) => 'ofAnotherFrame' in fn);
		const frameNote = isOfAnotherFrame ? ' Each frame has its own functions of the browser.' : '';
		// It often has the same name, because an assignment gives an anonymous function its name.
		return phrase`Find out why ${expressionOf(reason)} is another function in ${VERSIONS[missingIn]}. There, it's ${describeAlternatives(alternatives, placeOf)}.${frameNote}`;
	}
	const start = finding.values?.find(({ startsHere, leadsToReason }) => startsHere && (!reason || leadsToReason));
	if (reason && !start) {
		return phrase`Find out why ${expressionOf(reason)} is ${valuesOf(reason.a)} in ${A}, but ${valuesOf(reason.b)} in ${B}. It decides about this call.`;
	}
	if (start) {
		const text = start.expression.replaceAll(/\s+/g, ' ');
		const [step] = start.steps ?? [];
		const inLoop = step ? `, in step ${step.from} of the loop,` : '';
		const [valueA, valueB] = step
			? [step.a ?? 'not reached', step.b ?? 'not reached']
			: [joined(start.a), joined(start.b)];
		const test = start.test === undefined ? '' : ' The test is a start for a small reproduction.';
		if (start.shared && !step) {
			const [own, other] = start.shared === 'a' ? [B, A] : [A, B];
			const values = start.shared === 'a' ? valueB : valueA;
			return phrase`Find out why \`${text}\` is ${values} in ${own}, but never in ${other}. What it is computed from is the same.${test}`;
		}
		return phrase`Find out why${inLoop} \`${text}\` is ${valueA} in ${A}, but ${valueB} in ${B}. What it is computed from is the same.${test}`;
	}
	const fn = a ?? b;
	const { tooLate } = finding;
	if (tooLate) {
		const version = VERSIONS[tooLate.in];
		return phrase`Open ${line}, and find out why ${version} adds ${fn ?? 'the listener'} so late, or why \`${tooLate.event}\` happens so early there.`;
	}
	const sometimes = scope ? `, ${scope === 'some-calls' ? 'in some calls' : 'at some point'},` : '';
	switch (kind) {
		case 'missing':
		case 'extra': {
			const other = kind === 'missing' ? B : A;
			if (fn?.name === TOP_LEVEL && finding.in.type === 'root') {
				if (scope) return phrase`Find out why${sometimes} ${other} doesn't run this script.`;
				const advice = `If it only belongs to the framework that you are testing, hide it with --transparent ${hidingPattern}`;
				return phrase`Find out why ${other} doesn't load this script.${hidingPattern ? ` ${advice}` : ''}`;
			}
			if (!fn) return phrase`Open ${line}, and find out why ${other} doesn't get there.`;
			if (isMoreOften(finding)) return phrase`Open ${line}, and find out why ${other} calls ${fn} less often.`;
			return phrase`Open ${line}, and find out why${sometimes} ${other} doesn't call ${fn} there.`;
		}
		case 'replaced':
			if (isSameFunction(a, b)) return phrase`Open ${line}, and find out what decides how ${a!} is called.`;
			return a && b
				? phrase`Open ${line}, and find out what decides between ${a} and ${b}.`
				: phrase`Open ${line}, and find out why ${A} and ${B} continue differently from there.`;
		case 'count': {
			const more = counts && counts.a[0] > counts.b[1] ? A : B;
			return phrase`Open ${line}, and find out why ${more} calls ${fn ?? 'the function'} more often.`;
		}
		case 'order':
			return phrase`Open ${line}, and find out what changes the order of ${a ?? 'one call'} and ${b ?? 'the other'}.`;
		case 'await':
			return phrase`Open ${line}, and look for a missing or additional await before the call of ${fn ?? 'the function'}.`;
		case 'outcome':
			if (finding.error !== undefined)
				return phrase`Open ${line}, and find out why${sometimes} the error only happens in ${VERSIONS[side]}.`;
			return phrase`Turn on "Pause on caught exceptions" in the browser\'s debugger, and see which error ${placeName(finding.in)} catches.`;
		case 'canceled':
			return phrase`Open ${line}, and find out why${sometimes} only ${VERSIONS[side]} ${cancelVerb(finding)}s the ${callbackName(finding)}${fn ? [' ', fn] : ''}.`;
		case 'value':
			return phrase`Set a breakpoint where ${fn ?? 'the function'} returns, and compare the values and what they were computed from.`;
		case 'not-fired':
			return phrase`Open ${line}, and find out why ${fn ?? 'the callback'} didn\'t run everywhere: it may have been canceled, its event may never have happened, or the recording ended first.`;
		case 'nested': {
			const event = (finding.scheduledAs?.a ?? finding.scheduledAs?.b)?.replace('on:', '') ?? 'same';
			return phrase`Open ${line}, and find out why${sometimes} the ${event} event happens there only in ${VERSIONS[side]}.`;
		}
	}
}

/** A script isn't called, it runs. */
function verb(fn: FunctionRef): 'calls' | 'runs' {
	return fn.name === TOP_LEVEL ? 'runs' : 'calls';
}

function onlyIn(a: FunctionRef | undefined, b: FunctionRef | undefined): Phrase {
	if (a && !b) return phrase`only in ${A}`;
	if (b && !a) return phrase`only in ${B}`;
	return ['in only one of them'];
}

/** Where something happens, as part of a sentence: a function, a callback or a script. */
export function placeName(step: PathStep): FunctionRef | string {
	switch (step.type) {
		case 'call':
			return step.fn;
		case 'async':
			return withArticle(describeCause(step.cause));
		case 'root':
			return step.label;
		case 'left-out':
			return leftOut(step.count);
	}
}

/** For steps in the middle of a long path. */
export function leftOut(steps: number): string {
	return `(${count(steps, 'step')} left out)`;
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

function withArticle(noun: string): string {
	return `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
}

/** `1 call`, `2 calls`, `12,345 calls`. */
export function count(number: number, noun: string): string {
	return `${number.toLocaleString('en-US')} ${noun}${number === 1 ? '' : 's'}`;
}

/** Several values of an expression, in the text of a sentence. */
export function joined(values: readonly string[]): string {
	return values.length === 1 ? values[0]! : `one of several values (${values.join(', ')})`;
}

export function phrase(strings: TemplateStringsArray, ...values: (PhrasePart | Phrase)[]): Phrase {
	const result: PhrasePart[] = [];
	for (const [index, text] of strings.entries()) {
		const value = values[index] ?? '';
		for (const part of [text, ...(isPhrase(value) ? value : [value])]) {
			const last = result.at(-1);
			// One string for text that belongs together, such as a name in backticks.
			if (typeof part === 'string' && typeof last === 'string') result[result.length - 1] = last + part;
			else result.push(part);
		}
	}
	return result;
}

export function isVersion(part: PhrasePart): part is Version {
	return typeof part === 'object' && 'version' in part;
}

export function isCode(part: PhrasePart): part is Code {
	return typeof part === 'object' && 'code' in part;
}

export function isPlace(part: PhrasePart): part is Place {
	return typeof part === 'object' && 'file' in part;
}

function isPhrase(value: PhrasePart | Phrase): value is Phrase {
	return Array.isArray(value);
}
