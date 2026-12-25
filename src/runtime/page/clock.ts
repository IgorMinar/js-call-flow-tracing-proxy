import { floor } from './intrinsics.ts';

/** A power of two, so that adding it never rounds. */
const STEP = 1 / 1024;

/**
 * How far the real time can get ahead during a task, in ms. An application that divides its work into slices, or waits in
 * a loop, must see that time passes.
 */
const MAX_LAG = 50;

/**
 * The time that the application sees. It stands still while a task runs, except that each reading moves it forward by
 * about a microsecond. Without this, code such as React's scheduler, which looks at the time to decide when to pause,
 * takes a different path in each recording.
 *
 * It's never ahead of the real time, except for a timer that is already due in the application's time. Otherwise, many
 * short tasks would take longer than they do.
 *
 * Times are in milliseconds since the agent's time origin.
 */
export interface Clock {
	/** Reads the time, which moves it forward. */
	read(): number;
	/** The time of the last reading. */
	peek(): number;
	/** Lets the time catch up with the real time. Called when a task starts. */
	advance(): void;
	/** The same during a task, after it waited for something. */
	catchUp(): void;
	/**
	 * The time that `requestAnimationFrame()` callbacks get. It's the same for all callbacks of a frame.
	 *
	 * @param task The current task. Each frame is one.
	 */
	frameTime(task: number): number;
	/** Makes sure that the current task isn't before this time, for example because a timer was due then. */
	advanceTo(time: number): void;
}

/** @param realTime Returns the real time, in milliseconds since the agent's time origin. */
export function createClock(realTime: () => number): Clock {
	let time = 0;
	let isStanding = false;
	let frameTask = -1;
	let frameTime = 0;

	function catchUp(real = realTime()): void {
		isStanding = true;
		// Whole numbers, because the time slices of an application must not depend on fractions.
		const next = floor(real);
		if (next > time) time = next;
	}

	function peek(): number {
		if (!isStanding) catchUp();
		return time;
	}

	return {
		read() {
			const next = peek() + STEP;
			const real = realTime();
			if (real - next > MAX_LAG) catchUp(real);
			else if (next <= real) time = next;
			return time;
		},
		peek,
		advance() {
			isStanding = false;
		},
		catchUp: () => catchUp(),
		frameTime(task) {
			if (task !== frameTask) frameTime = peek();
			frameTask = task;
			return frameTime;
		},
		advanceTo(earliest) {
			if (peek() < earliest) time = earliest;
		},
	};
}
