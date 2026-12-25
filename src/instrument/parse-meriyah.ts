import { parse } from 'meriyah';
import type { ScriptKind } from '../trace/types.ts';
import { sourceTypeOf, type Node } from './syntax.ts';

/**
 * Parses a script with `meriyah`. It's written in JavaScript and small, so it also runs in the page, where it parses
 * the code that an application creates with `eval()` and similar. In Node.js, it's the fallback for `parseWithOxc()`.
 *
 * @throws When the script has a syntax error, or is nested too deeply.
 */
export function parseWithMeriyah(source: string, kind: ScriptKind): Node {
	return parse(source, {
		sourceType: sourceTypeOf(kind),
		next: true,
		webcompat: true,
		lexical: true,
		ranges: true,
		preserveParens: true,
	}) as unknown as Node;
}
