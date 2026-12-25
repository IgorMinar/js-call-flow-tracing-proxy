/**
 * Matches the functions of all recordings, so that the same function has the same label everywhere.
 *
 * Functions are matched by their content. URLs differ between the modes, names are different in every minified build,
 * and positions move with every edit, so none of them can identify a function. The first tier that finds a match wins:
 *
 * 1. The same script.
 * 2. The same text, if no other function has it.
 * 3. The same syntax without names, if no other function has it. Minifiers rename variables, but keep the rest.
 * 4. The same syntax in the same matched parent, in the same order.
 * 5. The same name in the same matched parent, if the scripts have kept their names.
 * 6. The only function that is left between two matched neighbors in the same matched parent.
 * 7. Several functions that are left between two matched neighbors, in the same order, if both sides have the same kinds
 *    of functions with the same names there.
 *
 * The last three are for functions that changed.
 *
 * The top levels of two different scripts are matched if the scripts have the most functions in common, or else if they
 * have the same code with other data. What is left is matched by the address.
 */

import { FunctionIndex, LabelTable, type IsTransparent } from '../trace/labels.ts';
import { withoutVersion } from '../trace/names.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';

export interface FunctionSource {
	script: ScriptRecord;
	fn: FunctionRecord;
}

export interface FunctionCatalog {
	labels: LabelTable;
	/** For each recording, in the order of the arguments, the labels of its function ids. */
	indexes: FunctionIndex[];
	/** For each group of recordings, the function that has a label in that group. */
	sources: Map<number, FunctionSource>[];
}

/** Labels the functions of several groups of recordings, for example one group for each mode. */
export function matchFunctions(groups: Recording[][], isTransparent: IsTransparent = () => false): FunctionCatalog {
	const readSource = (hash: string): string | undefined => {
		for (const recording of groups.flat()) {
			const source = recording.readSource(hash);
			if (source !== undefined) return source;
		}
		return undefined;
	};
	const matcher = new FunctionMatcher(isTransparent, readSource);
	const indexes: FunctionIndex[] = [];
	const sources = groups.map((recordings) => {
		const sourcesOfGroup = new Map<number, FunctionSource>();
		for (const { scripts } of recordings) {
			matcher.addRecording(scripts);
			indexes.push(new FunctionIndex(scripts, (script) => matcher.labelsOf(script)));
			for (const script of scripts) {
				const labels = matcher.labelsOf(script);
				script.functions.forEach((fn, index) => {
					const label = labels[index]!;
					if (!sourcesOfGroup.has(label)) sourcesOfGroup.set(label, { script, fn });
				});
			}
		}
		return sourcesOfGroup;
	});
	return { labels: matcher.labels, indexes, sources };
}

class FunctionMatcher {
	readonly labels: LabelTable = new LabelTable();
	/** The labels of every script so far, by content. */
	#scripts: Map<string, { script: ScriptRecord; labels: Int32Array }> = new Map();
	#isTransparent: IsTransparent;
	#readSource: (hash: string) => string | undefined;
	/** By the hash of the script. */
	#codeWithoutData: Map<string, string> = new Map();

	constructor(isTransparent: IsTransparent, readSource: (hash: string) => string | undefined) {
		this.#isTransparent = isTransparent;
		this.#readSource = readSource;
	}

	labelsOf(script: ScriptRecord): Int32Array {
		return this.#scripts.get(contentKey(script))!.labels;
	}

	addRecording(scripts: ScriptRecord[]): void {
		const added = new Map(scripts.map((script) => [contentKey(script), script]));
		// By the label of the top level. A server can put other data into a script for each request, and then every recording
		// has another version of it. Together, they would have each function several times.
		const known = new Map<number, ScriptRecord>();
		for (const { script, labels } of this.#scripts.values()) known.set(labels[0]!, script);
		for (const [key, { labels }] of this.#scripts) if (added.has(key)) known.delete(labels[0]!);
		this.#addOlderVersions(known, added);
		for (const key of this.#scripts.keys()) added.delete(key);
		if (added.size === 0) return;

		const tableA = new FunctionTable([...known.values()]);
		const tableB = new FunctionTable([...added.values()]);
		new TableMatcher(tableA, tableB, (script) => this.#withoutData(script)).run();
		tableB.scripts.forEach(({ script, first }, position) => {
			const labels = new Int32Array(script.functions.length);
			script.functions.forEach((fn, index) => {
				const partner = tableB.partners[first + index]!;
				const transparent = this.#isTransparent(script, fn);
				if (partner === -1) {
					labels[index] = this.labels.addFunction(script, fn, transparent);
					return;
				}
				const label = this.#labelInTable(tableA, partner);
				const entry = this.labels.labels[label]!;
				if (entry.type === 'function' && transparent) entry.transparent = true;
				labels[index] = label;
			});
			this.#scripts.set(contentKey(tableB.scripts[position]!.script), { script, labels });
		});
	}

	/**
	 * The recording can have the newest version of a script, but not all functions of an older one. They can be in a new
	 * script now, if the modes have them in different files, and no recording of this mode had that file before.
	 */
	#addOlderVersions(known: Map<number, ScriptRecord>, added: Map<string, ScriptRecord>): void {
		const entries = [...this.#scripts.entries()].reverse();
		const found = new Set<number>();
		for (const [key, { script, labels }] of entries) {
			if (added.has(key) || known.get(labels[0]!) === script) for (const label of labels) found.add(label);
		}
		for (const [, { script, labels }] of entries) {
			const hasOthers = labels.some((label) => !found.has(label));
			if (hasOthers && !known.has(labels[0]!)) known.set(labels[0]!, script);
		}
	}

	#withoutData({ hash }: ScriptRecord): string {
		let code = this.#codeWithoutData.get(hash);
		if (code === undefined) {
			const source = this.#readSource(hash);
			code = source === undefined ? hash : withoutData(source);
			this.#codeWithoutData.set(hash, code);
		}
		return code;
	}

	#labelInTable(table: FunctionTable, position: number): number {
		const { script, first } = table.scripts[table.scriptOf[position]!]!;
		return this.labelsOf(script)[position - first]!;
	}
}

/** The number of functions is part of the key only as a safeguard. The same text always has the same functions. */
function contentKey(script: ScriptRecord): string {
	return `${script.hash} ${script.functions.length}`;
}

/** The functions of several scripts in one list. */
class FunctionTable {
	scripts: { script: ScriptRecord; first: number }[];
	functions: FunctionRecord[] = [];
	/** Position of the function's script in `scripts`. */
	scriptOf: number[] = [];
	/** Position of the enclosing function in `functions`, or -1. */
	parents: number[] = [];
	/** Positions of the functions directly in this one. */
	children: number[][] = [];
	/** Position of the matched function in the other table, or -1. */
	partners: Int32Array;

	constructor(scripts: ScriptRecord[]) {
		this.scripts = scripts.map((script, position) => {
			const first = this.functions.length;
			for (const fn of script.functions) {
				this.functions.push(fn);
				this.scriptOf.push(position);
				this.parents.push(fn.parent === -1 ? -1 : first + fn.parent);
				this.children.push([]);
				if (fn.parent !== -1) this.children[first + fn.parent]!.push(first + fn.index);
			}
			return { script, first };
		});
		this.partners = new Int32Array(this.functions.length).fill(-1);
	}
}

class TableMatcher {
	#a: FunctionTable;
	#b: FunctionTable;
	#codeOf: (script: ScriptRecord) => string;
	/** Pairs of scripts in which the same function has the same name, so no minifier has renamed it in between. */
	#pairsWithNames: Set<string> = new Set();

	/** `codeOf` returns the code of a script without its data. */
	constructor(a: FunctionTable, b: FunctionTable, codeOf: (script: ScriptRecord) => string) {
		this.#a = a;
		this.#b = b;
		this.#codeOf = codeOf;
	}

	run(): void {
		this.#matchUnique((fn) => `${fn.kind} ${fn.end - fn.start} ${fn.textHash}`);
		this.#matchUnique((fn) => shapeKey(fn));
		this.#matchScriptsByFunctions();
		this.#matchScriptsWithOtherData();
		this.#matchScriptsByAddress();
		this.#findPairsWithNames();
		while (this.#matchSiblings() || this.#matchChangedSiblings() || this.#matchSequences());
	}

	#match(a: number, b: number): void {
		this.#a.partners[a] = b;
		this.#b.partners[b] = a;
	}

	/** Matches functions that have the same key, if no other function on either side has it. */
	#matchUnique(keyOf: (fn: FunctionRecord) => string): void {
		const unique = (table: FunctionTable): Map<string, number> => {
			const Repeated = -1;
			const positions = new Map<string, number>();
			table.functions.forEach((fn, position) => {
				if (table.partners[position] !== -1) return;
				const key = keyOf(fn);
				positions.set(key, positions.has(key) ? Repeated : position);
			});
			return positions;
		};
		const positionsB = unique(this.#b);
		for (const [key, a] of unique(this.#a)) {
			const b = positionsB.get(key) ?? -1;
			if (a !== -1 && b !== -1) this.#match(a, b);
		}
	}

	/** Matches the top levels of scripts, starting with the pair that has the most functions in common. */
	#matchScriptsByFunctions(): void {
		const common = new Map<string, { a: number; b: number; count: number; size: number }>();
		this.#a.partners.forEach((b, a) => {
			if (b === -1) return;
			const pair = { a: this.#a.scriptOf[a]!, b: this.#b.scriptOf[b]!, count: 0, size: 0 };
			const key = `${pair.a} ${pair.b}`;
			const known = common.get(key) ?? pair;
			known.count++;
			known.size += sizeInScript(this.#a.functions[a]!);
			common.set(key, known);
		});
		const sizeOf = (table: FunctionTable, script: number): number =>
			table.scripts[script]!.script.functions.reduce((size, fn) => size + sizeInScript(fn), 0);
		// Without the top level.
		const countOf = (table: FunctionTable, script: number): number =>
			table.scripts[script]!.script.functions.length - 1;
		for (const { a, b, count, size } of [...common.values()].sort((x, y) => y.count - x.count)) {
			const smaller = Math.min(sizeOf(this.#a, a), sizeOf(this.#b, b));
			const fewer = Math.min(countOf(this.#a, a), countOf(this.#b, b));
			if (size >= smaller * MIN_COMMON_CODE || count >= fewer * MIN_COMMON_FUNCTIONS) this.#matchTopLevels(a, b);
		}
	}

	/**
	 * Matches scripts that have the same code with other data, such as an inline script that a server writes for each
	 * request. If a micro-frontend is loaded into a page, instead of being a page of its own, its inline scripts have
	 * another address, and code inserts them. If one mode has more of them, the last ones are new.
	 */
	#matchScriptsWithOtherData(): void {
		const codeOf = (script: ScriptRecord): string => `${script.kind} ${this.#codeOf(script)}`;
		const codeAndAddressOf = (script: ScriptRecord): string => `${codeOf(script)} ${withoutVersion(script.url)}`;
		const codeOrFileOf = (script: ScriptRecord): string => (isFile(script) ? codeAndAddressOf : codeOf)(script);
		for (const keyOf of [codeAndAddressOf, codeOrFileOf]) {
			for (const [scriptsA, scriptsB] of this.#findSimilarScripts(keyOf)) {
				scriptsB.slice(0, scriptsA.length).forEach((b, index) => this.#matchTopLevels(scriptsA[index]!, b));
			}
		}
	}

	/**
	 * Matches scripts that have nothing in common but their address, such as a page's only inline script. An address is no
	 * proof, so this is only for scripts that nothing else matched.
	 */
	#matchScriptsByAddress(): void {
		const keyOf = (script: ScriptRecord): string => `${script.kind} ${originOf(script)} ${withoutVersion(script.url)}`;
		for (const [scriptsA, scriptsB] of this.#findSimilarScripts(keyOf)) {
			// With a different number of inline scripts there is no telling which one is new.
			if (scriptsA.length !== scriptsB.length) continue;
			scriptsA.forEach((a, index) => this.#matchTopLevels(a, scriptsB[index]!));
		}
	}

	/** Lists the scripts of both sides that have the same key and no partner yet. */
	#findSimilarScripts(keyOf: (script: ScriptRecord) => string): [number[], number[]][] {
		const scriptsByKey = ({ scripts, partners }: FunctionTable): Map<string, number[]> => {
			const isLeft = ({ script, first }: FunctionTable['scripts'][0]): boolean =>
				script.functions.length > 0 && partners[first] === -1;
			const left = [...scripts.keys()].filter((position) => isLeft(scripts[position]!));
			return Map.groupBy(left, (position) => keyOf(scripts[position]!.script));
		};
		const scriptsB = scriptsByKey(this.#b);
		return [...scriptsByKey(this.#a)].map(([key, scriptsA]) => [scriptsA, scriptsB.get(key) ?? []]);
	}

	#matchTopLevels(scriptA: number, scriptB: number): void {
		const a = this.#a.scripts[scriptA]!.first;
		const b = this.#b.scripts[scriptB]!.first;
		if (this.#a.partners[a] === -1 && this.#b.partners[b] === -1) this.#match(a, b);
	}

	/** Matches functions with the same syntax whose parents are matched. */
	#matchSiblings(): boolean {
		const group = (table: FunctionTable, parentOf: (parent: number) => number): Map<string, number[]> => {
			const groups = new Map<string, number[]>();
			table.functions.forEach((fn, position) => {
				const parent = table.parents[position]!;
				if (table.partners[position] !== -1 || parent === -1 || table.partners[parent] === -1) return;
				const key = `${parentOf(parent)} ${shapeKey(fn)}`;
				const siblings = groups.get(key);
				if (siblings) siblings.push(position);
				else groups.set(key, [position]);
			});
			return groups;
		};
		const siblingsB = group(this.#b, (parent) => parent);
		const around = this.#partnersAround();
		let hasChanged = false;
		for (const [key, positionsA] of group(this.#a, (parent) => this.#a.partners[parent]!)) {
			const positionsB = siblingsB.get(key);
			if (!positionsB) continue;
			if (positionsA.length === positionsB.length) {
				positionsA.forEach((a, index) => this.#match(a, positionsB[index]!));
				hasChanged = true;
				continue;
			}
			for (const a of positionsA) {
				const lowest = around.before[a]!;
				const highest = around.after[a]!;
				const candidates = positionsB.filter((b) => this.#b.partners[b] === -1 && b > lowest && b < highest);
				if (candidates.length !== 1) continue;
				this.#match(a, candidates[0]!);
				hasChanged = true;
			}
		}
		return hasChanged;
	}

	/** For every function in A, the partners of the closest matched functions before and after it in its script. */
	#partnersAround(): { before: Float64Array; after: Float64Array } {
		const { partners, scriptOf } = this.#a;
		const before = new Float64Array(partners.length).fill(-1);
		const after = new Float64Array(partners.length).fill(Infinity);
		for (let a = 1; a < partners.length; a++) {
			if (scriptOf[a - 1] === scriptOf[a]) before[a] = partners[a - 1] === -1 ? before[a - 1]! : partners[a - 1]!;
		}
		for (let a = partners.length - 2; a >= 0; a--) {
			if (scriptOf[a + 1] === scriptOf[a]) after[a] = partners[a + 1] === -1 ? after[a + 1]! : partners[a + 1]!;
		}
		return { before, after };
	}

	#findPairsWithNames(): void {
		const pairs = new Map<string, { equal: number; total: number }>();
		this.#a.partners.forEach((b, a) => {
			const nameA = this.#a.functions[a]!.name;
			const nameB = this.#b.functions[b]?.name;
			if (!nameA || !nameB) return;
			const key = this.#scriptPair(a, b);
			const count = pairs.get(key) ?? { equal: 0, total: 0 };
			count.total++;
			if (nameA === nameB) count.equal++;
			pairs.set(key, count);
		});
		for (const [key, { equal, total }] of pairs) {
			if (equal / total >= MIN_EQUAL_NAMES) this.#pairsWithNames.add(key);
		}
	}

	#scriptPair(a: number, b: number): string {
		return `${this.#a.scriptOf[a]} ${this.#b.scriptOf[b]}`;
	}

	/** Matches functions that changed, by their name or their place among the functions with the same parent. */
	#matchChangedSiblings(): boolean {
		let hasChanged = false;
		this.#a.partners.forEach((parentB, parentA) => {
			if (parentB === -1) return;
			const hasNames = this.#pairsWithNames.has(this.#scriptPair(parentA, parentB));
			const matchBy = (keysA: Map<string, number>, keysB: Map<string, number>): void => {
				for (const [key, a] of keysA) {
					const b = keysB.get(key);
					if (b === undefined) continue;
					this.#match(a, b);
					hasChanged = true;
				}
			};
			if (hasNames) matchBy(uniqueNames(this.#a, parentA), uniqueNames(this.#b, parentB));
			matchBy(
				uniquePlaces(this.#a, parentA, hasNames, (sibling) => this.#a.partners[sibling]!),
				uniquePlaces(this.#b, parentB, hasNames, (sibling) => sibling),
			);
		});
		return hasChanged;
	}

	/**
	 * Matches several changed functions in a row, such as the `load()` methods of a list of routes. It's the last resort,
	 * because nothing but their number, order and kind says that they belong together.
	 */
	#matchSequences(): boolean {
		let hasChanged = false;
		this.#a.partners.forEach((parentB, parentA) => {
			if (parentB === -1) return;
			const hasNames = this.#pairsWithNames.has(this.#scriptPair(parentA, parentB));
			const gapsB = gapsBetweenPartners(this.#b, parentB, (sibling) => sibling);
			for (const [place, gapA] of gapsBetweenPartners(this.#a, parentA, (sibling) => this.#a.partners[sibling]!)) {
				const gapB = gapsB.get(place) ?? [];
				const kinds = (table: FunctionTable, gap: number[]): string =>
					gap
						.map((position) => table.functions[position]!)
						.map(({ kind, arity, name }) => `${kind} ${arity} ${hasNames ? name : name !== ''}`)
						.join();
				if (gapA.length !== gapB.length || kinds(this.#a, gapA) !== kinds(this.#b, gapB)) continue;
				gapA.forEach((a, index) => this.#match(a, gapB[index]!));
				hasChanged = true;
			}
		});
		return hasChanged;
	}
}

/** Below this share of the functions' code, it's a coincidence that two scripts have a function in common, like `() => {}`. */
const MIN_COMMON_CODE = 0.05;
/** The same for their number, because in a small script, the only function that changed can be most of the code. */
const MIN_COMMON_FUNCTIONS = 0.5;

/** The length of a function. The top level has none, because it's the whole script. */
function sizeInScript({ parent, start, end }: FunctionRecord): number {
	return parent === -1 ? 0 : end - start;
}

/** Below this share, equal names are a coincidence: minifiers use the same few names in every build. */
const MIN_EQUAL_NAMES = 0.9;

/** Functions without a partner, by their kind and name, if no other function in this parent has the same. */
function uniqueNames(table: FunctionTable, parent: number): Map<string, number> {
	return uniqueBy(table, parent, (_, { kind, name }) => (name ? `${kind} ${name}` : undefined));
}

/** Functions without a partner that are the only one between two siblings with a partner, by these siblings. */
function uniquePlaces(
	table: FunctionTable,
	parent: number,
	hasNames: boolean,
	idOf: (sibling: number) => number,
): Map<string, number> {
	const places = new Map<number, string>();
	for (const [place, gap] of gapsBetweenPartners(table, parent, idOf)) {
		if (gap.length === 1) places.set(gap[0]!, place);
	}
	return uniqueBy(table, parent, (position, { kind, arity, name }) => {
		const place = places.get(position);
		return place === undefined ? undefined : `${place} ${kind} ${arity} ${hasNames ? name : ''}`;
	});
}

/** The functions without a partner between two siblings with a partner, by these siblings. */
function gapsBetweenPartners(
	table: FunctionTable,
	parent: number,
	idOf: (sibling: number) => number,
): Map<string, number[]> {
	const gaps = new Map<string, number[]>();
	let before = 'start';
	let gap: number[] = [];
	const endGap = (after: string): void => {
		if (gap.length > 0) gaps.set(`${before} ${after}`, gap);
		before = after;
		gap = [];
	};
	for (const sibling of table.children[parent]!) {
		if (table.partners[sibling] === -1) gap.push(sibling);
		else endGap(String(idOf(sibling)));
	}
	endGap('end');
	return gaps;
}

/** Finds the functions without a partner in `parent` that have a key which no other one has. */
function uniqueBy(
	table: FunctionTable,
	parent: number,
	keyOf: (position: number, fn: FunctionRecord) => string | undefined,
): Map<string, number> {
	const positions = new Map<string, number>();
	const repeated = new Set<string>();
	for (const position of table.children[parent]!) {
		if (table.partners[position] !== -1) continue;
		const key = keyOf(position, table.functions[position]!);
		if (key === undefined) continue;
		if (positions.has(key)) repeated.add(key);
		positions.set(key, position);
	}
	for (const key of repeated) positions.delete(key);
	return positions;
}

/** Whether a script has an address of its own. All others have the address of the page. */
function isFile({ kind, inline }: ScriptRecord): boolean {
	return (kind === 'script' || kind === 'module') && !inline;
}

/** Tells the inline scripts in the HTML from those that code inserts. */
function originOf({ inline }: ScriptRecord): 'html' | 'code' | undefined {
	// In HTML, there's always a tag before the script.
	return inline && (inline.line === 1 && inline.column === 1 ? 'code' : 'html');
}

const LITERALS =
	/"[^"\\\n]*(?:\\.[^"\\\n]*)*"|'[^'\\\n]*(?:\\.[^'\\\n]*)*'|`[^`\\$]*(?:(?:\\.|\$(?!\{))[^`\\$]*)*`|(?<![\w$])(?:-?\.?\d[\w.]*|true|false|null)\b/gs;
/** Lists and objects that only have literals. */
const DATA = /\[[0,]*\]|\{(?:[\w$]+:0,?)*\}/g;

/** Replaces the data in a script, because a server can write other data into it for each request. */
function withoutData(source: string): string {
	let code = source.replace(LITERALS, '0').replace(/\s+/g, '');
	for (let previous = ''; code !== previous;) {
		previous = code;
		code = code.replace(DATA, '0');
	}
	return code;
}

function shapeKey(fn: FunctionRecord): string {
	return `${fn.kind} ${fn.arity} ${fn.shapeHash}`;
}
