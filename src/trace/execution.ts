/**
 * The execution tree: what ran, in the order in which it ran. It's for reading, not for comparing, because two
 * recordings of the same application never run in the same order.
 *
 *     agent
 *       task                    one round of the event loop
 *         turn                  a callback, or the evaluation of a script
 *           call                nested as they were on the stack
 *         checkpoint            the microtasks that ran after the turn
 *           turn
 *             call
 */

import type { AgentInfo, AgentTrace, CauseKind, Recording, TraceEvent } from './types.ts';

interface NodeWithChildren {
	children: ExecutionNode[];
}

export type ExecutionNode =
	| ({ type: 'agent'; agent: AgentInfo } & NodeWithChildren)
	/** `time` is when the first turn of the task started, in ms. */
	| ({ type: 'task'; task: number; time: number } & NodeWithChildren)
	| ({ type: 'checkpoint' } & NodeWithChildren)
	| TurnNode
	| CallNode
	| { type: 'register'; reg: number; kind: CauseKind }
	| { type: 'cancel'; reg: number }
	/** A listener whose event had already happened. */
	| { type: 'late'; reg: number }
	/** Control reached a catch block of the call that has this node. */
	| { type: 'caught'; error?: string };

export interface TurnNode extends NodeWithChildren {
	type: 'turn';
	/** `await` for the rest of an async function. */
	kind: CauseKind | 'await';
	reg: number;
	realm: number;
	time: number;
	label?: string;
}

export interface CallNode extends NodeWithChildren {
	type: 'call';
	/** The id of the function. */
	fn: number;
	/** How many times in a row the call happened. */
	repeat: number;
	/** Set for async functions and generators. All parts of the same call have the same number. */
	activation?: number;
	/** This is a part of a call that started earlier. */
	isResumed: boolean;
	/** This part ended with an `await` or a `yield`, or the recording ended before the call did. */
	isSuspended: boolean;
	value?: string;
}

/** Turns that run in a microtask checkpoint. */
const MICROTASKS = new Set<string>(['microtask', 'then', 'mutation-observer', 'await']);

/** Builds the execution tree of each agent. */
export function buildExecutionTrees(recording: Recording): (ExecutionNode & { type: 'agent' })[] {
	return recording.agents.map((trace) => new ExecutionTreeBuilder(trace).build());
}

class ExecutionTreeBuilder {
	#trace: AgentTrace;
	#root: ExecutionNode & { type: 'agent' };
	#task: (ExecutionNode & { type: 'task' }) | undefined;
	#checkpoint: (ExecutionNode & { type: 'checkpoint' }) | undefined;
	#stack: (TurnNode | CallNode)[] = [];
	/** The function of each activation, to know what is resumed. */
	#activations: Map<number, number> = new Map();

	constructor(trace: AgentTrace) {
		this.#trace = trace;
		this.#root = { type: 'agent', agent: trace.agent, children: [] };
	}

	build(): ExecutionNode & { type: 'agent' } {
		for (const event of this.#trace.events) this.#add(event);
		return this.#root;
	}

	#add(event: TraceEvent): void {
		switch (event.type) {
			case 'enter':
				if (event.activation !== undefined) this.#activations.set(event.activation, event.fn);
				this.#enter(event.fn, event.activation, false);
				break;
			case 'resume': {
				if (this.#stack.length === 0) this.#startTurn({ kind: 'await', reg: 0, realm: 0 });
				// The function is unknown if the recording started after the call did. No script has the function -1.
				this.#enter(this.#activations.get(event.activation) ?? -1, event.activation, true);
				break;
			}
			case 'exit': {
				const call = this.#leave(event.activation);
				if (call && event.value !== undefined) call.value = event.value;
				break;
			}
			case 'suspend': {
				const call = this.#leave(event.activation);
				if (call) call.isSuspended = true;
				break;
			}
			case 'caught':
				this.#children().push(event);
				break;
			case 'register':
				this.#children().push({ type: 'register', reg: event.reg, kind: event.kind });
				break;
			case 'cancel':
				this.#children().push({ type: 'cancel', reg: event.reg });
				break;
			case 'late':
				this.#children().push({ type: 'late', reg: event.reg });
				break;
			case 'turn':
				this.#startTurn(event);
				break;
			case 'turn-end':
				while (this.#stack.length > 0) if (this.#stack.pop()!.type === 'turn') break;
				break;
			case 'repeat': {
				const previous = this.#children().at(-1);
				if (previous?.type === 'call') previous.repeat += event.count;
				break;
			}
		}
	}

	/** The children of the running call. Code that runs outside of any turn gets a turn without a known cause. */
	#children(): ExecutionNode[] {
		if (this.#stack.length === 0) this.#startTurn({ kind: 'unknown', reg: 0, realm: 0 });
		return this.#stack.at(-1)!.children;
	}

	#enter(fn: number, activation: number | undefined, isResumed: boolean): void {
		const call: CallNode = { type: 'call', fn, repeat: 1, isResumed, isSuspended: false, children: [] };
		if (activation !== undefined) call.activation = activation;
		this.#children().push(call);
		this.#stack.push(call);
	}

	/** Removes the innermost call with this activation, and everything above it. */
	#leave(activation: number | undefined): CallNode | undefined {
		let position = this.#stack.length - 1;
		for (; position >= 0; position--) {
			const node = this.#stack[position]!;
			if (node.type === 'turn') return undefined;
			if (node.activation === activation) break;
		}
		if (position < 0) return undefined;
		const call = this.#stack[position] as CallNode;
		this.#stack.length = position;
		// A turn without an event of its own ends with its only call.
		const below = this.#stack.at(-1);
		if (below?.type === 'turn' && (below.kind === 'await' || (below.kind === 'unknown' && below.reg === 0))) {
			if (position === 1) this.#stack.pop();
		}
		return call;
	}

	#startTurn(event: {
		kind: CauseKind | 'await';
		reg: number;
		realm: number;
		task?: number;
		time?: number;
		label?: string;
	}): void {
		const { kind, reg, realm, label } = event;
		const time = event.time ?? this.#lastTime();
		const turn: TurnNode = { type: 'turn', kind, reg, realm, time, children: [] };
		if (label !== undefined) turn.label = label;
		if (this.#stack.length > 0) this.#stack.at(-1)!.children.push(turn);
		else this.#siblingsFor(kind, event.task, time).push(turn);
		this.#stack.push(turn);
	}

	#siblingsFor(kind: string, task: number | undefined, time: number): ExecutionNode[] {
		if (!this.#task || (task !== undefined && task !== this.#task.task)) {
			this.#task = { type: 'task', task: task ?? 0, time, children: [] };
			this.#root.children.push(this.#task);
			this.#checkpoint = undefined;
		}
		if (!MICROTASKS.has(kind)) {
			this.#checkpoint = undefined;
			return this.#task.children;
		}
		if (!this.#checkpoint) {
			this.#checkpoint = { type: 'checkpoint', children: [] };
			this.#task.children.push(this.#checkpoint);
		}
		return this.#checkpoint.children;
	}

	#lastTime(): number {
		const turn = this.#task?.children.at(-1);
		if (turn?.type === 'turn') return turn.time;
		const last = turn?.type === 'checkpoint' ? turn.children.at(-1) : undefined;
		return last?.type === 'turn' ? last.time : (this.#task?.time ?? 0);
	}
}
