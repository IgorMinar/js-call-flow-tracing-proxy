import { parseSync, rawTransferSupported } from 'oxc-parser';
import type { ScriptKind } from '../trace/types.ts';
import { sourceTypeOf, type Node } from './syntax.ts';

/**
 * Parses a script with `oxc-parser`, the fastest parser we found. It only runs in Node.js.
 *
 * It's native code, and extreme nesting overflows its stack, which ends the whole process. Only call it in a thread with
 * a large stack, as `createInstrumentService()` does.
 *
 * @throws When the script has a syntax error.
 */
export function parseWithOxc(source: string, kind: ScriptKind): Node {
	const { errors, program } = parseSync('script.js', source, {
		lang: 'js',
		sourceType: sourceTypeOf(kind),
		preserveParens: true,
		rawTransfer: rawTransferSupported(),
	});
	if (errors[0]) throw new SyntaxError(errors[0].message);
	return program as unknown as Node;
}
