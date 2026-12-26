/** Turns nodes of a causal tree into the parts of a report that people read. */

import { NodeType, type CausalTree } from '../trace/causal.ts';
import { causeName, functionName } from '../trace/names.ts';
import type { FunctionSource } from './functions.ts';
import { shortenPath } from './long-paths.ts';
import type { FunctionRef, PathStep } from './types.ts';

const LONGEST_PATH = { innermost: 100, outermost: 20, hops: 20 };

/** Describes the nodes of one mode's trees. */
export class NodeDescriber {
	#tree: CausalTree;
	#sources: Map<number, FunctionSource>;

	/** `sources` has the functions of this mode, because the same function has another position in the other mode. */
	constructor(tree: CausalTree, sources: Map<number, FunctionSource>) {
		this.#tree = tree;
		this.#sources = sources;
	}

	/** The function that a node calls. For a registration it's the callback. */
	functionOf(node: number): FunctionRef | undefined {
		const type = this.#tree.type[node];
		if (type === NodeType.Call || type === NodeType.Script) return this.#reference(this.#tree.label[node]!);
		return this.#reference(this.#tree.callback[node]!);
	}

	/**
	 * The way from a node up to the script or event that started it. If a callback is what `node` stands for, it's
	 * included. If it's about what happens in the function at `node`, `child` says where in it.
	 */
	pathFrom(node: number, child?: number): PathStep[] {
		return shortenPath(this.#allSteps(node, child), LONGEST_PATH);
	}

	#allSteps(node: number, child: number | undefined): PathStep[] {
		const tree = this.#tree;
		const steps: PathStep[] = [];
		let isAfterAwait = child !== undefined && this.#tree.parent[child] === node && this.#isAfterAwait(child);
		for (let current = node; current > 0; current = tree.parent[current]!) {
			const step = this.stepOf(current);
			if (!step) continue;
			const type = tree.type[current];
			if (type === NodeType.Script) steps.push({ type: 'call', fn: this.functionOf(current)! });
			steps.push(step);
			if (isAfterAwait) steps.push({ type: 'async', cause: 'await' });
			isAfterAwait = this.#isAfterAwait(current);
			if (type === NodeType.Script || type === NodeType.Event) return steps;
		}
		steps.push({ type: 'root', label: node === 0 ? 'the page' : 'unknown cause' });
		return steps;
	}

	/** Whether the function around a node had waited with an `await` before. */
	#isAfterAwait(node: number): boolean {
		const { parent, type, hasWaited, firstChild, nextSibling, isAfterAwait, iterations } = this.#tree;
		const caller = parent[node]!;
		if (type[caller] !== NodeType.Call || hasWaited[caller] === 0) return false;
		for (let child = firstChild[caller]!; child !== -1; child = nextSibling[child]!) {
			// A loop around an `await` is one node, also if only its first iteration ran before the first `await`.
			const isLoop = type[child] === NodeType.Call && iterations[child]! > 1;
			if (isAfterAwait[child] === 1 || isLoop) return true;
			if (child === node) return false;
		}
		return false;
	}

	/** The step for what happens at a node itself: the innermost function around it, or else the script or event. */
	placeOf(node: number): PathStep {
		const path = this.pathFrom(node);
		return path.find((step) => step.type === 'call') ?? path.at(-1)!;
	}

	/** The step for a single node, or `undefined` for a run of a callback, which has no name of its own. */
	stepOf(node: number): PathStep | undefined {
		const label = this.#tree.label[node]!;
		const fn = this.functionOf(node);
		switch (this.#tree.type[node]) {
			case NodeType.Script:
				return fn ? scriptStep(fn.location.url) : undefined;
			case NodeType.Call:
				// Without a function, code ran that the recording doesn't describe.
				return fn ? { type: 'call', fn } : { type: 'root', label: this.#text(label) };
			case NodeType.Registration:
				return { type: 'async', cause: this.#text(label) };
			case NodeType.Event:
				return { type: 'root', label: causeName(this.#text(label)) };
			default:
				return undefined;
		}
	}

	/** The function with a label. */
	functionWith(label: number): FunctionRef | undefined {
		return this.#reference(label);
	}

	/** Where the code of the function with a label is, if this mode has it. */
	sourceOf(label: number): FunctionSource | undefined {
		return this.#sources.get(label);
	}

	#reference(label: number): FunctionRef | undefined {
		const entry = this.#sources.get(label) ?? this.#tree.labels.labels[label];
		if (!entry || !('script' in entry)) return undefined;
		const { script, fn } = entry;
		return {
			name: functionName(script, fn),
			location: { script: script.hash, url: script.url, line: fn.line, column: fn.column },
		};
	}

	#text(label: number): string {
		const entry = this.#tree.labels.labels[label];
		return entry?.type === 'text' ? entry.text : '';
	}
}

export function scriptStep(url: string): PathStep {
	return { type: 'root', label: `script ${url}` };
}
