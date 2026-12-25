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

/**
 * Removes everything that `instrument()` inserted. It works on a whole script and on the text of one function, and
 * needs nothing else, so `Function.prototype.toString()` can use it to return the original source.
 *
 * ```js
 * strip('x=>{let __ft=__ftE(7);try{return x+1}finally{__ftX(__ft);}}'); // 'x=>x+1'
 * ```
 */
export function strip(code: string): string {
	if (!apply(includes, code, [MARKER])) return code;
	let original = '';
	let end = 0;
	INSERTIONS.lastIndex = 0;
	for (;;) {
		const match: RegExpExecArray | null = apply(exec, INSERTIONS, [code]);
		if (!match) break;
		original += apply(slice, code, [end, match.index]);
		end = match.index + match[0].length;
	}
	return original + apply(slice, code, [end]);
}

/** Whether a script already contains trace calls, or uses their names for something else. */
export function isInstrumented(code: string): boolean {
	return apply(exec, HOOK_NAME, [code]) !== null;
}
