import { INSERTIONS } from './insertions.ts';

// The page can replace these methods, and it can call `toString()` while it does.
const { apply } = Reflect;
// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
const { exec } = RegExp.prototype;
// oxlint-disable-next-line typescript/unbound-method -- apply() sets `this`
const { includes, slice } = String.prototype;

/** The prefix of all names that are inserted into code. */
const MARKER = '__ft';

/** The hooks and variables that `instrument()` uses. */
const HOOK_NAME = /\b__ft(?:[A-Z]|[dez]?\b)/;

/** The guard, or what a function has at least: a hook that doesn't need the token of another one, `await` or `yield`. */
const INDEPENDENT_TEXT = /__ft(?:Guard|R|[A-Z]+\((?!__ft[,)]))/;

/** The start of a frame or a bracket in the first group, or the end of one. */
const PAIRS = /(__ft[EAS](?=\()|[({])|__ft[XZ](?=\()|[)}]/g;

/**
 * Removes everything that `instrument()` inserted, and the guard in front of a script. It works on a whole script and on
 * the text of one function, and needs nothing else, so `Function.prototype.toString()` can use it to return the original
 * source.
 *
 * ```js
 * strip('x=>{let __ft=__ftE(7);try{return x+1}finally{__ftX(__ft);}}'); // 'x=>x+1'
 * ```
 *
 * Returns the same text for code that wasn't instrumented, also when it contains some of the inserted texts itself. It's
 * only wrong about code that contains a complete example of instrumented code, for example in a string.
 */
export function strip(code: string): string {
	if (!apply(includes, code, [MARKER])) return code;
	let original = '';
	let inserted = '';
	let end = 0;
	INSERTIONS.lastIndex = 0;
	for (;;) {
		const match: RegExpExecArray | null = apply(exec, INSERTIONS, [code]);
		if (!match) break;
		original += apply(slice, code, [end, match.index]);
		inserted += match[0];
		end = match.index + match[0].length;
	}
	original += apply(slice, code, [end]);
	return isComplete(inserted) && !isInstrumented(original) ? original : code;
}

/** Whether texts can be all the insertions in a script or a function, and not only examples in a string or a comment. */
function isComplete(inserted: string): boolean {
	if (apply(exec, INDEPENDENT_TEXT, [inserted]) === null) return false;
	let depth = 0;
	PAIRS.lastIndex = 0;
	for (;;) {
		const match: RegExpExecArray | null = apply(exec, PAIRS, [inserted]);
		if (!match) return depth === 0;
		depth += match[1] === undefined ? -1 : 1;
		if (depth < 0) return false;
	}
}

/** Whether a script already contains trace calls, or uses their names for something else. */
export function isInstrumented(code: string): boolean {
	return apply(exec, HOOK_NAME, [code]) !== null;
}
