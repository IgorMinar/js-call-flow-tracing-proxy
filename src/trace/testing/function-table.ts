/** Test helper: describes the functions of a script, like the recorder does. */

import { hashText } from '../../instrument/hash.ts';
import { instrument } from '../../instrument/instrument.ts';
import { parseWithOxc } from '../../instrument/parse-oxc.ts';
import type { ScriptRecord } from '../types.ts';

export function describeScript(source: string, url: string, details: Partial<ScriptRecord> = {}): ScriptRecord {
	const { functions } = instrument(source, parseWithOxc(source, 'module'), { kind: 'module', baseId: 1 });
	return { id: 0, baseId: 1, hash: hashText(source), kind: 'module', url, functions, ...details };
}
