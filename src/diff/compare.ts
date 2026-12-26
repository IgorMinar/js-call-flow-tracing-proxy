/** Compares recordings of an application in two modes, such as with and without a framework. */

import { type VersionNames, versionNames } from '../trace/default-label.ts';
import { withoutVersion } from '../trace/names.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';
import { AuthoredPaths } from './authored-paths.ts';
import { isBundlerHelper } from './bundler-helpers.ts';
import { functionOf, type PairDifference } from './call-graph.ts';
import { compareTrees, MANY_RECORDINGS, type ModeStatistics } from './compare-trees.ts';
import { orderByDoubt } from './doubt.ts';
import { createFindings, groupDifferences, type ComparedMode } from './findings.ts';
import { matchFunctions, type FunctionCatalog } from './functions.ts';
import type { PlacedDifference } from './noise.ts';
import { compareScriptOrder } from './script-order.ts';
import { describeError, errorsOnlyIn } from './uncaught-errors.ts';
import type { DiffReport, ModeSummary, PathStep, Reordering, RepeatDifference, Verdict } from './types.ts';

/** Says whether a function belongs to a framework that should be hidden: what it calls moves to its caller. */
export type TransparentRule = (script: ScriptRecord, fn: FunctionRecord, code: RecordedCode) => boolean;

/** What a `TransparentRule` can look up. */
export interface RecordedCode {
	/** Returns the source text of a script by its hash. */
	readSource: (hash: string) => string | undefined;
	/** Returns the path of the file in which the function was written, if a source map or a comment says so. */
	authoredPath: () => string | undefined;
}

export interface CompareOptions {
	/** Functions to hide, for example `webFragments()` from `presets.ts`. */
	transparent?: TransparentRule;
}

/** With fewer recordings of a mode, a difference could just as well be a coincidence. */
export const MIN_RECORDINGS = 3;

/** Nobody reads more than this, and they can take a lot of memory. */
const MAX_FINDINGS = 1000;
const MAX_NOISE_PLACES = 200;
const MAX_REORDERINGS = 200;
const MAX_REPEATS = 100;
const MAX_ERRORS = 3;
/** Above this share of turns without a known cause, a note says that the comparison is less exact. */
const MANY_UNKNOWN_CAUSES = 0.2;

/**
 * Compares recordings of the same scenario in two modes, and reports what the application did differently.
 *
 * Recordings of the same mode are compared too, to learn what changes from run to run. So record each mode at least
 * three times, and better five times.
 *
 * ```ts
 * const report = compareRecordings(withoutFragments, withFragments, { transparent: webFragments() });
 * if (report.verdict === 'diverged') console.log(report.findings[0]);
 * ```
 */
export function compareRecordings(a: Recording[], b: Recording[], options: CompareOptions = {}): DiffReport {
	return compareWithTrees(a, b, options).report;
}

/** One line of a tree. The lines come in the order of the calls, and `depth` says how they nest. */
export interface OutlineLine {
	/** 0 for a script or an event. */
	depth: number;
	step: PathStep;
	/** How many times in a row the call ran, if it's more than once. */
	times?: number;
	/** Marks the first finding. */
	differs?: boolean;
}

export interface Comparison {
	report: DiffReport;
	/**
	 * The causal trees of the most typical recording of each mode, to show what is around the first finding. They are created
	 * while you iterate, and keep the whole recording in memory.
	 */
	trees: { a: Iterable<OutlineLine>; b: Iterable<OutlineLine> };
}

/**
 * The same as `compareRecordings()`, but lists everything that can be a difference, also what a few recordings can't
 * prove. This is for showing that something isn't different anymore.
 */
export function compareThoroughly(a: Recording[], b: Recording[], options: CompareOptions = {}): DiffReport {
	return compareWithTrees(a, b, options, true).report;
}

/** The same as `compareRecordings()`, together with what a detailed report needs to show the surroundings. */
export function compareWithTrees(
	a: Recording[],
	b: Recording[],
	options: CompareOptions = {},
	isThorough: boolean = false,
): Comparison {
	if (a.length === 0 || b.length === 0) throw new Error('A comparison needs at least one recording of each version');
	const notes: string[] = [];
	/** The notes that say why there is no clear answer. */
	const reasons = new Set<string>();
	const weaken = (note: string): void => {
		notes.push(note);
		reasons.add(note);
	};

	const names = versionNames(a[0]!.info, b[0]!.info);
	const usedA = selectRecordings(names.a, a, notes, weaken).toSorted(byStart);
	const usedB = selectRecordings(names.b, b, notes, weaken).toSorted(byStart);
	const all = [...usedA, ...usedB];
	const authoredPaths = new AuthoredPaths(all);
	const hidden = new HiddenFunctions(all, authoredPaths, options.transparent);
	const catalog = matchFunctions([usedA, usedB], (script, fn) => hidden.has(script, fn));
	const values = all.every(({ info }) => info.options.values);
	noteDifferentSettings(usedA, usedB, notes);
	noteSkippedScripts(usedA, usedB, names, notes, weaken);
	const otherOutcomes = [...noteFailedScenarios(usedA, usedB, names, notes), ...noteErrors(usedA, usedB, names, notes)];

	const comparison = compareTrees(usedA, usedB, catalog, {
		values,
		isLibrary: (script, fn) => authoredPaths.isLibrary(script, fn),
		maxNoisePlaces: MAX_NOISE_PLACES,
		isThorough,
	});
	const { typical, noise, real, moved, uncertain, repeats, trees, inLibraries, modes, calls } = comparison;
	if (modes.a.calls === 0 || modes.b.calls === 0) {
		weaken(
			`The recordings of ${modes.a.calls === 0 ? names.a : names.b} have no calls, so there is nothing to compare.`,
		);
	}
	for (const [name, mode] of [[names.a, modes.a] as const, [names.b, modes.b] as const]) {
		if (mode.unknownShare > MANY_UNKNOWN_CAUSES) {
			notes.push(
				`In ${name}, ${Math.round(mode.unknownShare * 100)}% of the callbacks have no known cause. ` +
					`They are compared without the place where they were scheduled.`,
			);
		}
	}

	if (values && calls.repeated > 0) {
		notes.push(
			`The return values of ${calls.repeated} of ${calls.all} different calls were not compared, ` +
				`because they are in callbacks or loops that ran several times.`,
		);
	}

	const groups = groupDifferences(typical.a, typical.b, real);
	if (groups.length > MAX_FINDINGS) {
		notes.push(`Only the first ${MAX_FINDINGS} of ${groups.length} differences are listed.`);
	}
	if (inLibraries > 0) {
		notes.push(
			`${inLibraries} ${inLibraries === 1 ? 'difference' : 'differences'} between functions of libraries ` +
				`${inLibraries === 1 ? "isn't" : "aren't"} listed, because the application's own code differs too.`,
		);
	}
	const created = createFindings(typical.a, typical.b, groups.slice(0, MAX_FINDINGS), trees);
	for (const { finding, difference } of created) {
		if (difference.operation === 'extra' && comparison.isExtraCall(difference)) finding.doubt = 'extra-code';
	}
	const findings = orderByDoubt(created.map(({ finding }) => finding));
	const reorderings = describeMoves(typical.a, typical.b, moved);
	reorderings.push(...compareScriptOrder(modes.a.orders, modes.b.orders));
	if (reorderings.length > MAX_REORDERINGS) {
		notes.push(`Only ${MAX_REORDERINGS} of ${reorderings.length} calls and scripts with a different order are listed.`);
	}
	if (noise.length > MAX_NOISE_PLACES) {
		notes.push(
			`Only ${MAX_NOISE_PLACES} of ${noise.length} places that differ between recordings of the same version are listed.`,
		);
	}

	const hasDifferences = findings.length > 0 || noise.length > 0;
	const fewest = Math.min(usedA.length, usedB.length);
	if (fewest < MIN_RECORDINGS) {
		const name = usedA.length === usedB.length ? 'each version' : usedA.length === fewest ? names.a : names.b;
		const count = `There ${fewest === 1 ? 'is only 1 recording' : `are only ${fewest} recordings`} of ${name}.`;
		const advice = `Record at least ${MIN_RECORDINGS} of each version to tell real differences from noise.`;
		if (hasDifferences) weaken(`${count} ${advice}`);
		else notes.push(`${count} Code that depends on timing can still behave differently in the next one.`);
	}
	if (findings.length === 0 && uncertain > 0 && fewest >= MIN_RECORDINGS) {
		weaken(
			`${uncertain === 1 ? '1 call happens' : `${uncertain} calls happen`} a bit more often in all recordings of one ` +
				`version, in code that also varies between recordings of the same version. That can be a coincidence. ` +
				`Record each version at least ${MANY_RECORDINGS} times to find out.`,
		);
	}
	if (findings.length === 0) for (const note of otherOutcomes) reasons.add(note);
	const verdict: Verdict = reasons.size > 0 ? 'inconclusive' : findings.length > 0 ? 'diverged' : 'equivalent';

	const report: DiffReport = {
		version: 1,
		verdict,
		notes: [...reasons, ...notes.filter((note) => !reasons.has(note))],
		a: summarize(usedA, modes.a),
		b: summarize(usedB, modes.b),
		findings,
		reorderings: reorderings.slice(0, MAX_REORDERINGS),
		repeats: describeRepeats(typical.a, repeats).slice(0, MAX_REPEATS),
		noise: noise.slice(0, MAX_NOISE_PLACES),
		unmatched: findUnmatched(usedA, usedB, catalog),
		transparent: hidden.scripts(),
	};
	/** The order of the findings can still change after this. */
	const first = (): PlacedDifference | undefined =>
		created.find(({ finding }) => finding === report.findings[0])?.difference ?? real[0];
	const markA = (): number | undefined => {
		const difference = first();
		return difference && (difference.a === -1 ? difference.parentA : difference.a);
	};
	const markB = (): number | undefined => {
		const difference = first();
		return difference && (difference.b === -1 ? difference.parentB : difference.b);
	};
	return {
		report,
		trees: {
			a: { [Symbol.iterator]: () => outline(typical.a, markA()) },
			b: { [Symbol.iterator]: () => outline(typical.b, markB()) },
		},
	};
}

/** The result must not depend on the order in which someone lists the recordings. */
function byStart(x: Recording, y: Recording): number {
	return x.info.startedAt < y.info.startedAt ? -1 : Number(x.info.startedAt > y.info.startedAt);
}

function* outline({ tree, describer }: ComparedMode, marked: number | undefined): Generator<OutlineLine> {
	/** The depth of the children of each node on the way to the current one. */
	const depths = new Map([[0, 0]]);
	for (let node = 1; node < tree.size; node++) {
		const depth = depths.get(tree.parent[node]!)!;
		const step = describer.stepOf(node);
		if (tree.firstChild[node] !== -1) depths.set(node, step ? depth + 1 : depth);
		if (!step) continue;
		const line: OutlineLine = { depth, step };
		if (tree.repeat[node]! > 1) line.times = tree.repeat[node]!;
		if (node === marked) line.differs = true;
		yield line;
	}
}

/** Leaves out incomplete recordings if there are enough others. */
function selectRecordings(
	name: string,
	recordings: Recording[],
	notes: string[],
	weaken: (note: string) => void,
): Recording[] {
	const complete = recordings.filter(({ info }) => !info.incomplete);
	const count = recordings.length - complete.length;
	if (count === 0) return recordings;
	const subject = `${count} of ${recordings.length} recordings of ${name} ${count === 1 ? 'is' : 'are'} incomplete`;
	if (complete.length >= MIN_RECORDINGS) {
		notes.push(`${subject}, and ${count === 1 ? 'was' : 'were'} left out.`);
		return complete;
	}
	weaken(`${subject}. Missing events look like missing calls.`);
	return recordings;
}

/** The functions that aren't compared. */
class HiddenFunctions {
	#code: (script: ScriptRecord, fn: FunctionRecord) => RecordedCode;
	#rule: TransparentRule | undefined;
	#sources: Map<string, string | undefined> = new Map();
	/** The URLs of the scripts in which the rule has found something. */
	#urls: Set<string> = new Set();

	constructor(recordings: Recording[], authoredPaths: AuthoredPaths, rule: TransparentRule | undefined) {
		this.#rule = rule;
		const readSource = (hash: string): string | undefined => {
			if (!this.#sources.has(hash)) {
				let source: string | undefined;
				for (const recording of recordings) source ??= recording.readSource(hash);
				this.#sources.set(hash, source);
			}
			return this.#sources.get(hash);
		};
		this.#code = (script, fn) => ({ readSource, authoredPath: () => authoredPaths.pathOf(script, fn) });
	}

	/** Runs once for each function of each different script. */
	has(script: ScriptRecord, fn: FunctionRecord): boolean {
		const code = this.#code(script, fn);
		if (this.#rule?.(script, fn, code)) {
			this.#urls.add(script.url);
			return true;
		}
		return isBundlerHelper(script, fn, code.readSource(script.hash) ?? '');
	}

	/** The scripts in which someone asked to hide something. */
	scripts(): string[] {
		return [...this.#urls].sort();
	}
}

function noteDifferentSettings(a: Recording[], b: Recording[], notes: string[]): void {
	const all = [...a, ...b];
	const withValues = all.filter(({ info }) => info.options.values).length;
	if (withValues > 0 && withValues < all.length) {
		notes.push('Return values were not compared, because only some of the recordings have them.');
	}
	const withClock = all.filter(({ info }) => info.options.virtualClock).length;
	if (withClock > 0 && withClock < all.length) {
		notes.push(
			'Only some of the recordings used the virtual clock, so code that reads the time can behave differently.',
		);
	}
	const withVariedLatency = all.filter(({ info }) => info.options.varyLatency).length;
	if (withVariedLatency === all.length) {
		notes.push(
			'All recordings used --vary-latency, so a difference that depends on how long a response takes can be ignored as noise.',
		);
	} else if (withVariedLatency > 0) {
		notes.push(
			'Only some of the recordings used --vary-latency, so code that waits for a response can behave differently.',
		);
	}
	const browsers = [...new Set(all.map(({ info }) => info.browser ?? 'unknown browser'))];
	if (browsers.length > 1) notes.push(`The recordings were made with different browsers: ${browsers.join(', ')}.`);
}

/** Scripts without instrumentation are invisible. If that's only so in one mode, all of their calls look missing. */
function noteSkippedScripts(
	a: Recording[],
	b: Recording[],
	names: VersionNames,
	notes: string[],
	weaken: (note: string) => void,
): void {
	const skippedIn = (recordings: Recording[]): Map<string, ScriptRecord> => {
		const scripts = recordings.flatMap((recording) => recording.scripts);
		return new Map(scripts.filter(({ skipped }) => skipped !== undefined).map((script) => [script.hash, script]));
	};
	const skippedInA = skippedIn(a);
	const skippedInB = skippedIn(b);
	const describe = ({ url, skipped }: ScriptRecord): string => `${url} (${skipped})`;
	const both = [...skippedInA].filter(([hash]) => skippedInB.has(hash)).map(([, script]) => describe(script));
	if (both.length > 0) notes.push(`These scripts ran without being recorded in both versions: ${both.join(', ')}.`);
	for (const [name, skipped, others] of [
		[names.a, skippedInA, skippedInB],
		[names.b, skippedInB, skippedInA],
	] as const) {
		const scripts = [...skipped].filter(([hash]) => !others.has(hash)).map(([, script]) => describe(script));
		if (scripts.length > 0) weaken(`These scripts ran without being recorded in ${name} only: ${scripts.join(', ')}.`);
	}
}

/**
 * Returns the note again if the scenario fails in one mode only. That's a difference, even if it doesn't show in the calls.
 */
function noteFailedScenarios(a: Recording[], b: Recording[], names: VersionNames, notes: string[]): string[] {
	const errorsOf = (recordings: Recording[]): string[] => recordings.flatMap(({ info }) => info.scenarioError ?? []);
	const [errorsA, errorsB] = [errorsOf(a), errorsOf(b)];
	const count = (errors: string[], recordings: Recording[]): string =>
		errors.length === 0 ? 'none' : `${errors.length} of ${recordings.length} recordings`;
	const [error = errorsA[0]] = errorsB;
	if (error === undefined) return [];
	const note = `The scenario failed in ${count(errorsA, a)} of ${names.a}, and in ${count(errorsB, b)} of ${names.b}: ${error}.`;
	notes.push(note);
	return errorsA.length === 0 || errorsB.length === 0 ? [note] : [];
}

/** Adds and returns a note for each mode that always has an error that the other one doesn't have. */
function noteErrors(a: Recording[], b: Recording[], names: VersionNames, notes: string[]): string[] {
	const errorsOf = [[names.a, errorsOnlyIn(a, b)] as const, [names.b, errorsOnlyIn(b, a)] as const];
	const added: string[] = [];
	for (const [name, errors] of errorsOf) {
		if (errors.length === 0) continue;
		const listed = errors.slice(0, MAX_ERRORS).map(describeError).join('; ');
		const count = errors.length === 1 ? 'An error' : `${errors.length} errors`;
		const others = errors.length > MAX_ERRORS ? `; and ${errors.length - MAX_ERRORS} more` : '';
		added.push(`${count} that the application didn't catch only happened in ${name}: ${listed}${others}.`);
	}
	notes.push(...added);
	return added;
}

function summarize(recordings: Recording[], { calls, functions }: ModeStatistics): ModeSummary {
	const { label, url, browser } = recordings[0]!.info;
	return {
		label,
		url,
		...(browser === undefined ? {} : { browser }),
		recordings: recordings.length,
		calls,
		functions,
		warnings: [...new Set(recordings.flatMap(({ info }) => info.warnings))],
	};
}

function describeMoves(a: ComparedMode, b: ComparedMode, moves: PlacedDifference[]): Reordering[] {
	const reorderings = new Map<string, Reordering>();
	for (const move of moves) {
		if (reorderings.has(move.signature)) continue;
		const fn = a.describer.functionOf(move.a) ?? b.describer.functionOf(move.b);
		// For example, another firing of the same listener.
		const isSamePlace = a.tree.path[move.a] === b.tree.path[move.b];
		reorderings.set(move.signature, {
			kind: 'moved',
			description: `${fn?.name ?? 'a callback'} is called ${isSamePlace ? 'by the same code, but at another time' : 'at another place'}`,
			a: a.describer.pathFrom(move.a),
			b: b.describer.pathFrom(move.b),
		});
	}
	return [...reorderings.values()];
}

function describeRepeats({ describer }: ComparedMode, repeats: PairDifference[]): RepeatDifference[] {
	const sizeOf = ({ counts: { a, b } }: PairDifference): number => {
		const [low, high] = a[1] < b[0] ? [a[1], b[0]] : [b[1], a[0]];
		return high / (low + 1);
	};
	return repeats
		.toSorted((x, y) => sizeOf(y) - sizeOf(x))
		.flatMap(({ caller, called, counts }) => {
			const fn = describer.functionWith(functionOf(called));
			const place = caller === 0 ? undefined : describer.functionWith(caller);
			if (!fn) return [];
			return [{ in: place ? { type: 'call', fn: place } : { type: 'root', label: 'the page' }, fn, ...counts }];
		});
}

function findUnmatched(a: Recording[], b: Recording[], catalog: FunctionCatalog): DiffReport['unmatched'] {
	const [sourcesA, sourcesB] = catalog.sources as [FunctionCatalog['sources'][0], FunctionCatalog['sources'][0]];
	const onlyIn = (
		recordings: Recording[],
		offset: number,
		others: Recording[],
		otherSources: Map<number, unknown>,
	): { scripts: string[]; functions: number } => {
		const otherSkipped = new Set(
			others.flatMap(({ scripts }) => scripts.filter((script) => script.functions.length === 0)).map(addressOf),
		);
		const scripts = new Set<string>();
		const functions = new Set<number>();
		recordings.forEach((recording, index) => {
			for (const script of recording.scripts) {
				if (script.functions.length === 0) {
					const isKnown = otherSkipped.has(addressOf(script)) || hasScript(others, script);
					if (!isKnown) scripts.add(script.url);
					continue;
				}
				const labels = script.functions
					.map((fn) => catalog.indexes[offset + index]!.labelOf(script.baseId + fn.index))
					.filter((label) => !catalog.labels.isTransparent(label));
				const unknown = labels.filter((label) => !otherSources.has(label));
				for (const label of unknown) functions.add(label);
				if (labels.length > 0 && unknown.length === labels.length) scripts.add(script.url);
			}
		});
		return { scripts: [...scripts].sort(), functions: functions.size };
	};
	const onlyInA = onlyIn(a, 0, b, sourcesB);
	const onlyInB = onlyIn(b, a.length, a, sourcesA);
	return {
		scriptsOnlyInA: onlyInA.scripts,
		scriptsOnlyInB: onlyInB.scripts,
		functionsOnlyInA: onlyInA.functions,
		functionsOnlyInB: onlyInB.functions,
	};
}

function hasScript(recordings: Recording[], { hash }: ScriptRecord): boolean {
	return recordings.some(({ scripts }) => scripts.some((script) => script.hash === hash));
}

function addressOf({ url }: ScriptRecord): string {
	return withoutVersion(url);
}
