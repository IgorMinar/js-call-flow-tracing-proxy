/**
 * The first step towards the causal tree: a tree with every event at the place where its cause is, but with everything
 * that `causal.ts` later hides, folds and drops still in it.
 */

import { hashText, LANE_1 } from './hashing.ts';
import type { FunctionIndex, LabelTable } from './labels.ts';
import type { AgentTrace, TraceEvent } from './types.ts';

export const NodeType = {
	Root: 0,
	/** The evaluation of a script. Its children are what its top level did. */
	Script: 1,
	/** An external cause, such as an event without a traced registration. Its children are firings. */
	Event: 2,
	Call: 3,
	/** The program asked for a callback, for example with `setTimeout()`. Its children are firings. */
	Registration: 4,
	/** One run of a callback. */
	Firing: 5,
	/** Control reached a catch block. */
	Caught: 6,
	/** A call of a transparent function. It isn't part of the finished tree. */
	Hidden: 7,
} as const;

export type NodeType = (typeof NodeType)[keyof typeof NodeType];

/** What became of a registration. Other nodes have the state `None`. */
export const RegistrationState = {
	None: 0,
	/** The callback hadn't run when the recording ended. */
	Pending: 1,
	/** It was canceled before the callback ran. */
	Cancelled: 2,
	Fired: 3,
	/** It was canceled after the callback ran, such as an interval or a listener. */
	Stopped: 4,
} as const;

/** The kind of a cause that nobody traced. */
export const UNKNOWN_CAUSE = 'unknown';

/** Columns of numbers instead of objects, because a recording can have millions of nodes. Node 0 is the root. */
export class RawTree {
	size: number = 1;
	type: Uint8Array = new Uint8Array(1024);
	label: Int32Array = new Int32Array(1024);
	/** A parent always has a lower number than its children. */
	parent: Int32Array = new Int32Array(1024).fill(-1);
	firstChild: Int32Array = new Int32Array(1024).fill(-1);
	lastChild: Int32Array = new Int32Array(1024).fill(-1);
	nextSibling: Int32Array = new Int32Array(1024).fill(-1);
	/** 1 for a call that left the stack to wait for something, such as an async function at its first `await`. */
	hasWaited: Uint8Array = new Uint8Array(1024);
	/** How often an async function returned to the stack from the event loop. */
	resumptions: Int32Array = new Int32Array(1024);
	/** The parent's `resumptions` when this node was added. */
	segment: Int32Array = new Int32Array(1024);
	/** How many times in a row the call happened. */
	repeat: Int32Array = new Int32Array(1024);
	/** Hash of the value that the call returned, or 0. */
	value: Int32Array = new Int32Array(1024);
	/** Positions in the order in which things were observed. */
	firstEvent: Int32Array = new Int32Array(1024);
	lastEvent: Int32Array = new Int32Array(1024);
	state: Uint8Array = new Uint8Array(1024);
	/** 1 for a listener that was added after its event had happened. */
	isLate: Uint8Array = new Uint8Array(1024);
	/** For a listener that ran while the application was in another call, the label of its cause, or 0. */
	nestedCause: Int32Array = new Int32Array(1024);

	/** Number of calls, without the calls of transparent functions. */
	calls: number = 0;
	/** Number of turns, and how many of them have no known cause. */
	turns: number = 0;
	unknownTurns: number = 0;

	add(type: NodeType, label: number, parent: number, position: number): number {
		const node = this.size++;
		if (node === this.type.length) this.#grow();
		this.type[node] = type;
		this.label[node] = label;
		this.parent[node] = parent;
		this.segment[node] = this.resumptions[parent]!;
		this.repeat[node] = 1;
		this.firstEvent[node] = position;
		this.lastEvent[node] = position;
		const previous = this.lastChild[parent]!;
		if (previous === -1) this.firstChild[parent] = node;
		else this.nextSibling[previous] = node;
		this.lastChild[parent] = node;
		return node;
	}

	#grow(): void {
		const capacity = this.type.length * 2;
		const bytes = (column: Uint8Array): Uint8Array => {
			const larger = new Uint8Array(capacity);
			larger.set(column);
			return larger;
		};
		const numbers = (column: Int32Array, initial: number): Int32Array => {
			const larger = new Int32Array(capacity);
			larger.set(column);
			if (initial !== 0) larger.fill(initial, column.length);
			return larger;
		};
		this.type = bytes(this.type);
		this.state = bytes(this.state);
		this.isLate = bytes(this.isLate);
		this.hasWaited = bytes(this.hasWaited);
		this.label = numbers(this.label, 0);
		this.parent = numbers(this.parent, -1);
		this.firstChild = numbers(this.firstChild, -1);
		this.lastChild = numbers(this.lastChild, -1);
		this.nextSibling = numbers(this.nextSibling, -1);
		this.resumptions = numbers(this.resumptions, 0);
		this.segment = numbers(this.segment, 0);
		this.repeat = numbers(this.repeat, 0);
		this.value = numbers(this.value, 0);
		this.firstEvent = numbers(this.firstEvent, 0);
		this.lastEvent = numbers(this.lastEvent, 0);
		this.nestedCause = numbers(this.nestedCause, 0);
	}
}

const FrameType = {
	Call: 0,
	/** A call of a transparent function. */
	Hidden: 1,
	Turn: 2,
	/** A turn that has no event, such as the continuation of an async function. It ends when its only frame is left. */
	ImplicitTurn: 3,
} as const;

/** Adds the events of one agent to a raw tree. */
class AgentReader {
	#tree: RawTree;
	#labels: LabelTable;
	#functions: FunctionIndex;

	/** The stack, as parallel lists: the type of each frame, the node that gets its children, and its activation. */
	#frameTypes: number[] = [];
	#frameNodes: number[] = [];
	#frameActivations: number[] = [];
	/** Number of frames that are calls, and of those that aren't hidden. */
	#callDepth: number = 0;
	#visibleDepth: number = 0;
	/** The label of the cause of a turn inside of a call, until its listener is called, or 0. */
	#nestedCause: number = 0;

	#registrations: Map<number, number> = new Map();
	#activations: Map<number, number> = new Map();

	constructor(tree: RawTree, labels: LabelTable, functions: FunctionIndex) {
		this.#tree = tree;
		this.#labels = labels;
		this.#functions = functions;
	}

	add(event: TraceEvent, position: number): void {
		const tree = this.#tree;
		switch (event.type) {
			case 'enter':
				this.#enter(event.fn, event.activation ?? 0, position);
				break;
			case 'exit': {
				const node = this.#leave(event.activation ?? 0);
				if (node === -1) break;
				tree.lastEvent[node] = position;
				if (event.value !== undefined) tree.value[node] = hashText(event.value, LANE_1) || 1;
				break;
			}
			case 'suspend': {
				const node = this.#leave(event.activation);
				if (node === -1) break;
				tree.lastEvent[node] = position;
				tree.hasWaited[node] = 1;
				break;
			}
			case 'resume':
				this.#resume(event.activation, position);
				break;
			case 'caught': {
				// In a transparent function it's the framework's own business.
				const top = this.#frameTypes.length - 1;
				if (this.#frameTypes[top] === FrameType.Call) tree.add(NodeType.Caught, 0, this.#frameNodes[top]!, position);
				break;
			}
			case 'register': {
				const node = tree.add(NodeType.Registration, this.#labels.text(event.kind), this.#parent(position), position);
				tree.state[node] = RegistrationState.Pending;
				this.#registrations.set(event.reg, node);
				break;
			}
			case 'late': {
				const node = this.#registrations.get(event.reg);
				if (node !== undefined) tree.isLate[node] = 1;
				break;
			}
			case 'cancel': {
				const node = this.#registrations.get(event.reg);
				if (node === undefined) break;
				const isHiddenCode = this.#callDepth > 0 && this.#visibleDepth === 0;
				if (isHiddenCode && tree.type[tree.parent[node]!] === NodeType.Hidden) {
					// A framework that stops its own timer, for example, isn't the application's business.
					tree.state[node] = RegistrationState.None;
				} else if (tree.state[node] === RegistrationState.Pending) {
					tree.state[node] = RegistrationState.Cancelled;
				} else if (tree.state[node] === RegistrationState.Fired) {
					tree.state[node] = RegistrationState.Stopped;
				}
				tree.lastEvent[node] = position;
				break;
			}
			case 'turn':
				this.#startTurn(event, position);
				break;
			case 'turn-end':
				this.#endTurn();
				break;
			case 'repeat':
				this.#repeat(event.count, position);
				break;
		}
	}

	#push(type: number, node: number, activation: number): void {
		this.#frameTypes.push(type);
		this.#frameNodes.push(node);
		this.#frameActivations.push(activation);
		if (type === FrameType.Call) this.#visibleDepth++;
		if (type === FrameType.Call || type === FrameType.Hidden) this.#callDepth++;
	}

	#pop(): number {
		const type = this.#frameTypes.pop();
		if (type === FrameType.Call) this.#visibleDepth--;
		if (type === FrameType.Call || type === FrameType.Hidden) this.#callDepth--;
		this.#frameActivations.pop();
		return this.#frameNodes.pop()!;
	}

	/** The node that gets the next child. Code that runs outside of any turn has an unknown cause. */
	#parent(position: number): number {
		const top = this.#frameNodes.length - 1;
		if (top >= 0 && this.#frameNodes[top] !== -1) return this.#frameNodes[top]!;
		if (top < 0) this.#push(FrameType.ImplicitTurn, -1, 0);
		this.#tree.turns++;
		this.#tree.unknownTurns++;
		const node = this.#addExternalFiring(UNKNOWN_CAUSE, position);
		this.#frameNodes[this.#frameNodes.length - 1] = node;
		return node;
	}

	#addExternalFiring(cause: string, position: number): number {
		const event = this.#tree.add(NodeType.Event, this.#labels.text(cause), 0, position);
		return this.#tree.add(NodeType.Firing, 0, event, position);
	}

	#enter(fn: number, activation: number, position: number): void {
		const tree = this.#tree;
		const label = this.#functions.labelOf(fn) || this.#labels.text('unknown function');
		const isHidden = this.#labels.isTransparent(label);
		// Frameworks evaluate scripts while their own code runs, and browsers don't. So scripts are always at the top.
		const isScript = this.#labels.isScript(label);
		if (isScript && this.#frameNodes.length === 0) this.#push(FrameType.ImplicitTurn, -1, 0);
		const parent = isScript ? 0 : this.#parent(position);
		const type = isHidden ? NodeType.Hidden : isScript ? NodeType.Script : NodeType.Call;
		const node = tree.add(type, label, parent, position);
		if (type === NodeType.Call) {
			tree.nestedCause[node] = this.#nestedCause;
			this.#nestedCause = 0;
		}
		if (!isHidden) tree.calls++;
		if (activation !== 0) this.#activations.set(activation, node);
		this.#push(isHidden ? FrameType.Hidden : FrameType.Call, node, activation);
	}

	/** Removes the frame of an activation, or the topmost synchronous call for 0, and everything above it. */
	#leave(activation: number): number {
		let position = this.#frameTypes.length - 1;
		while (position >= 0 && this.#frameTypes[position]! <= FrameType.Hidden) {
			if (this.#frameActivations[position] === activation) {
				let node = -1;
				while (this.#frameTypes.length > position) node = this.#pop();
				if (this.#frameTypes[position - 1] === FrameType.ImplicitTurn) this.#pop();
				return node;
			}
			position--;
		}
		// The call isn't on the stack. That only happens when events are missing.
		return -1;
	}

	#resume(activation: number, position: number): void {
		const node = this.#activations.get(activation);
		// Generators are resumed by a call, in the order of the program. Everything else comes from the event loop.
		if (node !== undefined && this.#callDepth === 0) this.#tree.resumptions[node]!++;
		if (this.#frameNodes.length === 0) this.#push(FrameType.ImplicitTurn, -1, 0);
		if (node === undefined) {
			this.#push(FrameType.Hidden, this.#parent(position), activation);
			return;
		}
		const isHidden = this.#tree.type[node] === NodeType.Hidden;
		this.#push(isHidden ? FrameType.Hidden : FrameType.Call, node, activation);
	}

	#startTurn(event: TraceEvent & { type: 'turn' }, position: number): void {
		const tree = this.#tree;
		tree.turns++;
		const registration = this.#registrations.get(event.reg);
		if (registration !== undefined) tree.state[registration] = RegistrationState.Fired;
		if (this.#visibleDepth > 0) {
			// The application dispatched the event itself, for example with `element.click()`. That's a normal call.
			this.#push(FrameType.Turn, this.#parent(position), 0);
			this.#nestedCause = this.#labels.text(event.kind);
		} else if (registration !== undefined) {
			// Also when a framework dispatches the event, because without the framework the browser does.
			this.#push(FrameType.Turn, tree.add(NodeType.Firing, 0, registration, position), 0);
		} else {
			const isUnknown = event.kind === UNKNOWN_CAUSE;
			if (isUnknown) tree.unknownTurns++;
			const cause = event.label && !isUnknown ? `${event.kind} ${event.label}` : event.kind;
			this.#push(FrameType.Turn, this.#addExternalFiring(cause, position), 0);
		}
	}

	#endTurn(): void {
		this.#nestedCause = 0;
		while (this.#frameTypes.length > 0) {
			const type = this.#frameTypes.at(-1);
			this.#pop();
			if (type === FrameType.Turn) return;
		}
	}

	/** The previous call at this level happened `count` more times. */
	#repeat(count: number, position: number): void {
		const tree = this.#tree;
		const parent = this.#frameNodes.at(-1) ?? -1;
		const call = parent === -1 ? -1 : tree.lastChild[parent]!;
		if (call === -1) return;
		if (tree.type[call] === NodeType.Call) {
			tree.repeat[call]! += count;
			tree.calls += count;
			return;
		}
		if (tree.type[call] !== NodeType.Hidden) return;
		// The hidden call disappears later, so what counts is what it called. Everything after it belongs to it.
		const end = tree.size;
		const contentSize = end - call - 1;
		if (contentSize === 0) return;
		if (contentSize === 1 && tree.type[call + 1] === NodeType.Call) {
			tree.calls += count * tree.repeat[call + 1]!;
			tree.repeat[call + 1]! *= count + 1;
			return;
		}
		for (let copy = 0; copy < count; copy++) {
			const offset = tree.size - call;
			for (let node = call; node < end; node++) {
				const copiedParent = node === call ? parent : tree.parent[node]! + offset;
				const copied = tree.add(tree.type[node] as NodeType, tree.label[node]!, copiedParent, position);
				tree.repeat[copied] = tree.repeat[node]!;
				tree.value[copied] = tree.value[node]!;
				if (tree.type[node] === NodeType.Call) tree.calls += tree.repeat[node]!;
			}
		}
	}
}

/** Builds the raw tree of a recording. The agents share it, because what matters is which code ran, not where. */
export function buildRawTree(agents: AgentTrace[], labels: LabelTable, functions: FunctionIndex): RawTree {
	const tree = new RawTree();
	let position = 0;
	for (const { events } of agents) {
		const reader = new AgentReader(tree, labels, functions);
		for (const event of events) reader.add(event, position++);
	}
	tree.lastEvent[0] = position;
	return tree;
}
