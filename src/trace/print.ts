/** Prints trees as indented text, one line at a time. */

import { NodeType, RegistrationState, type CausalTree } from './causal.ts';
import type { ExecutionNode } from './execution.ts';
import { finish, hashText, LANE_1, LANE_2, mix } from './hashing.ts';
import { FunctionIndex } from './labels.ts';
import { causeName, functionName, printable, scriptName } from './names.ts';
import type { FunctionRecord, ScriptRecord } from './types.ts';

export interface PrintCausalTreeOptions {
	/** Also print registrations whose callback didn't run. Whether it ran in time is often a coincidence. */
	pending?: boolean;
}

/**
 * Prints a causal tree in a canonical form: recordings of the same behavior give the same text, so a plain `diff` shows
 * what changed. The text has no times, ids, hashes or positions.
 *
 *     script app-*.js
 *      loadCart (app-*.js)
 *       ~then
 *        showCart (app-*.js)
 *         formatPrice (app-*.js) x12
 *     click event on button#buy
 *      onBuy (app-*.js)
 *
 * `~` starts what a callback did, at the place where the program asked for it. If the callback did different things each
 * time, each of them comes after a line `run`. `after await` means that the function around the call waited for
 * something right before it.
 */
export function* printCausalTree(
	tree: CausalTree,
	options: PrintCausalTreeOptions = {},
): Generator<string, void, undefined> {
	const texts = new NodeTexts(tree, options.pending ?? false);
	const stack: (Run & { depth: number })[] = [];
	const push = (node: number, depth: number): void => {
		for (const { node: child, count } of texts.runsOf(node).reverse()) stack.push({ node: child, count, depth });
	};
	push(0, 0);
	while (stack.length > 0) {
		const { node, depth, count } = stack.pop()!;
		const text = texts.textOf(node);
		if (text !== undefined) {
			const isAfterAwait = tree.isAfterAwait[node] === 1;
			yield `${indent(depth, ' ')}${text}${count > 1 ? ` x${count}` : ''}${isAfterAwait ? ', after await' : ''}`;
		}
		push(node, text === undefined ? depth : depth + 1);
	}
}

/** Below this depth, a number says how much deeper a line is. Otherwise deep recursion would print gigabytes of spaces. */
const MAX_INDENTATION = 200;

function indent(depth: number, unit: string): string {
	return depth <= MAX_INDENTATION
		? unit.repeat(depth)
		: `${unit.repeat(MAX_INDENTATION)}(+${depth - MAX_INDENTATION}) `;
}

/** Neighbors with the same text. */
interface Run {
	/** The first one. */
	node: number;
	count: number;
}

/** The lines of a causal tree, and the order of siblings that have none. */
class NodeTexts {
	#tree: CausalTree;
	#withPending: boolean;
	#functionTexts: Map<number, string> = new Map();
	/** Hashes of the whole text of a node and its children, to sort them without printing them. */
	#hash1: Int32Array;
	#hash2: Int32Array;

	constructor(tree: CausalTree, withPending: boolean) {
		this.#tree = tree;
		this.#withPending = withPending;
		this.#hash1 = new Int32Array(tree.size);
		this.#hash2 = new Int32Array(tree.size);
		const textHashes = new Map<string, [number, number]>();
		// Children have higher numbers than their parents.
		for (let node = tree.size - 1; node >= 0; node--) {
			const text = this.textOf(node) ?? '';
			let hashes = textHashes.get(text);
			if (!hashes) textHashes.set(text, (hashes = [hashText(text, LANE_1), hashText(text, LANE_2)]));
			let [hash1, hash2] = hashes;
			for (const { node: child, count } of this.runsOf(node)) {
				hash1 = mix(mix(hash1, this.#hash1[child]!, LANE_1), count, LANE_1);
				hash2 = mix(mix(hash2, this.#hash2[child]!, LANE_2), count, LANE_2);
				if (tree.isAfterAwait[child] === 1) hash1 = mix(hash1, 1, LANE_1);
			}
			this.#hash1[node] = finish(hash1);
			this.#hash2[node] = finish(hash2);
		}
	}

	/** The line of a node, or `undefined` if only its children are printed. */
	textOf(node: number): string | undefined {
		const { type, label, state, parent, firstChild, nextSibling } = this.#tree;
		switch (type[node]) {
			case NodeType.Script:
			case NodeType.Call:
				return this.#functionText(label[node]!);
			case NodeType.Event:
				return causeName(this.#labelText(label[node]!));
			case NodeType.Registration: {
				const cause = `~${this.#labelText(label[node]!)}`;
				if (state[node] === RegistrationState.Pending) return `${cause} (never ran)`;
				const isCanceled = state[node] === RegistrationState.Cancelled || state[node] === RegistrationState.Stopped;
				return isCanceled ? `${cause} (canceled)` : cause;
			}
			case NodeType.Firing: {
				const isOnlyOne = firstChild[parent[node]!] === node && nextSibling[node] === -1;
				return isOnlyOne ? undefined : 'run';
			}
			case NodeType.Caught:
				return 'caught an exception';
			default:
				return undefined;
		}
	}

	/** The children, with equal neighbors joined. How the recorder counted them depends on the transparent functions. */
	runsOf(node: number): Run[] {
		const runs: Run[] = [];
		for (const child of this.#childrenOf(node)) {
			const count = this.#tree.repeat[child]!;
			const last = runs.at(-1);
			const isSame =
				last &&
				this.#tree.isAfterAwait[child] === 0 &&
				this.#hash1[last.node] === this.#hash1[child] &&
				this.#hash2[last.node] === this.#hash2[child];
			if (isSame) last.count += count;
			else runs.push({ node: child, count });
		}
		return runs;
	}

	#childrenOf(node: number): number[] {
		const { type, firstChild, nextSibling, isCompared } = this.#tree;
		const children: number[] = [];
		for (let child = firstChild[node]!; child !== -1; child = nextSibling[child]!) {
			if (isCompared[child] === 1 || this.#withPending) children.push(child);
		}
		const isOrdered =
			type[node] !== NodeType.Root && type[node] !== NodeType.Registration && type[node] !== NodeType.Event;
		if (isOrdered || children.length < 2) return children;
		// These ran in the order of the network and the timers. Any fixed order makes the text canonical.
		const texts = new Map(children.map((child) => [child, this.textOf(child) ?? '']));
		return children.sort(
			(a, b) =>
				compare(texts.get(a)!, texts.get(b)!) || this.#hash1[a]! - this.#hash1[b]! || this.#hash2[a]! - this.#hash2[b]!,
		);
	}

	#labelText(label: number): string {
		const entry = this.#tree.labels.labels[label];
		return entry?.type === 'text' ? printable(entry.text) : 'unknown function';
	}

	#functionText(label: number): string {
		let text = this.#functionTexts.get(label);
		if (text === undefined) {
			const entry = this.#tree.labels.labels[label];
			text = entry?.type === 'function' ? describeFunction(entry.script, entry.fn) : this.#labelText(label);
			this.#functionTexts.set(label, text);
		}
		return text;
	}
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function describeFunction(script: ScriptRecord, fn: FunctionRecord): string {
	return fn.kind === 'toplevel' && (script.kind === 'script' || script.kind === 'module')
		? `script ${scriptName(script)}`
		: `${functionName(script, fn)} (${scriptName(script)})`;
}

/**
 * Prints an execution tree with times, positions and registrations, to read what happened when.
 *
 *     agent 0: window https://example.com/
 *       task 12 at 183.5 ms
 *         turn timeout, registered as #31
 *           loadCart (app-4f3a9c21.js:20:3)
 *             + #32 then
 *         microtasks
 *           turn then, registered as #32
 *             showCart (app-4f3a9c21.js:31:3) x2
 */
export function* printExecutionTree(
	root: ExecutionNode,
	scripts: Iterable<ScriptRecord>,
): Generator<string, void, undefined> {
	const functions = new FunctionIndex(scripts, (script) => new Int32Array(script.functions.length));
	const stack: { node: ExecutionNode; depth: number }[] = [{ node: root, depth: 0 }];
	while (stack.length > 0) {
		const { node, depth } = stack.pop()!;
		yield `${indent(depth, '  ')}${describeExecutionNode(node, functions)}`;
		if (!('children' in node)) continue;
		for (let index = node.children.length - 1; index >= 0; index--) {
			stack.push({ node: node.children[index]!, depth: depth + 1 });
		}
	}
}

function describeExecutionNode(node: ExecutionNode, functions: FunctionIndex): string {
	switch (node.type) {
		case 'agent':
			return `agent ${node.agent.id}: ${node.agent.kind} ${printable(node.agent.url)}`;
		case 'task':
			return `task ${node.task} at ${formatTime(node.time)}`;
		case 'checkpoint':
			return 'microtasks';
		case 'turn': {
			const label = node.label === undefined ? '' : ` ${printable(node.label)}`;
			const registration = node.reg === 0 ? '' : `, registered as #${node.reg}`;
			const realm = node.realm === 0 ? '' : `, in realm ${node.realm}`;
			return `turn ${printable(node.kind)}${label}${registration}${realm}`;
		}
		case 'call': {
			const details = [
				node.activation === undefined ? '' : `~${node.activation}`,
				node.isResumed ? 'continued' : '',
				node.isSuspended ? 'suspended' : '',
				node.value === undefined ? '' : `returned ${printable(node.value)}`,
			].filter(Boolean);
			const place = functions.functionOf(node.fn);
			const name = place
				? `${functionName(place.script, place.fn)} (${fileName(place.script)}:${place.fn.line}:${place.fn.column})`
				: 'unknown function';
			return `${name}${details.length > 0 ? ` ${details.join(', ')}` : ''}${node.repeat > 1 ? ` x${node.repeat}` : ''}`;
		}
		case 'register':
			return `+ #${node.reg} ${printable(node.kind)}`;
		case 'cancel':
			return `- #${node.reg}`;
		case 'late':
			return `#${node.reg} is too late, because its event has already happened`;
		case 'caught':
			return `caught ${node.error === undefined ? 'an exception' : printable(node.error)}`;
	}
}

function formatTime(milliseconds: number): string {
	return `${Math.round(milliseconds * 1000) / 1000} ms`;
}

function fileName({ url }: ScriptRecord): string {
	const path = url.replace(/[?#].*$/su, '');
	return printable(path.slice(path.lastIndexOf('/') + 1) || path);
}
