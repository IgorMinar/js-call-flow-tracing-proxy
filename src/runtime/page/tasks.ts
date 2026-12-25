import { mapClear, mapGet, mapSet, type Callable } from './intrinsics.ts';

/** How the browser runs a callback. It decides whether the callback belongs to the current task. */
export type Phase =
	/** Starts a task of its own. */
	| 'task'
	/** Runs in a microtask checkpoint, usually in the current task. */
	| 'microtask'
	/** `requestAnimationFrame()`, `ResizeObserver` and `IntersectionObserver`: one task runs all of them. */
	| 'frame';

/** What is known about a `requestAnimationFrame()` callback. */
export interface FrameCallback {
	/** The document that it belongs to. */
	realm: number;
	/** When its frame started, in the agent's time. */
	frameTime: number;
	/** The task that registered it. */
	registeredIn: number;
}

/** See `createTaskCounter()`. */
export interface TaskCounter {
	/** Number of the current task. */
	readonly current: () => number;
	/**
	 * Called when code starts to run on an empty stack.
	 *
	 * @returns Whether a new task started.
	 */
	begin(phase: Phase, callback?: FrameCallback): boolean;
	/**
	 * Goes back to a task that started earlier. The listeners of one event all run in the same task, but there are
	 * checkpoints between them.
	 */
	reenter(task: number): void;
}

/** What to do when something happens to a task. */
export interface TaskObserver {
	/** Called before the first code in a task runs, and when a task goes on that was already over. */
	onStart(): void;
	/** Called in microtasks. No code of the application is on the stack then. */
	onCheckpoint(): void;
	/** Called when nothing is left to run. */
	onEnd(): void;
}

/** Between two reactions of the application there can be microtasks of the browser. It takes at most 12 of them. */
const MAX_IDLE_MICROTASKS = 12;

/**
 * All callbacks of a document get the same time in a frame. An iframe should get the time of its parent, relative to
 * another origin. But in Chromium, it's up to 13 ms off on a slow computer. At 60 Hz, the next frame starts after 16.7 ms.
 */
const MAX_DIFFERENCE_BETWEEN_DOCUMENTS = 15;

/**
 * Finds out which callbacks ran in the same task. Browsers don't tell that to a page, but a task ends when no microtask
 * is left. So a sentinel microtask queues itself again and again while something happens. Once nothing happened for a
 * while, the task is over. This gave the same tasks as Chromium's own trace events in every page that we tried.
 */
export function createTaskCounter(queueMicrotask: (callback: Callable) => void, observer: TaskObserver): TaskCounter {
	let task = 0;
	let isOpen = false;
	/** Whether microtasks ran since the last callback. */
	let hadCheckpoint = false;
	let frameTask = -1;
	let lastFrameTime = -1;
	/** The time that each document got in the current frame. */
	const frameTimes = new Map<number, number>();
	let idleMicrotasks = 0;
	let isSentinelQueued = false;

	/** Until nothing happens anymore, the task isn't over. */
	function open(): void {
		if (!isOpen) observer.onStart();
		isOpen = true;
		idleMicrotasks = 0;
		if (isSentinelQueued) return;
		isSentinelQueued = true;
		queueMicrotask(sentinel);
	}

	function sentinel(): void {
		observer.onCheckpoint();
		hadCheckpoint = true;
		if (++idleMicrotasks > MAX_IDLE_MICROTASKS) {
			isSentinelQueued = false;
			isOpen = false;
			observer.onEnd();
		} else {
			queueMicrotask(sentinel);
		}
	}

	return {
		current: () => task,
		begin(phase, callback) {
			const isNew = !isSameTask(phase, callback);
			if (isNew) task++;
			hadCheckpoint = false;
			if (phase === 'frame') {
				if (frameTask !== task) mapClear(frameTimes);
				frameTask = task;
				if (callback) {
					lastFrameTime = callback.frameTime;
					mapSet(frameTimes, callback.realm, callback.frameTime);
				}
			}
			open();
			return isNew;
		},
		reenter(earlierTask) {
			task = earlierTask;
			open();
		},
	};

	function isSameTask(phase: Phase, callback: FrameCallback | undefined): boolean {
		if (phase === 'microtask') return isOpen;
		if (phase === 'frame' && frameTask === task) {
			if (!callback) return true;
			// A callback can't run in the frame that registered it, even if the next frame starts right away.
			if (callback.registeredIn === task) return false;
			const time = mapGet(frameTimes, callback.realm);
			if (time !== undefined) return time === callback.frameTime;
			const difference = callback.frameTime - lastFrameTime;
			if (difference <= MAX_DIFFERENCE_BETWEEN_DOCUMENTS && difference >= -MAX_DIFFERENCE_BETWEEN_DOCUMENTS) {
				return true;
			}
		}
		// Without a checkpoint in between, it's still the same task. A module and its imports run like that.
		return isOpen && !hadCheckpoint;
	}
}
