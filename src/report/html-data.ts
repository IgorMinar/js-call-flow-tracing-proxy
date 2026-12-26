/** What the HTML report contains, prepared so that the page only has to show it. */
import type {
	DiffReport,
	Finding,
	FindingKind,
	FunctionRef,
	ModeSummary,
	PathStep,
	Reordering,
	StepDifference,
	ValueDifference,
	Verdict,
} from '../diff/types.ts';
import {
	formatPlace,
	formatShortPlace,
	parseUrl,
	type PlaceSource,
	printable,
	printableCode,
	ReportView,
} from './report-view.ts';
import { lengthOf } from '../diff/long-paths.ts';
import { TOOL_VERSION } from '../tool.ts';
import { formatIssue } from './issue.ts';
import {
	describeCause,
	describeCounts,
	describeDoubt,
	describeLoop,
	describeReason,
	describeRepeat,
	describeTooLate,
	describeValues,
	errorAfter,
	headline,
	leftOut,
	isCode,
	isPlace,
	isVersion,
	KIND_LABELS,
	nextStep,
	placeName,
	type Code,
	type Phrase,
	scopeOf,
	sides,
	verdictDetails,
} from './wording.ts';

/** A number is an index in `ReportData.functions`. */
export type RichText = (string | number | VersionData | PlaceData | Code)[];

export interface VersionData {
	version: 'a' | 'b';
}

/** A place in the source code. */
export interface PlaceData {
	/** `file:line:column` */
	place: string;
	/** The same without the folders of the file. */
	short: string;
	/** Where it is in `files`. */
	embedded?: EmbeddedPlace;
}

export interface EmbeddedPlace {
	file: number;
	line: number;
	column: number;
}

export interface ReportData {
	verdict: Verdict;
	/** What the user calls the comparison. */
	title?: string;
	headline: RichText;
	details: RichText;
	/** When the first recording started, as an ISO date. */
	recordedAt?: string;
	version: string;
	modes: { a: ModeData; b: ModeData };
	notes: string[];
	functions: FunctionData[];
	findings: FindingData[];
	kindLabels: Record<FindingKind, RichText>;
	/** The ones of kind `scripts` are lists of scripts, in the order in which they ran. */
	reorderings: { kind: Reordering['kind']; description: string; a: PathData; b: PathData }[];
	/** One sentence for each. */
	repeats: RichText[];
	noise: { path: PathData; count: number }[];
	unmatched: { a: LinkData[]; b: LinkData[]; functionsOnlyInA: number; functionsOnlyInB: number };
	transparent: LinkData[];
	files: FileData[];
	trees?: { a: TreeData; b: TreeData };
}

export interface ModeData extends Omit<ModeSummary, 'url'> {
	/** What sentences call it: `A`, or the label from the user. */
	name: string;
	/** The same for places with little room. */
	short: string;
	url: LinkData;
}

export interface LinkData {
	text: string;
	/** Only for addresses that are safe to open. */
	href?: string;
}

export interface FunctionData extends PlaceData {
	/** Undefined for an anonymous function. */
	name?: string;
	isTopLevel?: true;
	/** It isn't the application's own code. */
	isLibrary?: true;
	/** The script that the browser received, when `place` is in an authored file. */
	served?: string;
	url?: string;
	editor?: string;
}

/**
 * Innermost first, like a call stack. A number is a function, and a string is the script or event that started it all.
 * What comes after an async hop scheduled what comes before it.
 */
export type PathData = (number | string | { async: RichText } | { leftOut: string })[];

export interface FindingData {
	kind: FindingKind;
	title: RichText;
	/** A few words for the table of contents, such as the name of the function that only one version calls. */
	subject: string;
	/** Starts with "in". */
	scope: RichText;
	/** The same function in the other version, if it has other code there. */
	changed?: { side: 'a' | 'b'; fn: number };
	after?: number;
	a: RichText;
	b: RichText;
	/** Whether the function in `a` and `b` is at this place in A and B. Otherwise it's only there in the other version. */
	hasPlace: { a: boolean; b: boolean };
	path: PathData;
	/** The length of the path, with the steps that were left out. */
	pathLength: number;
	next: RichText;
	/** What repeats the code around it. */
	loop?: string;
	/** How often each version does this in the function. */
	counts?: RichText;
	contexts: number;
	consequenceOf?: number;
	/** The exception that this is about. */
	error?: string;
	/** An exception that it probably led to, and the index of the finding about it. */
	leadsTo?: { finding: number; error: string };
	/** Why only one version makes the call. */
	reason?: RichText;
	/** Why the listener never ran. */
	tooLate?: RichText;
	doubt?: { label: RichText; reason: RichText };
	values?: ValueData[];
	/** What the values are, and what is left out. */
	aboutValues?: string;
	/** The start of a test for testharness.js. */
	test?: string[];
	/** A bug report in Markdown. Results of others have none. */
	issue?: string;
	source?: {
		side: 'a' | 'b';
		place: PlaceData;
		editor?: string;
		lines: { line: number; parts: string[] }[];
	};
}

/** An expression with other values in the other version. */
export interface ValueData {
	expression: string;
	/** Where the expression is, as an index in `ReportData.functions`. */
	at: number;
	/** The function that it's in, as such an index. */
	in: number;
	a: string[];
	b: string[];
	moreValues?: { a: number; b: number };
	shared?: 'a' | 'b';
	steps?: StepDifference[];
	hasMoreSteps?: true;
	startsHere: boolean;
}

/** A source file, or the parts of it that matter when it's large. */
export interface FileData {
	name: string;
	isComplete: boolean;
	parts: { line: number; column: number; text: string }[];
}

/** Lines of an execution tree in the order of the calls. The arrays have one entry for each line. */
export interface TreeData {
	depths: number[];
	/** A function, or the description of a callback or a script. */
	steps: (number | string)[];
	/** `[line, times]` for calls that ran several times in a row. */
	repeats: [number, number][];
	/** The lines where the versions differ. */
	different: number[];
	/** Lines that were left out before and after, because the tree is too large. */
	isCutAtStart: boolean;
	isCutAtEnd: boolean;
}

/** One line of an execution tree. The lines come in the order of the calls, and `depth` tells how they nest. */
export interface TreeLine {
	/** 0 for a script or an event. */
	depth: number;
	step: PathStep;
	/** How many times in a row the call ran, when it's more than one. */
	times?: number;
	/** Marks where the versions differ. The report opens the tree there. */
	differs?: boolean;
}

export interface EditorOptions {
	/**
	 * Address that opens a file. `{path}` is the absolute path, for example `vscode://file{path}:{line}:{column}`, or
	 * `idea://open?file={path}&line={line}`.
	 */
	url: string;
	/** Folder of the application's source code. The paths in its source maps are relative to it. */
	root: string;
}

/** Large files are reduced to the parts around the functions in the report. */
const LARGEST_WHOLE_FILE = 300_000;
const LARGEST_TOTAL = 5_000_000;
const PART_RADIUS = 3_000;
/** Findings beyond this number link to the application instead of to source code in the report. */
const FINDINGS_WITH_FILES = 200;
const TREE_LINES_AROUND_DIFFERENCE = 25_000;

export class ReportDataBuilder {
	readonly #report: DiffReport;
	readonly #view: ReportView;
	readonly #editor: EditorOptions | undefined;
	readonly #functions: FunctionData[] = [];
	readonly #functionIndex = new Map<string, number>();
	readonly #files: { source: PlaceSource; offsets: number[] }[] = [];
	readonly #fileIndex = new Map<string, number>();

	constructor(report: DiffReport, view: ReportView, editor?: EditorOptions) {
		this.#report = report;
		this.#view = view;
		this.#editor = editor;
	}

	build(trees?: { a: Iterable<TreeLine>; b: Iterable<TreeLine> }, title?: string): ReportData {
		const report = this.#report;
		const { unmatched } = report;
		const { versions } = this.#view;
		return {
			verdict: report.verdict,
			...(title && { title: printable(title) }),
			headline: this.#text(headline(report)),
			details: this.#text(verdictDetails(report)),
			...(this.#view.recordedAt && { recordedAt: this.#view.recordedAt }),
			version: `version ${TOOL_VERSION}`,
			modes: {
				a: mode(report.a, versions.a, versions.short.a),
				b: mode(report.b, versions.b, versions.short.b),
			},
			notes: report.notes.map((note) => printable(note, 1000)),
			findings: report.findings.map((finding, index) => this.#finding(finding, index)),
			kindLabels: this.#kindLabels(),
			reorderings: report.reorderings.map(({ kind, description, a, b }) => ({
				kind,
				description: printable(description, 1000),
				a: this.#path(kind === 'scripts' ? a.toReversed() : a),
				b: this.#path(kind === 'scripts' ? b.toReversed() : b),
			})),
			repeats: report.repeats.map((repeat) => this.#text(describeRepeat(repeat))),
			noise: report.noise.map(({ path, count }) => ({ path: this.#path(path), count })),
			unmatched: {
				a: unmatched.scriptsOnlyInA.map(link),
				b: unmatched.scriptsOnlyInB.map(link),
				functionsOnlyInA: unmatched.functionsOnlyInA,
				functionsOnlyInB: unmatched.functionsOnlyInB,
			},
			transparent: report.transparent.map(link),
			...(trees ? { trees: { a: this.#tree(trees.a), b: this.#tree(trees.b) } } : {}),
			// Last, because everything above adds to them.
			functions: this.#functions,
			files: this.#fileData(),
		};
	}

	#kindLabels(): Record<FindingKind, RichText> {
		const labels = Object.entries(KIND_LABELS).map(([kind, label]) => [kind, this.#text(label)]);
		return Object.fromEntries(labels) as Record<FindingKind, RichText>;
	}

	#value(difference: ValueDifference, embed: { withFiles: boolean }): ValueData {
		const { a, b, moreValues, shared, steps, hasMoreSteps, ...value } = this.#view.valueDifference(difference);
		const { expression, startsHere } = value;
		const at = this.#fn({ name: expression, location: difference.location }, embed);
		return {
			expression,
			at,
			in: this.#fn(value.in, embed),
			a,
			b,
			...(moreValues && { moreValues }),
			...(shared && { shared }),
			...(steps && { steps }),
			...(hasMoreSteps && { hasMoreSteps }),
			startsHere,
		};
	}

	#finding(finding: Finding, index: number): FindingData {
		const withFiles = index < FINDINGS_WITH_FILES;
		const embed = { withFiles };
		const { kind, changed, after, contexts, consequenceOf, error } = finding;
		const leadsTo = errorAfter(this.#report.findings, index);
		// If only one version schedules a callback, the path starts with it. It didn't lead to anything there.
		const path = finding.path[0]?.type === 'async' ? finding.path.slice(1) : finding.path;
		const loop = describeLoop(finding);
		const counts = describeCounts(finding);
		const { a, b } = sides(finding);
		const values = finding.values?.map((value) => this.#value(value, embed));
		const reason = describeReason(finding, (fn) => this.#view.place(fn));
		const tooLate = describeTooLate(finding);
		const doubt = describeDoubt(finding);
		const test = this.#view.draftedTest(finding);
		const excerpt = this.#view.findingExcerpt(finding, { before: 3, after: 6, width: 160 });
		const range = excerpt?.source.ranges[0];
		const position = excerpt && range && excerpt.source.text.positionAt(range.offset);
		const place =
			excerpt && position
				? { file: excerpt.source.file, line: position.line + excerpt.source.lineOffset, column: position.column }
				: undefined;
		const sourcePlace: PlaceData | undefined =
			excerpt && range && place && withFiles
				? {
						place: formatPlace(place),
						short: formatShortPlace(place),
						embedded: this.#embed(excerpt.source, range.offset),
					}
				: undefined;
		const next = nextStep(finding, this.#view.nextStepSources(finding));
		return {
			kind,
			title: this.#text(this.#view.describe(finding), embed),
			subject: this.#subject(finding),
			scope: this.#text(scopeOf(finding), embed),
			...(changed ? { changed: { side: finding.side === 'a' ? 'b' : 'a', fn: this.#fn(changed, embed) } } : {}),
			...(after ? { after: this.#fn(after, embed) } : {}),
			a: this.#text(a, embed),
			b: this.#text(b, embed),
			hasPlace: { a: finding.a !== undefined, b: finding.b !== undefined },
			path: this.#path(path, embed),
			pathLength: lengthOf(this.#view.withoutRepeatedScript(path)),
			// The place to open is the one that the source code is from.
			next: this.#text(next, embed).map((part) =>
				typeof part === 'object' && 'place' in part && sourcePlace?.place === part.place ? sourcePlace : part,
			),
			...(loop === undefined ? {} : { loop }),
			...(counts === undefined ? {} : { counts: this.#text(counts, embed) }),
			contexts,
			...(reason ? { reason: this.#text(reason, embed) } : {}),
			...(tooLate ? { tooLate: this.#text(tooLate) } : {}),
			...(doubt
				? {
						doubt: {
							label: finding.doubt === 'timing' ? ['timing'] : ['only in ', { version: 'b' }],
							reason: this.#text(doubt),
						},
					}
				: {}),
			...(finding.values && values ? { values, aboutValues: describeValues(finding.values) } : {}),
			...(test ? { test } : {}),
			...(consequenceOf === undefined && withFiles ? { issue: formatIssue(this.#report, this.#view, finding) } : {}),
			...(consequenceOf === undefined ? {} : { consequenceOf }),
			...(error === undefined ? {} : { error: printable(error, 1000) }),
			...(leadsTo ? { leadsTo: { ...leadsTo, error: printable(leadsTo.error, 1000) } } : {}),
			...(excerpt && place && sourcePlace
				? {
						source: {
							side: excerpt.source.side,
							place: sourcePlace,
							...this.#editorLink(place.file, place.line, place.column, excerpt.source.isAuthored),
							lines: excerpt.lines,
						},
					}
				: {}),
		};
	}

	#subject({ a, b, in: place }: Finding): string {
		const subject = a ?? b ?? placeName(place);
		if (typeof subject === 'string') return printable(subject);
		return this.#view.name(subject) ?? formatShortPlace(this.#view.place(subject));
	}

	#text(phrase: Phrase, options?: { withFiles: boolean }): RichText {
		return phrase
			.filter((part) => part !== '')
			.map((part) => {
				if (typeof part === 'string') return printable(part, 1000);
				if (isVersion(part)) return part;
				if (isCode(part)) return { code: printable(part.code) };
				return isPlace(part) ? { place: formatPlace(part), short: formatShortPlace(part) } : this.#fn(part, options);
			});
	}

	#path(path: readonly PathStep[], options?: { withFiles: boolean }): PathData {
		return this.#view.withoutRepeatedScript(path).map((step, index, steps) => {
			if (step.type === 'left-out') return { leftOut: leftOut(step.count) };
			if (step.type !== 'async') return this.#step(step, options);
			const previous = steps[index - 1];
			const isAwait = step.cause === 'await' && previous?.type === 'call';
			return {
				async: isAwait ? ['await in ', this.#fn(previous.fn, options)] : [printable(describeCause(step.cause))],
			};
		});
	}

	#step(step: PathStep, options?: { withFiles: boolean }): string | number {
		switch (step.type) {
			case 'call':
				return this.#fn(step.fn, options);
			case 'async':
				return printable(describeCause(step.cause));
			case 'root':
				return printable(step.label);
			case 'left-out':
				return leftOut(step.count);
		}
	}

	/** Adds a function to the report once, and returns its index. */
	#fn(fn: FunctionRef, { withFiles }: { withFiles: boolean } = { withFiles: true }): number {
		const { script, line, column, url } = fn.location;
		const key = `${script}:${line}:${column}:${fn.name}`;
		const known = this.#functionIndex.get(key);
		if (known !== undefined) return known;

		const { original } = fn.location;
		const place = this.#view.place(fn);
		const name = this.#view.name(fn);
		const source = withFiles ? this.#view.source(fn) : undefined;
		const data: FunctionData = {
			...(name ? { name } : {}),
			place: formatPlace(place),
			short: formatShortPlace(place),
			...(this.#view.isTopLevel(fn) ? { isTopLevel: true } : {}),
			...(this.#view.isLibrary(fn) ? { isLibrary: true } : {}),
			...(source ? { embedded: this.#embed(source, source.ranges[0]!.offset) } : {}),
			...(original ? { served: formatPlace(this.#view.servedPlace(fn)) } : {}),
			...(link(url).href ? { url: link(url).href! } : {}),
			...this.#editorLink(place.file, place.line, place.column, Boolean(original)),
		};
		this.#functionIndex.set(key, this.#functions.length);
		return this.#functions.push(data) - 1;
	}

	/** Remembers that the report needs this part of a file. */
	#embed(source: PlaceSource, offset: number): EmbeddedPlace {
		let file = this.#fileIndex.get(source.key);
		if (file === undefined) {
			file = this.#files.push({ source, offsets: [] }) - 1;
			this.#fileIndex.set(source.key, file);
		}
		this.#files[file]!.offsets.push(offset);
		const { line, column } = source.text.positionAt(offset);
		return { file, line: line + source.lineOffset, column };
	}

	#fileData(): FileData[] {
		let total = 0;
		return this.#files.map(({ source, offsets }) => {
			const { text, lineOffset, file } = source;
			const { length } = text.content;
			const isComplete = length <= LARGEST_WHOLE_FILE && total + length <= LARGEST_TOTAL;
			const ranges = isComplete ? [{ start: 0, end: length }] : partsAround(offsets, length);
			for (const { start, end } of ranges) total += end - start;
			return {
				name: file,
				isComplete,
				parts: ranges.map(({ start, end }) => {
					const { line, column } = text.positionAt(start);
					return { line: line + lineOffset, column, text: printableLines(text.content.slice(start, end)) };
				}),
			};
		});
	}

	#editorLink(file: string, line: number, column: number, isAuthored: boolean): { editor?: string } {
		if (!this.#editor || !isAuthored) return {};
		const { url, root } = this.#editor;
		// The path comes from the application's source map. It must not lead out of the source folder.
		const steps = file.split('/').filter((step) => step !== '' && step !== '.' && step !== '..');
		const path = ['', ...root.split(/[\\/]+/).filter(Boolean), ...steps].join('/');
		const href = url
			.replaceAll('{path}', path.split('/').map(encodeURIComponent).join('/').replaceAll('%3A', ':'))
			.replaceAll('{line}', String(line))
			.replaceAll('{column}', String(column));
		const { protocol } = parseUrl(href) ?? {};
		return protocol && !/^(javascript|data|blob|vbscript):$/.test(protocol) ? { editor: href } : {};
	}

	#tree(lines: Iterable<TreeLine>): TreeData {
		const { window, isCutAtStart, isCutAtEnd } = linesAroundDifference(lines, TREE_LINES_AROUND_DIFFERENCE);
		const tree: TreeData = { depths: [], steps: [], repeats: [], different: [], isCutAtStart, isCutAtEnd };
		window.forEach(({ depth, step, times, differs }, index) => {
			if (step.type === 'call' && !step.fn.location.original) {
				const original = this.#view.sources.originalOf(step.fn);
				if (original) step.fn.location.original = original;
			}
			tree.depths.push(depth);
			tree.steps.push(this.#step(step, { withFiles: false }));
			if (times !== undefined && times > 1) tree.repeats.push([index, times]);
			if (differs) tree.different.push(index);
		});
		return tree;
	}
}

function mode(
	{ label, url, browser, recordings, calls, functions, warnings }: ModeSummary,
	name: string,
	short: string,
): ModeData {
	return {
		name: name.replace(/^"(.*)"$/s, '$1'),
		short,
		label: printable(label),
		url: link(url),
		...(browser ? { browser: printable(browser) } : {}),
		recordings,
		calls,
		functions,
		warnings: warnings.map((warning) => printable(warning, 1000)),
	};
}

/** Only web addresses become links. An application can put anything in a URL, such as `javascript:`. */
function link(url: string): LinkData {
	const isWebAddress = /^https?:$/.test(parseUrl(url)?.protocol ?? '');
	return { text: printable(url), ...(isWebAddress ? { href: url } : {}) };
}

function printableLines(text: string): string {
	return text
		.split(/\r?\n/)
		.map((line) => printableCode(line))
		.join('\n');
}

function partsAround(offsets: readonly number[], length: number): { start: number; end: number }[] {
	const parts: { start: number; end: number }[] = [];
	for (const offset of offsets.toSorted((x, y) => x - y)) {
		const start = Math.max(0, offset - PART_RADIUS);
		const end = Math.min(length, offset + PART_RADIUS);
		const previous = parts.at(-1);
		if (previous && start <= previous.end) previous.end = end;
		else parts.push({ start, end });
	}
	return parts;
}

/** Keeps the lines around the first difference, and the callers of the first line that is kept. */
export function linesAroundDifference(
	lines: Iterable<TreeLine>,
	radius: number,
): { window: TreeLine[]; isCutAtStart: boolean; isCutAtEnd: boolean } {
	let window: TreeLine[] = [];
	let isCutAtStart = false;
	let linesAfter = 0;
	let isAfterDifference = false;
	for (const line of lines) {
		if (isAfterDifference && ++linesAfter > radius) return { window, isCutAtStart, isCutAtEnd: true };
		window.push(line);
		isAfterDifference ||= line.differs === true;
		if (!isAfterDifference && window.length >= 2 * radius) {
			window = withoutStart(window, radius);
			isCutAtStart = true;
		}
	}
	return { window, isCutAtStart, isCutAtEnd: false };
}

function withoutStart(lines: TreeLine[], count: number): TreeLine[] {
	const kept = lines.slice(-count);
	const callers: TreeLine[] = [];
	let depth = kept[0]!.depth;
	for (let index = lines.length - count - 1; index >= 0 && depth > 0; index--) {
		const line = lines[index]!;
		if (line.depth < depth) {
			callers.unshift(line);
			depth = line.depth;
		}
	}
	return [...callers, ...kept];
}
