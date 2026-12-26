/** The result of comparing recordings. This is what `--json` prints, and what the text and HTML reports render. */

export type Verdict = 'equivalent' | 'diverged' | 'inconclusive';

export interface SourceLocation {
	/** Hash of the script, to look up its source. */
	script: string;
	url: string;
	line: number;
	column: number;
	/** The authored position, when the application has a source map. */
	original?: { source: string; line: number; column: number; name?: string };
}

export interface FunctionRef {
	name: string;
	location: SourceLocation;
}

/** One step of the way from a finding up to the script or event that led to it, innermost first. */
export type PathStep =
	| { type: 'call'; fn: FunctionRef }
	/**
	 * An async hop: the steps after this one scheduled the steps before it. With the cause `await`, the function before
	 * this step went on after an `await`, and the steps after it are the ones that called the function.
	 */
	| { type: 'async'; cause: string }
	| { type: 'root'; label: string }
	/** Steps in the middle of a very long path. */
	| { type: 'left-out'; count: number };

export type FindingKind =
	/** A call that only happens in A. */
	| 'missing'
	/** A call that only happens in B. */
	| 'extra'
	/** Different functions are called at the same place. */
	| 'replaced'
	/** The same calls, but one mode always makes them more often, in code that runs again and again. */
	| 'count'
	/** Two calls in the same function are swapped. `a` is the one that comes first in A, and `b` the one in B. */
	| 'order'
	/** The function waits with an `await` right before the call in one mode only, which is `waitsIn`. */
	| 'await'
	/**
	 * A catch block of `in` ran in one mode only. `a` or `b` is the call that the exception came from, or the same
	 * function as `in` if the recordings don't tell. `after` is the last call before the catch block.
	 */
	| 'outcome'
	/** Same call, different return value. Only with the `values` option. */
	| 'value'
	/** A callback was registered in both modes and only ran in one. */
	| 'not-fired'
	/**
	 * Only one mode, which is `side`, cancels a callback that `in` scheduled, for example with `clearTimeout()`. `a` or
	 * `b` is the callback. The recordings only know it if it ran in one of the modes.
	 */
	| 'canceled'
	/**
	 * A listener runs inside of a call of `in` in one mode only, which is `side`, for example because that call causes the
	 * event. In the other mode, it runs on its own.
	 */
	| 'nested';

/** The smallest and the largest number in the recordings of a mode. */
export type CountRange = [min: number, max: number];

export interface Finding {
	kind: FindingKind;
	/** The mode that `in`, `after` and `path` are from. In the other one, the same functions can be at other positions. */
	side: 'a' | 'b';
	/** The function in which the executions diverge. */
	in: PathStep;
	/**
	 * The same function as `in` in the other mode, if its code isn't the same there. The names of variables don't count,
	 * and the functions inside of it don't either.
	 */
	changed?: FunctionRef;
	/** The last call that both modes made before they diverged. */
	after?: FunctionRef;
	a?: FunctionRef;
	b?: FunctionRef;
	path: PathStep[];
	/**
	 * Set if the finding isn't true for `in` as a whole, because the other mode does the same elsewhere in it: in other
	 * calls of the function (`some-calls`), or at another point of the same call (`some-point`).
	 */
	scope?: 'some-calls' | 'some-point';
	/** Inside a polling, animation or event loop, where the number of repeats isn't compared. */
	inLoop: boolean;
	/** What repeats the code: a callback such as an event listener, a loop around an `await`, or a timer. */
	loop?: 'callback' | 'await' | 'timer';
	/**
	 * How often it happened in a recording of each mode, wherever in `in` it was: the call, the run of the callback, the
	 * canceled callback or the caught error. Only for code in loops, if there is a `scope`, and if one mode makes more
	 * calls.
	 */
	counts?: { a: CountRange; b: CountRange };
	/** Only for `await`. */
	waitsIn?: 'a' | 'b';
	/**
	 * Only for `replaced` and `nested`: what `a` or `b` is a callback of, if the mode schedules the function and doesn't
	 * call it.
	 */
	scheduledAs?: { a?: string; b?: string };
	/** Only for `outcome`: the name and the message of the exception, if the recording has them. */
	error?: string;
	/** How many places in the tree show the same difference. */
	contexts: number;
	/**
	 * Only for `not-fired`: the listener didn't run in `in`, because its event had already happened there when it was
	 * added.
	 */
	tooLate?: { in: 'a' | 'b'; event: string };
	/**
	 * Why it's likely not a bug: only B loads this code, such as a framework around the application (`extra-code`), or the
	 * difference is gone when the user waits before each step (`timing`, only with `--explain` and a scenario).
	 */
	doubt?: 'extra-code' | 'timing';
	/** Index of an earlier finding that probably caused this one. That one has no such cause itself. */
	consequenceOf?: number;
	/**
	 * Only with `--explain`: expressions around the difference that have other values in the other version, the most
	 * likely reason first.
	 */
	values?: ValueDifference[];
	/**
	 * Only with `--explain`, and only if it's certain: why just one mode makes the call that `a` or `b` is, or schedules it
	 * as a callback.
	 */
	reason?: CallReason;
}

/** Why only one mode makes a call of `in`. The locations are in that function. */
export type CallReason =
	/**
	 * The other mode doesn't get to the call, because this condition has another value there. For a loop over a list, it's
	 * the list.
	 */
	| {
			kind: 'condition';
			/** Its text in the script that the browser received. */
			expression: string;
			location: SourceLocation;
			/** The values that decided, in the same words as in `ValueDifference`. */
			a: string[];
			b: string[];
	  }
	/** Both modes get to the call, but another function runs there. */
	| {
			kind: 'callee';
			/** What is called, such as `history.pushState`. */
			expression: string;
			location: SourceLocation;
			/** The mode in which the function of the finding doesn't run. */
			missingIn: 'a' | 'b';
			/**
			 * What runs there instead, also if it's hidden from the comparison. Undefined if it isn't recorded, or not always
			 * the same function.
			 */
			instead?: FunctionRef;
			/** All functions that run there instead, also the ones that aren't recorded. The most common one comes first. */
			alternatives: (FunctionRef | UnrecordedFunction)[];
	  };

/** A function that has no source code in the recordings. */
export interface UnrecordedFunction {
	/**
	 * - `browser`: the browser has it, such as `addEventListener`.
	 * - `script`: it's from a script that isn't recorded, for example because of `--exclude`.
	 * - `unknown`: nobody can tell from the outside. Usually, it's a bound function or a proxy.
	 */
	from: 'browser' | 'script' | 'unknown';
	/** Empty if it has none. */
	name: string;
	/**
	 * It belongs to the browser window of another frame than the code that calls it. Each frame has its own functions, so
	 * it doesn't have the changes that scripts made to the one of their frame.
	 */
	ofAnotherFrame?: true;
}

/** An expression whose value depends on the version. */
export interface ValueDifference {
	/** Its text in the script that the browser received. */
	expression: string;
	/** The function that it's in. */
	in: FunctionRef;
	location: SourceLocation;
	/**
	 * The values in words, such as `"text"`, `#document`, `<button#save>` or `click event`. They are from all calls of
	 * the function during a run. Values that the other version has as well are left out, see `shared` for the exception.
	 */
	a: string[];
	b: string[];
	/** How many more values there are, if these aren't all of them. */
	moreValues?: { a: number; b: number };
	/** The version that has no values of its own. Its list has the ones that the other version has as well. */
	shared?: 'a' | 'b';
	/**
	 * Only for an expression in a loop: the steps in which it differs, in a call that starts in the same way in both
	 * versions. Neighbors with the same values are one entry.
	 */
	steps?: StepDifference[];
	/** The list of steps isn't complete: there were too many differences, or too many steps to record. */
	hasMoreSteps?: true;
	/** Everything that it's computed from has the same values in both versions, so this is where they start to differ. */
	startsHere: boolean;
	/** The condition in the `reason` of the finding contains this value, or gets it from a variable. */
	leadsToReason?: true;
	/** The start of a test for testharness.js that shows the difference, if the expression doesn't need the application. */
	test?: string;
}

/** Steps of a loop in which an expression has another value in the other version. */
export interface StepDifference {
	/** The first and the last step. They start at 1, and are the same for a single step. */
	from: number;
	to: number;
	/** The value in words. Undefined if the version doesn't get to this step. */
	a?: string;
	b?: string;
}

export interface Reordering {
	/** `moved`: the same calls under another parent, such as shared initialization. `scripts`: scripts ran in another order. */
	kind: 'moved' | 'scripts';
	description: string;
	a: PathStep[];
	b: PathStep[];
}

/** The same call in both modes, but always more often in one of them. */
export interface RepeatDifference {
	/** The function, event or script that makes the call. */
	in: PathStep;
	fn: FunctionRef;
	a: CountRange;
	b: CountRange;
}

export interface ModeSummary {
	label: string;
	url: string;
	browser?: string;
	recordings: number;
	/** Median number of calls in a recording. */
	calls: number;
	functions: number;
	warnings: string[];
}

export interface DiffReport {
	version: 1;
	verdict: Verdict;
	/** What weakens the verdict. If it's `inconclusive`, the reasons come first. */
	notes: string[];
	a: ModeSummary;
	b: ModeSummary;
	/**
	 * Real differences. The first one is the best place to start: the earliest one in the application's own code, or
	 * else in a library. The ones with a `doubt` come later, and the ones that are probably a result of another one last.
	 */
	findings: Finding[];
	reorderings: Reordering[];
	/**
	 * Calls whose number differs, but that don't count as a divergence. How often a timer or a loop around an `await` runs
	 * depends on time, and small differences in code that varies from run to run can be a coincidence.
	 */
	repeats: RepeatDifference[];
	/**
	 * Differences that can be noise, by the place where they appear: recordings of the same mode also differ there, or in
	 * other repeated code.
	 */
	noise: { path: PathStep[]; count: number }[];
	/** Scripts that only one mode loaded, and functions that couldn't be matched. */
	unmatched: { scriptsOnlyInA: string[]; scriptsOnlyInB: string[]; functionsOnlyInA: number; functionsOnlyInB: number };
	/**
	 * Functions hidden from the comparison by `--transparent` or a preset, by script URL. The helpers that bundlers add
	 * are always hidden, and aren't in this list.
	 */
	transparent: string[];
}
