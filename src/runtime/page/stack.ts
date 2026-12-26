import { Op } from '../protocol.ts';
import { CALL, DEPTH, EDGE, IMPLICIT, LENGTH, PENDING_TURN, TURN, type EventLog } from './event-log.ts';
import type { Phase } from './tasks.ts';

/** Where a turn comes from. Callbacks that run more than once use the same source each time. */
export interface TurnSource {
	/** String id of the cause's kind. */
	kind: number;
	/** The registration, or 0 when the runtime doesn't know who registered the callback. */
	reg: number;
	realm: number;
	phase: Phase;
}

/** Tells the stack what it can't know: the time, and the task. */
export interface RootInfo {
	/** Called when code starts to run on an empty stack. */
	onRootStart(phase: Phase): void;
	onRootEnd(): void;
	task(): number;
	time(): number;
}

/** Why code runs on an empty stack, when no traced registration led to it. */
export interface ExternalCause {
	kind: number;
	label: number;
}

/**
 * The frames that are running: calls, activations and turns. It writes their events to the log.
 *
 * Every token is the depth of a frame. So a frame that was left without its exit is closed by the next event of a frame
 * below it, or at the latest when the browser's stack is empty.
 */
export interface Stack {
	/**
	 * Starts a turn on top of the stack and returns its depth, for `endTurn()`. If its registration isn't known, it's only
	 * recorded once something happens in it. Browsers use some of the wrapped functions themselves.
	 */
	beginTurn(source: TurnSource, label?: number): number;
	endTurn(depth: number): void;
	/** Writes the start of the turns that led here. Hooks call it before a call when the depth is at the edge. */
	readonly openTurns: (realm: number, findCause: () => ExternalCause | undefined) => void;
	/** The same, when an activation returns to the stack. On an empty stack, that's not a turn: its cause is `await`. */
	readonly openTurnsToResume: () => void;
	/** Called when the stack is back at the `IMPLICIT` depth, so that what started on an empty stack is over. */
	readonly endImplicitRoot: () => void;
	/** Closes all frames from this depth on. */
	readonly unwindTo: (depth: number) => void;
	/** Closes all frames that are left when the browser's own stack is empty. */
	unwindAll(): void;
	/** Records that the running code asked for a callback. Returns 0 if no traced code is running. */
	register(kind: number): number;
	/** Records that a registration ended without a (further) call. */
	cancel(reg: number): void;
	/** Records that the event of a listener had already happened when it was added. */
	markLate(reg: number): void;
	beginScript(source: TurnSource, fn: number): void;
	readonly endScript: (fn: number) => void;
	/** Whether nothing is running, or only code that waits, see `whileWaiting()`. */
	isIdle(): boolean;
	/**
	 * Calls a function that waits, for example for a synchronous request. Whatever the browser runs meanwhile starts on
	 * top of the current stack, as if it were empty.
	 */
	whileWaiting<T>(wait: () => T): T;
}

interface PendingTurn {
	source: TurnSource;
	label: number;
	depth: number;
	below: PendingTurn | undefined;
}

interface RunningScript {
	fn: number;
	depth: number;
	below: RunningScript | undefined;
}

/** Creates an empty stack for an agent. */
export function createStack(log: EventLog, info: RootInfo): Stack {
	const { cells, events, frames } = log;
	let pendingTurn: PendingTurn | undefined;
	let runningScript: RunningScript | undefined;
	let lastRegistration = 0;
	/** The depth where an empty stack starts. It's only more than 0 while the code below it waits. */
	let base = 0;

	function write(op: number): void {
		events[log.reserve()] = op;
		cells[LENGTH]!++;
	}

	function writeWithOperand(op: number, operand: number): void {
		const position = log.reserve();
		events[position] = op;
		events[position + 1] = operand;
		cells[LENGTH] = position + 2;
	}

	function writeTurn(kind: number, reg: number, realm: number, label: number): void {
		const position = log.reserve();
		events[position] = Op.Turn;
		events[position + 1] = kind;
		events[position + 2] = reg;
		events[position + 3] = realm;
		events[position + 4] = info.task();
		events[position + 5] = info.time();
		events[position + 6] = label;
		cells[LENGTH] = position + 7;
	}

	/** Records the turns that had nothing to record so far, from the outermost to the innermost. */
	function writePendingTurns(turn: PendingTurn | undefined): void {
		if (!turn) return;
		writePendingTurns(turn.below);
		const { source, label, depth } = turn;
		writeTurn(source.kind, source.reg, source.realm, label);
		frames[depth] = TURN;
	}

	function openPendingTurns(): void {
		writePendingTurns(pendingTurn);
		pendingTurn = undefined;
		cells[EDGE] = -1;
	}

	function push(frame: number): number {
		const depth = cells[DEPTH]!;
		frames[depth] = frame;
		cells[DEPTH] = depth + 1;
		return depth;
	}

	function atEmptyStack(): void {
		cells[EDGE] = base;
		cells[IMPLICIT] = -1;
		runningScript = undefined;
	}

	/** Removes the frame at this depth, which must be the last one. */
	function pop(depth: number): void {
		cells[DEPTH] = depth;
		if (depth === base) {
			atEmptyStack();
		} else {
			cells[EDGE] = frames[depth - 1] === PENDING_TURN ? depth : -1;
			if (runningScript?.depth === depth) runningScript = runningScript.below;
		}
	}

	function closeFrame(depth: number): void {
		const frame = frames[depth]!;
		if (frame === CALL) write(Op.Exit);
		else if (frame === TURN) write(Op.TurnEnd);
		else if (frame === PENDING_TURN) pendingTurn = pendingTurn?.below;
		else writeWithOperand(Op.Suspend, frame);
		pop(depth);
	}

	function unwindTo(depth: number): void {
		while (cells[DEPTH]! > depth) closeFrame(cells[DEPTH]! - 1);
	}

	const isIdle = (): boolean => cells[DEPTH] === base;

	function beginTurn(source: TurnSource, label = 0): number {
		if (source.reg === 0) {
			const depth = push(PENDING_TURN);
			pendingTurn = { source, label, depth, below: pendingTurn };
			cells[EDGE] = depth + 1;
			return depth;
		}
		openPendingTurns();
		writeTurn(source.kind, source.reg, source.realm, label);
		return push(TURN);
	}

	function endTurn(depth: number): void {
		unwindTo(depth);
		if (depth === base) info.onRootEnd();
	}

	return {
		beginTurn,
		endTurn,
		openTurns(realm, findCause) {
			if (!isIdle()) return openPendingTurns();
			info.onRootStart('microtask');
			cells[EDGE] = -1;
			cells[IMPLICIT] = base;
			// Without a cause, there is nothing to say. It can be a module, which the recorder recognizes by its function.
			const cause = findCause();
			if (!cause) return;
			writeTurn(cause.kind, 0, realm, cause.label);
			push(TURN);
			cells[IMPLICIT] = base + 1;
		},
		openTurnsToResume() {
			if (!isIdle()) return openPendingTurns();
			info.onRootStart('microtask');
			cells[EDGE] = -1;
			cells[IMPLICIT] = base;
		},
		endImplicitRoot() {
			unwindTo(base);
			atEmptyStack();
			info.onRootEnd();
		},
		unwindTo,
		unwindAll: () => unwindTo(base),
		register(kind) {
			if (isIdle()) return 0;
			if (cells[DEPTH] === cells[EDGE]) openPendingTurns();
			const position = log.reserve();
			events[position] = Op.Register;
			events[position + 1] = ++lastRegistration;
			events[position + 2] = kind;
			cells[LENGTH] = position + 3;
			return lastRegistration;
		},
		cancel(reg) {
			if (reg !== 0) writeWithOperand(Op.Cancel, reg);
		},
		markLate(reg) {
			if (reg !== 0) writeWithOperand(Op.Late, reg);
		},
		beginScript(source, fn) {
			if (isIdle()) info.onRootStart('task');
			openPendingTurns();
			const { reg, kind, realm } = source;
			writeTurn(kind, reg, realm, 0);
			runningScript = { fn, depth: push(TURN), below: runningScript };
			writeWithOperand(Op.Enter, fn);
			push(CALL);
		},
		endScript(fn) {
			// A script that threw an error has no end, so it can still be on top of this one.
			while (runningScript && (runningScript.fn !== fn || runningScript.depth >= cells[DEPTH]!)) {
				runningScript = runningScript.below;
			}
			if (runningScript) endTurn(runningScript.depth);
		},
		isIdle,
		whileWaiting(wait) {
			if (isIdle()) return wait();
			openPendingTurns();
			const before = { base, edge: cells[EDGE]!, implicit: cells[IMPLICIT]!, runningScript };
			base = cells[DEPTH]!;
			atEmptyStack();
			try {
				return wait();
			} finally {
				unwindTo(base);
				base = before.base;
				cells[EDGE] = before.edge;
				cells[IMPLICIT] = before.implicit;
				runningScript = before.runningScript;
			}
		},
	};
}
