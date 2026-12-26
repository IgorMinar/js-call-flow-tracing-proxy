import { AuthoredPaths } from '../diff/authored-paths.ts';
import type {
	DiffReport,
	Finding,
	FunctionRef,
	ModeSummary,
	PathStep,
	StepDifference,
	ValueDifference,
} from '../diff/types.ts';
import { type VersionNames, versionNames } from '../trace/default-label.ts';
import type { Recording } from '../trace/types.ts';
import { type ExcerptLine, type ExcerptOptions, excerpt, findCalls, type SourceRange } from './excerpts.ts';
import { RecordedSources, type SourceText, TOP_LEVEL } from './source-maps.ts';
import { draftListenerTest } from './test-draft.ts';
import { describeFinding, isCode, isPlace, isVersion, type NextStepSources, type Phrase } from './wording.ts';

/** A position in a file, in the words of the report. */
export interface Place {
	/** Path of the file, without the origin when it's the application's own. */
	file: string;
	line: number;
	column: number;
}

/** The file that a place is in, and its text when the recording has it. */
export interface PlaceSource {
	/** The same for two scripts with the same text. */
	key: string;
	file: string;
	text: SourceText;
	/** Added to the lines of an inline script to get lines of the document. */
	lineOffset: number;
	/** False when it's the script that the browser received. */
	isAuthored: boolean;
	/** What to point at. */
	ranges: SourceRange[];
	/** The function that starts there. Undefined if it's the calls in a function. */
	definition?: FunctionRef;
}

/** The source code to look at for a finding. The same function can have other code in the other version. */
export interface FindingSource extends PlaceSource {
	/** The version that the code is from. */
	side: 'a' | 'b';
}

export interface PrintableValues {
	expression: string;
	/** `file:line:column` */
	place: string;
	/** The function that it's in. */
	in: FunctionRef;
	a: string[];
	b: string[];
	moreValues?: { a: number; b: number };
	shared?: 'a' | 'b';
	steps?: StepDifference[];
	hasMoreSteps?: true;
	startsHere: boolean;
}

/** The path of a script file. The characters are harmless in a shell, which people copy the path to. */
const SCRIPT_PATH = /^\/[\w@.+~/-]+\.[cm]?[jt]sx?$/;

/** Names, places and source code for the functions in a report. */
export class ReportView {
	readonly sources: RecordedSources;
	/** What to call each version in a sentence: `A`, or the label from the user in quotes. */
	readonly versions: VersionNames;
	readonly #report: DiffReport;
	readonly #recordings: readonly Recording[];
	readonly #authoredPaths: AuthoredPaths;
	readonly #origins: Set<string>;
	readonly #filesWithoutLabel: Map<string, string[]> = new Map();
	/** What each part of the findings' sentences stands for, by the text of the sentence. */
	#sentences: Map<string, Set<string>[]> | undefined;

	constructor(report: DiffReport, recordings: readonly Recording[]) {
		this.sources = new RecordedSources(recordings);
		const names = versionNames(report.a, report.b);
		const short = { a: printable(names.short.a), b: printable(names.short.b) };
		this.versions = { a: printable(names.a), b: printable(names.b), short };
		this.#report = report;
		this.#recordings = recordings;
		this.#authoredPaths = new AuthoredPaths(recordings);
		this.#origins = new Set([report.a.url, report.b.url].map((url) => parseUrl(url)?.origin ?? ''));
	}

	/** The authored name when it's known. Undefined for an anonymous function. */
	name(fn: FunctionRef): string | undefined {
		if (this.isTopLevel(fn)) return `the script ${this.place(fn).file}`;
		return printable(fn.location.original?.name ?? fn.name) || undefined;
	}

	/**
	 * What a finding says. Two functions can have the same name, above all in minified code. If another finding would say
	 * the same because of that, this also says where they are.
	 */
	describe(finding: Finding): Phrase {
		this.#sentences ??= this.#findAmbiguousNames();
		const sentence = describeFinding(finding);
		const names = this.#sentences.get(this.#textOf(sentence));
		return sentence.flatMap((part, index) => {
			const isAmbiguous = names?.[index] !== undefined && names[index].size > 1;
			return isAmbiguous ? [part, ` (${this.#placeOf(part)})`] : [part];
		});
	}

	/** Collects the places that each part of a sentence stands for in all findings with the same sentence. */
	#findAmbiguousNames(): Map<string, Set<string>[]> {
		const sentences = new Map<string, Set<string>[]>();
		for (const sentence of this.#report.findings.map(describeFinding)) {
			const text = this.#textOf(sentence);
			let places = sentences.get(text);
			if (!places) sentences.set(text, (places = sentence.map(() => new Set())));
			for (const [index, part] of sentence.entries()) places[index]!.add(this.#placeOf(part));
		}
		return sentences;
	}

	#textOf(sentence: Phrase): string {
		return sentence
			.map((part) => {
				if (typeof part === 'string') return part;
				if (isVersion(part)) return this.versions[part.version];
				if (isCode(part)) return `\`${part.code}\``;
				return isPlace(part) ? formatPlace(part) : `\`${this.name(part)}\``;
			})
			.join('');
	}

	#placeOf(part: Phrase[0]): string {
		const isFunction = typeof part === 'object' && !isVersion(part) && !isPlace(part) && !isCode(part);
		return isFunction ? formatPlace(this.place(part)) : '';
	}

	/** True for the top level of a script, which runs like a function but isn't one. */
	isTopLevel(fn: FunctionRef): boolean {
		return fn.name === TOP_LEVEL || this.sources.record(fn)?.kind === 'toplevel';
	}

	/** Whether a package manager has installed the function, so it's not the application's own code. */
	isLibrary(fn: FunctionRef): boolean {
		const script = this.sources.script(fn.location.script);
		const record = this.sources.record(fn);
		return script !== undefined && record !== undefined && this.#authoredPaths.isLibrary(script, record);
	}

	/** The code of a script starts at its top level, so the script itself is no other step. */
	withoutRepeatedScript(path: readonly PathStep[]): readonly PathStep[] {
		const [topLevel, script] = path.slice(-2);
		const isSame =
			topLevel?.type === 'call' &&
			this.isTopLevel(topLevel.fn) &&
			script?.type === 'root' &&
			script.label === `script ${topLevel.fn.location.url}`;
		return isSame ? path.slice(0, -1) : path;
	}

	/** Where the function is: in the authored file when there's a source map, and else in the served file. */
	place(fn: FunctionRef): Place {
		const { original } = fn.location;
		if (!original) return this.servedPlace(fn);
		return { file: printable(authoredPath(original.source)), line: original.line, column: original.column };
	}

	/** An expression with other values in the other version, ready to print. */
	valueDifference(difference: ValueDifference): PrintableValues {
		const { expression, in: fn, location, a, b, moreValues, shared, steps, hasMoreSteps, startsHere } = difference;
		return {
			expression: printable(expression.replaceAll(/\s+/g, ' ')),
			place: formatPlace(this.place({ ...fn, location })),
			in: fn,
			a: a.map((value) => printable(value)),
			b: b.map((value) => printable(value)),
			...(moreValues && { moreValues }),
			...(shared && { shared }),
			...(steps && {
				steps: steps.map(({ from, to, a, b }) => ({
					from,
					to,
					...(a !== undefined && { a: printable(a) }),
					...(b !== undefined && { b: printable(b) }),
				})),
			}),
			...(hasMoreSteps && { hasMoreSteps }),
			startsHere,
		};
	}

	/** The start of a test for testharness.js, as lines that are ready to print. */
	draftedTest({ values = [], tooLate }: Finding): string[] | undefined {
		const test = tooLate ? draftListenerTest(tooLate) : values.find((value) => value.test !== undefined)?.test;
		return test?.split('\n').map(printableCode);
	}

	/** Where the function is in the script that the browser received. */
	servedPlace({ location }: FunctionRef): Place {
		const script = this.sources.script(location.script);
		const { line, column } = location;
		const file = this.#urlPath(location.url);
		if (script?.inline) {
			return {
				file: `${file} (inline script)`,
				line: line + script.inline.line - 1,
				column: line === 1 ? column + script.inline.column - 1 : column,
			};
		}
		const suffix = { eval: ' (eval)', function: ' (new Function)', handler: ' (inline handler)' }[
			script?.kind as string
		];
		return { file: file + (suffix ?? ''), line, column };
	}

	/** The source file of a function, pointing at its name or start. */
	source(fn: FunctionRef): PlaceSource | undefined {
		const source = this.#sourceOf(fn);
		return source && { ...source, definition: fn };
	}

	#sourceOf(fn: FunctionRef): PlaceSource | undefined {
		const { original, script, line, column } = fn.location;
		const { file } = this.place(fn);
		const authored = original && this.sources.authored(script, original.source);
		if (original && authored) {
			const offset = authored.text.offsetAt(original.line, original.column);
			const range = { offset, length: wordLength(authored.text.content, offset) };
			return {
				key: `${file}\n${authored.text.content}`,
				file,
				text: authored.text,
				lineOffset: 0,
				isAuthored: true,
				ranges: [range],
			};
		}
		const text = this.sources.served(script);
		if (!text) return undefined;
		// Inline scripts usually start with a line break.
		const [space] = /^\s*/.exec(text.content.slice(text.offsetAt(line, column)))!;
		const offset = text.offsetAt(line, column) + space.length;
		return {
			key: script,
			file: this.servedPlace(fn).file,
			text,
			lineOffset: (this.sources.script(script)?.inline?.line ?? 1) - 1,
			isAuthored: false,
			ranges: [{ offset, length: wordLength(text.content, offset) }],
		};
	}

	/**
	 * The source code to look at for a finding: the calls that differ, or else the start of the function they're in.
	 * The recording doesn't say where in a function a call is, so this looks for the names.
	 */
	findingSource(finding: Finding): FindingSource | undefined {
		const { side } = finding;
		const caller = [finding.in, ...finding.path].find((step) => step.type === 'call')?.fn;
		const callee = finding[side] ?? finding.a ?? finding.b;
		const calls = caller && this.#differentCalls(finding, caller);
		if (calls) return { ...calls, side };
		// The start of a script says nothing, a callback is usually written where it's scheduled, and an error happens in
		// the function that it comes from.
		const { kind } = finding;
		const prefersCallee = !caller || kind === 'not-fired' || kind === 'outcome' || this.isTopLevel(caller);
		const fn = prefersCallee ? (callee ?? caller) : caller;
		const source = fn && this.source(fn);
		// A callback that only ran in B is from there, even if both versions scheduled it.
		const isFromOther = fn === callee && callee !== undefined && !finding[side];
		return source && { ...source, side: isFromOther ? (finding.a ? 'a' : 'b') : side };
	}

	#differentCalls(finding: Finding, caller: FunctionRef): PlaceSource | undefined {
		const source = this.#sourceOf(caller);
		const body = source && this.#bodyOf(caller, source);
		if (!body) return undefined;
		const callsTo = (callee: FunctionRef | undefined, isCallback: boolean): SourceRange[] => {
			if (!callee) return [];
			const name = this.#nameIn(caller, callee);
			// A direct call of a function that the finding is about as a callback is something else.
			const calls = isCallback ? [] : findCalls(source.text.content, body.start, body.end, name);
			if (calls.length > 0) return calls;
			// A function that is written inside of its caller is often called or passed on right there.
			const own = this.#sourceOf(callee);
			return own?.key === source.key
				? own.ranges.filter(({ offset }) => body.start <= offset && offset < body.end)
				: [];
		};
		const [lastCommonCall] = callsTo(finding.after, false);
		const isCallback = finding.kind === 'canceled' || finding.kind === 'not-fired';
		const calls = [finding.a, finding.b]
			.map((callee) => {
				const found = callsTo(callee, isCallback);
				const later = found.filter(({ offset }) => offset > (lastCommonCall?.offset ?? -1));
				return later.length > 0 ? later : found;
			})
			// Many calls with the same name say little about which one it was, for example `e()` in minified code.
			.flatMap((found) => (found.length <= 3 ? found : []))
			.sort((x, y) => x.offset - y.offset);
		return calls.length > 0 ? { ...source, ranges: calls } : undefined;
	}

	/** When the first recording started. */
	get recordedAt(): string | undefined {
		return this.#recordings.map(({ info }) => info.startedAt).toSorted()[0];
	}

	/** What `nextStep()` needs for a finding. */
	nextStepSources(finding: Finding): NextStepSources {
		return {
			line: this.placeToOpen(finding),
			hidingPattern: this.hidingPattern(finding),
			placeOf: (fn) => this.place(fn),
		};
	}

	/** Where to look for the reason of a finding, as part of a sentence. */
	placeToOpen(finding: Finding): Phrase {
		const source = this.findingSource(finding);
		if (!source) {
			const fn = finding.in.type === 'call' ? finding.in.fn : (finding.a ?? finding.b);
			return [fn ? this.place(fn) : 'the source'];
		}
		const { line, column } = source.text.positionAt(source.ranges[0]!.offset);
		const place = { file: source.file, line: line + source.lineOffset, column };
		const { definition } = source;
		return definition && !this.isTopLevel(definition) ? [place, ', where ', definition, ' is defined'] : [place];
	}

	/**
	 * A pattern for `--transparent` that hides a script which only one version loads. Undefined if it would also hide
	 * something in the other version, because a real difference could then disappear.
	 */
	hidingPattern({ a, b, in: place }: Finding): string | undefined {
		const fn = a ?? b;
		if (!fn || !this.isTopLevel(fn) || place.type !== 'root') return undefined;
		const path = parseUrl(fn.location.url)?.pathname ?? '';
		if (!SCRIPT_PATH.test(path)) return undefined;
		const files = this.#filesWithout(a ? this.#report.a : this.#report.b);
		return files.length === 0 || files.some((file) => file.includes(path)) ? undefined : path;
	}

	/** The files of the other version, by URL and by path in a source map. Empty if the recordings don't tell. */
	#filesWithout({ label }: ModeSummary): string[] {
		let files = this.#filesWithoutLabel.get(label);
		if (files) return files;
		// Recordings with the same label are of the same version.
		const recordings = this.#recordings.filter(({ info }) => info.label !== label);
		const scripts = new Map(
			recordings.flatMap((recording) => recording.scripts.map((script) => [script.hash + script.url, script])),
		);
		const authoredPaths = new AuthoredPaths(recordings);
		files = [...scripts.values()].flatMap((script) => [
			script.url,
			...new Set(script.functions.map((fn) => authoredPaths.pathOf(script, fn) ?? '')),
		]);
		this.#filesWithoutLabel.set(label, files);
		return files;
	}

	/** The lines to show for a finding. */
	findingExcerpt(
		finding: Finding,
		options: ExcerptOptions,
	): { source: FindingSource; lines: ExcerptLine[] } | undefined {
		const source = this.findingSource(finding);
		if (!source) return undefined;
		const lines = excerpt(source.text, source.ranges, options);
		return {
			source,
			lines: lines.map(({ line, parts }) => ({ line: line + source.lineOffset, parts: parts.map(printableCode) })),
		};
	}

	/** The name that a callee has in the file of its caller. */
	#nameIn(caller: FunctionRef, callee: FunctionRef): string {
		return (caller.location.original && callee.location.original?.name) || callee.name;
	}

	#bodyOf(fn: FunctionRef, source: PlaceSource): { start: number; end: number } | undefined {
		const { original, script } = fn.location;
		const record = this.sources.record(fn);
		const authored = original && this.sources.authored(script, original.source);
		if (!authored) return record;
		const found = authored.functionAt(source.ranges[0]!.offset, record?.kind);
		return found && { start: found.headEnd, end: found.end };
	}

	#urlPath(url: string): string {
		const parsed = parseUrl(url);
		if (!parsed || !/^https?:$/.test(parsed.protocol)) return printable(url, 100) || '(unknown script)';
		const isOwnFile = this.#origins.has(parsed.origin) && parsed.pathname !== '/';
		return printable((isOwnFile ? '' : parsed.host) + parsed.pathname);
	}
}

/** `file:line:column` */
export function formatPlace({ file, line, column }: Place): string {
	return `${file}:${line}:${column}`;
}

/** The same without the folders, for example `cart.ts:20:1`. */
export function formatShortPlace({ file, ...position }: Place): string {
	// `example.com/ (inline script)` has no name after the slash.
	return formatPlace({ file: file.replace(/^.*\/(?=[^/\s])/, ''), ...position });
}

/** A path relative to the project, as far as the source map tells. Bundlers add prefixes such as `webpack://app/./`. */
export function authoredPath(source: string): string {
	return source
		.replace(/^webpack:\/\/[^/]*\//, '')
		.replace(/\?.*$/s, '')
		.replace(/^(\.{1,2}\/)+/, '');
}

/**
 * Makes text from the traced application safe to print. Control characters could forge lines of the report or change
 * the colors of a terminal, and invisible ones can hide text or change the reading direction.
 */
export function printable(text: string, maxLength: number = 200): string {
	const cut = text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
	// The two excluded characters are harmless joiners, which emoji and some languages need.
	return cut.replace(
		/(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
		(character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
	);
}

/** The same for source code, which can contain tabs and be long. */
export function printableCode(code: string): string {
	return code
		.split('\t')
		.map((part) => printable(part, Infinity))
		.join('\t');
}

export function parseUrl(url: string): URL | undefined {
	return URL.canParse(url) ? new URL(url) : undefined;
}

/** Length of the identifier or keyword at an offset, or 1 for anything else. */
function wordLength(text: string, offset: number): number {
	const word = /[#\p{ID_Continue}$]+/uy;
	word.lastIndex = offset;
	return word.exec(text)?.[0].length ?? 1;
}
