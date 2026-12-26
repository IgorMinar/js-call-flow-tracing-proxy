/** Names for people. They don't identify anything: two functions can have the same name. */

import type { FunctionKind, FunctionRecord, ScriptRecord } from './types.ts';

/** How many anonymous functions around an anonymous function its name mentions. */
const MAX_NESTED_NAMES = 3;

/** The function's name, or a description such as `loadUser > arrow fn 2`, for the second unnamed arrow in `loadUser`. */
export function functionName(script: ScriptRecord, fn: FunctionRecord): string {
	const parts: string[] = [];
	let current: FunctionRecord | undefined = fn;
	while (current && current.name === '' && current.kind !== 'toplevel' && parts.length < MAX_NESTED_NAMES) {
		parts.unshift(unnamedFunction(current.kind, ordinalAmongSiblings(script, current)));
		current = script.functions[current.parent];
	}
	// Callbacks at the top level of a script are common, and "(top level) > " in front of them says nothing.
	if (current && (current.kind !== 'toplevel' || parts.length === 0)) {
		parts.unshift(current.kind === 'toplevel' ? '(top level)' : current.name);
	}
	return printable(parts.join(' > '));
}

/** What to call a function without a name, such as `arrow fn 2`. */
export function unnamedFunction(kind: FunctionKind, ordinal: number): string {
	return `${kind === 'arrow' ? 'arrow fn' : kind} ${ordinal}`;
}

/** Position among the unnamed functions of the same kind and parent. Unlike a line number, it survives most edits. */
function ordinalAmongSiblings(script: ScriptRecord, fn: FunctionRecord): number {
	let ordinal = 1;
	for (let index = Math.max(fn.parent + 1, 0); index < fn.index; index++) {
		const other = script.functions[index]!;
		if (other.parent === fn.parent && other.kind === fn.kind && other.name === '') ordinal++;
	}
	return ordinal;
}

/** A short name for a script that is the same for different versions, such as `main-*.js` for `/assets/main-4f3a9c21.js?v=2`. */
export function scriptName(script: ScriptRecord): string {
	const path = withoutVersion(script.url);
	const file = path.slice(path.lastIndexOf('/') + 1);
	const isPartOfDocument = script.inline !== undefined || script.kind === 'handler';
	if (isPartOfDocument) return printable(`inline in ${file || '/'}`);
	if (script.kind === 'eval' || script.kind === 'function') return printable(`${script.kind} in ${file || '/'}`);
	return printable(file || path);
}

/** What an external cause is, such as `click event on button#buy` for `event:click button#buy`. */
export function causeName(cause: string): string {
	const [, type, target] = /^event:(\S+)(?: (.*))?$/su.exec(cause) ?? [];
	if (type === undefined) return cause;
	return target ? `${type} event on ${target}` : `${type} event`;
}

/** Removes from a URL what changes from one build or request to the next: the origin, the query and content hashes. */
export function withoutVersion(url: string): string {
	// Workers can have these. What follows is a random id, or the whole code.
	const [, scheme] = /^(blob|data):/iu.exec(url) ?? [];
	if (scheme) return `${scheme.toLowerCase()}:*`;
	return withoutContentHash(url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/iu, '').replace(/[?#].*$/su, ''));
}

/** Replaces the content hash in a file name by `*`, such as in `./assets/main-4f3a9c21.js`. */
export function withoutContentHash(path: string): string {
	return path.replace(CONTENT_HASHES, '*');
}

/**
 * A content hash is a part of the file name between `.`, `-` or `_`. It has a digit and at least 6 characters, or it's
 * the 8 characters that Vite and Rolldown use, which can also be `-` and `_`. Few of those have no capital letter after
 * the first character, and few words have one.
 */
const CONTENT_HASHES =
	/(?<=[/.\-_])(?=[a-zA-Z\d]*\d)[a-zA-Z\d]{6,}(?=\.[^/]*$|$)|(?<=[.\-_])(?=[\w-]+[A-Z])[\w-]{8}(?=\.[^/]*$|$)/gu;

/** Names come from the traced application. Without control characters they can't move the cursor of a terminal. */
export function printable(text: string): string {
	return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, '�');
}

/** The same for messages of this tool, which can have several lines, and texts of the application in them. */
export function printableLines(text: string): string {
	return text.split('\n').map(printable).join('\n');
}
