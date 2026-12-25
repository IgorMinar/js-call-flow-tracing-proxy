/** Rules that hide the code of well-known frameworks from a comparison. */

import type { FunctionKind, FunctionRecord, ScriptRecord } from '../trace/types.ts';
import { isBundlerHelper } from './bundler-helpers.ts';
import type { TransparentRule } from './compare.ts';

/** A text or a function name that only the runtime of Web Fragments has. */
interface Marker {
	/** Texts that minifiers keep. */
	text: RegExp;
	/** Whether it proves that this is Web Fragments. The others only show how far its code goes. */
	isProof: boolean;
	/** Whether it's in one of the two classes at the end of the runtime. Minifiers can swap them. */
	isAtEnd?: boolean;
}

/** Code of Web Fragments that is always together in a bundle. */
interface Part {
	markers: Marker[];
	/** Functions that have these names in code that isn't minified. */
	names: Set<string>;
}

const RUNTIME: Part = {
	markers: [
		{ text: /\breframed:(?:initialized|references|metadata|navigate)/g, isProof: true },
		{ text: /\bWeb Fragments: reframed/g, isProof: true },
		{ text: /\bweb-fragments:loaded\b/g, isProof: true },
		{ text: /@layer web-fragments-defaults\b/g, isProof: true },
		{ text: /<web-fragment-host> is missing\b/g, isProof: true, isAtEnd: true },
		{ text: /<web-fragment> (?:is missing|contains a)\b/g, isProof: true, isAtEnd: true },
		{ text: /\bwf-html, ?wf-head, ?wf-body\b/g, isProof: true },
		{ text: /\bwf-(?:document|html|head|body)\b/g, isProof: false },
		{ text: /\.whenDefined\(\s*["'`]web-fragment-host["'`]/g, isProof: false, isAtEnd: true },
		// `writable-dom`, which is a part of the runtime.
		{ text: /createHTMLDocument\(\s*(?:""|''|``)\s*\)/g, isProof: false },
		{ text: /<!DOCTYPE html><body><template>/g, isProof: false },
	],
	names: new Set([
		'reframedDomInsertion',
		'executeScriptsInPiercedFragment',
		'attachScriptsToIframe',
		'patchSpecialHtmlElement',
		'initializeMainContext',
		'initializeMainContextPatchesInFrame',
		'monkeyPatchDOMInsertionMethods',
		'monkeyPatchMiscNodeMethods',
		'monkeyPatchHistoryAPI',
		'initializeIFrameContext',
		'setInternalReference',
		'getInternalReference',
		'warnAboutNamedIframes',
		'reframeWithFetch',
		'reframeFromTarget',
		'createWritableDOMStream',
		'redirectSheetMutations',
		'initializeWebFragments',
	]),
};

/**
 * The module for iframes in a fragment, which the runtime only loads if a fragment needs it. So it's a script of its own.
 * If a bundler puts it into the same file, it can be anywhere, with the application's code between it and the runtime.
 */
const NESTED_IFRAMES: Part = {
	markers: [
		{ text: /\bwf-iframe-/g, isProof: true },
		{ text: /\biframe\[name\], ?slot\b/g, isProof: true },
		{ text: /\bslot\[name\^=/g, isProof: true },
		{ text: /\bprojectExisting\s*:/g, isProof: true },
		// The last function.
		{ text: /\{[^{}]*\binsertBefore\b[^{}]*\breplaceChild\b[^{}]*\}\s*=\s*Node\.prototype\b/g, isProof: false },
	],
	names: new Set(['prepareNestedIframes', 'syncProjectedIframes', 'createNestedIframes', 'patchReferenceNodeMethods']),
};

/**
 * The files of the package: installed, prepared by Vite's development server, or in the repository of Web Fragments
 * itself.
 */
const PACKAGE = /(?:^|\/)(?:(?:node_modules|packages)\/web-fragments\/(?:dist|src)\/|\.vite\/deps\/web-fragments\.js$)/;

/** An application can mention one of the texts, but hardly several of them close together. */
const MIN_PROOFS = 3;
/** The runtime has no part of this length without a marker. In characters. */
const MAX_GAP = 16_000;
/**
 * Small functions right before or after the runtime that belong to it: its `assert()`, a bundler's CommonJS wrapper,
 * `initializeWebFragments()` and some more.
 */
const HELPERS = [
	/console\.assert\(/,
	/\bexports:\s*\{\s*\}/,
	// All of `initializeWebFragments()`. Minifiers can also move it into a function of the application, which has more.
	/^(?:function\b[^(]*\(\s*\)|\(\s*\)\s*=>)\s*\{?(?:\s*(?:window\.)?customElements\.define\(\s*["'`]web-fragment(?:-host)?["'`][^()]*\)[\s;,]*)+\}?$/,
	// `placeholderInParent()` and `syncRootOf()`, for iframes in a fragment.
	/\.get\([\w$]+\)[^;,{}]*\.placeholder\b|\.getRootNode\.call\(/,
	// All of `isBoundFragment()`, as a function or an arrow function. Applications also check whether an element has a `src`.
	/^(?:function\b[^(]*)?\(?\s*(?<element>[\w$]+)\s*\)?\s*(?:=>)?\s*(?:\{\s*return\b)?\s*!\s*\k<element>\.getAttribute\(\s*["'`]src["'`]\s*\)[;\s]*\}?$/,
];
const MAX_HELPER_DISTANCE = 300;
/** Members of the last class can be behind the last marker. */
const CLASS_MEMBERS = new Set<FunctionKind>([
	'method',
	'constructor',
	'get',
	'set',
	'field',
	'static-field',
	'static-block',
]);
const MAX_HELPER_LENGTH = 400;

/**
 * A text in `initializeWebFragments()`. Minifiers move this function to its only call, so the application's code can be
 * between it and the rest of the runtime.
 */
const INITIALIZER = /\bthis copy of web-fragments didn't register\b/g;
const MAX_INITIALIZER_LENGTH = 1200;

/**
 * Hides the runtime of Web Fragments, so that an application with it can be compared with the same application without
 * it. The runtime is recognized by the path of its files, if the URL or a source map has it, and by its content. It's
 * usually part of the application's own bundle, where its functions have other names in every build.
 *
 * ```ts
 * compareRecordings(without, withFragments, { transparent: webFragments() });
 * ```
 */
export function webFragments(): TransparentRule {
	const runtimes = new Map<string, Set<number>>();
	return (script, fn, { readSource, authoredPath }) => {
		if (isInPackage(script.url) || isInPackage(authoredPath() ?? '')) return true;
		let functions = runtimes.get(script.hash);
		if (!functions) runtimes.set(script.hash, (functions = findCode(script, readSource(script.hash) ?? '')));
		return functions.has(fn.index);
	};
}

/** Presets by the name that people use to select them. */
export const PRESETS: Record<string, () => TransparentRule> = { 'web-fragments': webFragments };

function isInPackage(path: string): boolean {
	return PACKAGE.test(path.replace(/[?#].*$/s, ''));
}

interface TextRange {
	start: number;
	end: number;
}

interface RuntimeText {
	/** From the first to the last marker. */
	range: TextRange;
	/** Markers in functions that a minifier moved to their only call, which is in the application's code. */
	moved: TextRange[];
}

/** A script that does nothing else than to start the runtime. */
const STARTER =
	/^\s*import\s*\{\s*initializeWebFragments(?:\s+as\s+(?<alias>[\w$]+))?\s*\}\s*from\s*["'][^"']+["'];?\s*(?:\k<alias>|initializeWebFragments)\(\s*\);?\s*$/;

/** Returns the indexes of the functions that are only there because of Web Fragments. */
function findCode(script: ScriptRecord, source: string): Set<number> {
	if (script.functions.length === 1) return new Set(STARTER.test(withoutComments(source)) ? [0] : []);
	const runtime = findRuntime(script, source);
	if (runtime.size === 0) return runtime;
	const others = script.functions.filter(({ index, kind }) => !runtime.has(index) && kind !== 'toplevel');
	// The published package has nothing else than the runtime and what its bundler added.
	if (others.every((fn) => isBundlerHelper(script, fn, source))) runtime.add(0);
	return runtime;
}

function withoutComments(source: string): string {
	return source.replaceAll(/\/\*.*?\*\/|^\s*\/\/[^\n]*$/gms, '');
}

/** Returns the indexes of the functions that belong to the runtime of Web Fragments. */
function findRuntime({ functions }: ScriptRecord, source: string): Set<number> {
	const runtime = new Set<number>();
	const isSmall = ({ start, end }: TextRange): boolean => end - start <= MAX_HELPER_LENGTH;
	const texts = [RUNTIME, NESTED_IFRAMES].flatMap((part) => findRuntimeTexts(part, functions, source));
	if (texts.length > 0) for (const { index } of findInitializer(functions, source)) runtime.add(index);
	for (const { range, moved } of texts) {
		/** The functions around the runtime: the top level, and in some bundles a function for each module. */
		const containers = functions.filter((fn) => isAround(range, fn));
		const siblings = functions.filter(({ parent }) => parent === containers.at(-1)?.index);
		const isHelper = (fn: TextRange): boolean =>
			isSmall(fn) && HELPERS.some((helper) => helper.test(source.slice(fn.start, fn.end)));
		let { start, end } = range;
		/** Without what is between the runtime and its helpers, which can be the application's code. */
		const own = new Set<FunctionRecord>();
		for (const fn of siblings) {
			if (fn.start >= end + MAX_HELPER_DISTANCE) break;
			// Before a member of another class, there's the `{` of that class.
			const isInClass = CLASS_MEMBERS.has(fn.kind) && !source.slice(end, fn.start).includes('{');
			if (fn.end <= start || (fn.start >= end && !isInClass && !isHelper(fn))) continue;
			own.add(fn);
			end = Math.max(end, fn.end);
		}
		for (const fn of siblings.reverse()) {
			if (fn.end <= start - MAX_HELPER_DISTANCE) break;
			if (!own.has(fn) && (fn.start >= end || !isHelper(fn))) continue;
			own.add(fn);
			start = Math.min(start, fn.start);
		}
		const isContainer = new Set(containers);
		for (const fn of functions) {
			const isMoved = isSmall(fn) && moved.some((marker) => isAround(marker, fn));
			if (isMoved && !isContainer.has(fn)) runtime.add(fn.index);
			// A function comes after the ones around it.
			if (own.has(functions[fn.parent]!)) own.add(fn);
		}
		for (const { index } of own) runtime.add(index);
		// A container that has nothing else is part of the runtime too.
		for (const { index } of containers.reverse()) {
			if (functions.some((fn) => fn.parent === index && !runtime.has(fn.index))) break;
			runtime.add(index);
		}
	}
	return runtime;
}

/** Returns `initializeWebFragments()` and the functions in it. */
function findInitializer(functions: FunctionRecord[], source: string): FunctionRecord[] {
	return [...source.matchAll(INITIALIZER)].flatMap(({ index }) => {
		const initializer = functions.findLast((fn) => isAround({ start: index, end: index }, fn))!;
		const isWhole = initializer.end - initializer.start <= MAX_INITIALIZER_LENGTH;
		return isWhole ? functions.filter((fn) => isAround(fn, initializer)) : [];
	});
}

function isAround(inner: TextRange, { start, end }: TextRange): boolean {
	return start <= inner.start && end >= inner.end;
}

function findRuntimeTexts({ markers, names }: Part, functions: FunctionRecord[], source: string): RuntimeText[] {
	const found: (TextRange & { proof: string | undefined; isAtEnd: boolean })[] = [];
	for (const { text, isProof, isAtEnd = false } of markers) {
		for (const match of source.matchAll(text)) {
			const start = match.index;
			found.push({ start, end: start + match[0].length, proof: isProof ? match[0] : undefined, isAtEnd });
		}
	}
	for (const { name, start, end } of functions) {
		if (names.has(name)) found.push({ start, end, proof: name, isAtEnd: false });
	}
	found.sort((a, b) => a.start - b.start);

	const groups: (typeof found)[] = [];
	let groupEnd = -Infinity;
	for (const marker of found) {
		if (marker.start - groupEnd > MAX_GAP) groups.push([]);
		groups.at(-1)!.push(marker);
		groupEnd = Math.max(groupEnd, marker.end);
	}
	return groups
		.filter((group) => new Set(group.flatMap(({ proof }) => proof ?? [])).size >= MIN_PROOFS)
		.map((group) => {
			const last = group.findLastIndex(({ isAtEnd }) => isAtEnd);
			const ordered = last === -1 ? group : group.slice(0, last + 1);
			const end = Math.max(...ordered.map((marker) => marker.end));
			return { range: { start: group[0]!.start, end }, moved: group.slice(ordered.length) };
		});
}

/**
 * What a framework changes on purpose about values, as a function that turns its version of a value into the original.
 * `--explain` uses it to compare them.
 */
export const PRESET_VALUES: Readonly<Record<keyof typeof PRESETS, (value: string) => string>> = {
	// The document element, head and body of a fragment have other names.
	'web-fragments': (value) => value.replace(/^<wf-(?=(?:html|head|body)\b)/, '<'),
};
