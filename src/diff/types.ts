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
	/** An async hop: the steps after this one scheduled the steps before it. */
	| { type: 'async'; cause: string }
	| { type: 'root'; label: string };

export type FindingKind =
	/** A call that only happens in A. */
	| 'missing'
	/** A call that only happens in B. */
	| 'extra'
	/** Different functions are called at the same place. */
	| 'replaced'
	/** The call left with an exception in one mode only. */
	| 'outcome'
	/** Same call, different return value. Only with the `values` option. */
	| 'value'
	/** A callback was registered in both modes and only ran in one. */
	| 'not-fired';

export interface Finding {
	kind: FindingKind;
	/** The function in which the executions diverge. */
	in: PathStep;
	/** The last call that both modes made before they diverged. */
	after?: FunctionRef;
	a?: FunctionRef;
	b?: FunctionRef;
	path: PathStep[];
	/** In how many recordings of each mode this difference shows up. */
	seen: { a: number; b: number };
	/** Inside a polling, animation or event loop, where the number of repeats isn't compared. */
	inLoop: boolean;
	/** How many places in the tree show the same difference. */
	contexts: number;
	/** Index of an earlier finding that probably caused this one. */
	consequenceOf?: number;
}

export interface Reordering {
	/** `moved`: the same calls under another parent, such as shared initialisation. `scripts`: scripts ran in another order. */
	kind: 'moved' | 'scripts';
	description: string;
	a: PathStep[];
	b: PathStep[];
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
	/** Why the verdict is `inconclusive`, or what weakens it. */
	notes: string[];
	a: ModeSummary;
	b: ModeSummary;
	/** Real differences. The first one is the earliest divergence. */
	findings: Finding[];
	reorderings: Reordering[];
	/** Differences that also appear between recordings of the same mode, by the place where they appear. */
	noise: { path: PathStep[]; count: number }[];
	/** Scripts that only one mode loaded, and functions that couldn't be matched. */
	unmatched: { scriptsOnlyInA: string[]; scriptsOnlyInB: string[]; functionsOnlyInA: number; functionsOnlyInB: number };
	/** Functions hidden from the comparison by `--transparent` or a preset, by script URL. */
	transparent: string[];
}
