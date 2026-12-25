import vm from 'node:vm';
import { expect } from 'vitest';
import type { FunctionRecord, ScriptKind } from '../trace/types.ts';
import { instrument, type InstrumentedScript, type InstrumentOptions } from './instrument.ts';
import { parseWithMeriyah } from './parse-meriyah.ts';
import { parseWithOxc } from './parse-oxc.ts';
import { strip } from './strip.ts';
import { installTestRuntime, type TestRuntime } from './test-runtime.ts';

/** `using` is newer than the oldest Node.js that we support. */
export const supportsUsing: boolean = (() => {
	try {
		new vm.Script('{ using x = null; }');
		return true;
	} catch {
		return false;
	}
})();

/** Instruments a script, and checks what has to be true for all scripts: both parsers agree, and `strip()` undoes it. */
export function instrumentSource(
	source: string,
	kind: ScriptKind = 'script',
	options: Partial<InstrumentOptions> = {},
): InstrumentedScript {
	const allOptions = { kind, baseId: 0, ...options };
	const withOxc = instrument(source, parseWithOxc(source, kind), allOptions);
	const withMeriyah = instrument(source, parseWithMeriyah(source, kind), allOptions);
	expect(withMeriyah).toEqual(withOxc);
	expect(strip(withOxc.code)).toBe(source);
	return withOxc;
}

/** Runs a script in a new realm, and returns the realm and what the script recorded. */
export function runInstrumented(
	source: string,
	options: Partial<InstrumentOptions> = {},
): { context: vm.Context; runtime: TestRuntime; functions: FunctionRecord[]; completionValue: unknown } {
	const context = vm.createContext({});
	const runtime = installTestRuntime(context);
	const { code, functions } = instrumentSource(source, options.kind, options);
	return { context, runtime, functions, completionValue: vm.runInContext(code, context) };
}

/**
 * Draws the recorded events as a tree. A function that comes back after an `await` or `yield` is marked with `...`, and
 * has the number of its call when it was called more than once.
 */
export function drawTree({ events }: TestRuntime, functions: FunctionRecord[]): string {
	const lines: string[] = [];
	let depth = 0;
	for (const [type, id, detail] of events) {
		const { name: functionName, kind } = functions[id]!;
		const name = functionName || '(anonymous)';
		const label = ['function', 'arrow', 'method', 'toplevel'].includes(kind) ? name : `${name} (${kind})`;
		const indentation = '  '.repeat(depth);
		if (type === 'enter') lines.push(indentation + label);
		else if (type === 'resume') lines.push(`${indentation}...${label}`);
		else if (type === 'caught') lines.push(`${'  '.repeat(depth)}(caught)`);
		else if (type === 'value') lines.push(`${indentation}= ${String(detail)}`);
		else if (type === 'error') lines.push(`ERROR ${label}: ${String(detail)}`);
		if (type === 'enter' || type === 'resume') depth++;
		if (type === 'exit' || type === 'suspend') depth--;
	}
	return lines.join('\n');
}
