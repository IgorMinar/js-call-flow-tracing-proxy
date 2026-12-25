/**
 * Labels: the numbers that say what a node of a causal tree is, such as which function or which kind of callback.
 *
 * Function ids can't do that, because they depend on the order in which a page loaded its scripts. Trees that share a
 * `LabelTable` can be compared by comparing numbers.
 */

import type { FunctionRecord, ScriptRecord } from './types.ts';

export type Label =
	| { type: 'text'; text: string }
	| { type: 'function'; script: ScriptRecord; fn: FunctionRecord; transparent: boolean };

/** Says whether a function belongs to a framework or library that should be hidden. What it calls moves to its caller. */
export type IsTransparent = (script: ScriptRecord, fn: FunctionRecord) => boolean;

export class LabelTable {
	/** All labels by number. Number 0 is never used, so it can stand for "none". */
	readonly labels: Label[] = [{ type: 'text', text: '' }];
	#texts: Map<string, number> = new Map();

	/** The label for a text, such as the kind of a callback. Equal texts have the same label. */
	text(text: string): number {
		let label = this.#texts.get(text);
		if (label === undefined) {
			label = this.labels.push({ type: 'text', text }) - 1;
			this.#texts.set(text, label);
		}
		return label;
	}

	/** Creates a new label for a function. */
	addFunction(script: ScriptRecord, fn: FunctionRecord, transparent: boolean): number {
		return this.labels.push({ type: 'function', script, fn, transparent }) - 1;
	}

	isTransparent(label: number): boolean {
		const entry = this.labels[label];
		return entry?.type === 'function' && entry.transparent;
	}

	/** Whether the label is the top level of a script that the browser evaluated, and not of an `eval()` call. */
	isScript(label: number): boolean {
		const entry = this.labels[label];
		return entry?.type === 'function' && isEvaluatedScript(entry.script, entry.fn);
	}
}

function isEvaluatedScript(script: ScriptRecord, fn: FunctionRecord): boolean {
	return fn.kind === 'toplevel' && (script.kind === 'script' || script.kind === 'module');
}

/** Finds the script and the label of the function ids of one recording. */
export class FunctionIndex {
	/** Scripts that have functions, by ascending `baseId`. */
	#scripts: ScriptRecord[];
	#labels: Int32Array[];
	#last: number = 0;

	/** `labelsOf` returns the labels of a script's functions, in the order of `script.functions`. */
	constructor(scripts: Iterable<ScriptRecord>, labelsOf: (script: ScriptRecord) => Int32Array) {
		this.#scripts = [...scripts].filter((script) => script.functions.length > 0).sort((a, b) => a.baseId - b.baseId);
		this.#labels = this.#scripts.map(labelsOf);
	}

	/** The label of a function, or 0 if no script has this id. */
	labelOf(id: number): number {
		const position = this.#find(id);
		return position === -1 ? 0 : this.#labels[position]![id - this.#scripts[position]!.baseId]!;
	}

	functionOf(id: number): { script: ScriptRecord; fn: FunctionRecord } | undefined {
		const script = this.#scripts[this.#find(id)];
		return script && { script, fn: script.functions[id - script.baseId]! };
	}

	#find(id: number): number {
		// Consecutive events are usually about the same script.
		if (this.#contains(this.#last, id)) return this.#last;
		let low = 0;
		let high = this.#scripts.length - 1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			if (this.#contains(middle, id)) {
				this.#last = middle;
				return middle;
			}
			if (this.#scripts[middle]!.baseId > id) high = middle - 1;
			else low = middle + 1;
		}
		return -1;
	}

	#contains(position: number, id: number): boolean {
		const script = this.#scripts[position];
		return script !== undefined && id >= script.baseId && id < script.baseId + script.functions.length;
	}
}

/** Gives every function of a single recording its own label. To compare recordings, match their functions instead. */
export function labelFunctions(
	scripts: Iterable<ScriptRecord>,
	labels: LabelTable,
	isTransparent: IsTransparent = () => false,
): FunctionIndex {
	return new FunctionIndex(scripts, (script) =>
		Int32Array.from(script.functions, (fn) => labels.addFunction(script, fn, isTransparent(script, fn))),
	);
}
