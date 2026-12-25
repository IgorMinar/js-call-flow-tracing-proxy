/** Test helper: recordings that are written by hand, in the format of `trace.txt`. */

import { buildCausalTree, type CausalTree } from '../causal.ts';
import { readEvents } from '../format.ts';
import { labelFunctions, LabelTable } from '../labels.ts';
import { printCausalTree, type PrintCausalTreeOptions } from '../print.ts';
import type { FunctionRecord, Recording, RecordingInfo, ScriptRecord } from '../types.ts';

export interface WrittenScript {
	url?: string;
	/** The functions after the top level, which is always there. `arrow#1` is an anonymous arrow function. */
	functions: string[];
	kind?: ScriptRecord['kind'];
}

export interface WrittenRecordingOptions extends Partial<
	Pick<RecordingInfo, 'incomplete' | 'label' | 'warnings' | 'errors' | 'scenarioError'>
> {
	values?: boolean;
	/** By default, there is one script, `app.js`. */
	scripts?: WrittenScript[];
}

/**
 * Creates a recording from a trace that has the names of functions instead of their ids:
 *
 * ```ts
 * writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '<', '.');
 * ```
 *
 * The functions of the only script are the ones that the trace mentions. A script is called by its file name.
 */
export function writeTrace(...lines: string[]): Recording {
	return writeTraceWith({}, ...lines);
}

/** Each argument is one or more lines. */
export function writeTraceWith(options: WrittenRecordingOptions, ...text: string[]): Recording {
	const lines = text.flatMap((line) => line.split('\n'));
	const { values = false, incomplete = false, label = 'test', warnings = [], errors, scenarioError } = options;
	const names = [...new Set(lines.flatMap((line) => /^>([^~]+)/.exec(line)?.[1] ?? []))];
	const defaultScripts = [{ url: 'https://example.test/app.js', functions: names.filter((name) => name !== 'app.js') }];
	const ids = new Map<string, number>();
	let baseId = 1;
	const scripts = (options.scripts ?? defaultScripts).map((written, id): ScriptRecord => {
		const { url = 'https://example.test/app.js', functions, kind = 'script' } = written as WrittenScript;
		const script = createScript(url, functions, kind, id, baseId);
		ids.set(url.slice(url.lastIndexOf('/') + 1), baseId);
		functions.forEach((name, index) => ids.set(name, baseId + 1 + index));
		baseId += script.functions.length;
		return script;
	});
	const trace = lines.map((line) =>
		line.replace(/^>([^~]+)/, (_, name: string) => {
			if (!ids.has(name)) throw new Error(`No script has the function ${name}`);
			return `>${ids.get(name)}`;
		}),
	);
	const agent = { id: 0, kind: 'window', url: 'https://example.test/', realms: [] } as const;
	const bytes = Buffer.from(['trace 1', '@0', ...trace, ''].join('\n'));
	return {
		info: {
			version: 1,
			tool: 'test',
			label,
			url: agent.url,
			startedAt: '2026-01-01T00:00:00.000Z',
			durationMs: 0,
			options: { virtualClock: true, values },
			agents: [{ ...agent, realms: [] }],
			incomplete,
			warnings,
			...(errors && { errors }),
			...(scenarioError !== undefined && { scenarioError }),
		},
		scripts,
		agents: [{ agent: { ...agent, realms: [] }, events: { [Symbol.iterator]: () => readEvents([bytes], 0) } }],
		readSource: () => undefined,
		readSourceMap: () => undefined,
	};
}

function createScript(
	url: string,
	functions: string[],
	kind: ScriptRecord['kind'],
	id: number,
	baseId: number,
): ScriptRecord {
	const record = (name: string, index: number): FunctionRecord => ({
		index,
		name: name.includes('#') ? '' : name,
		kind: index === 0 ? 'toplevel' : name.startsWith('arrow') ? 'arrow' : 'function',
		start: index * 10,
		end: index * 10 + 9,
		line: index + 1,
		column: 1,
		parent: index === 0 ? -1 : 0,
		arity: 0,
		textHash: `${index === 0 ? url : name}`,
		shapeHash: `${index === 0 ? url : name}`,
	});
	return {
		id,
		baseId,
		hash: `hash-${url.replaceAll(/\W/g, '-')}-${functions.join('-').replaceAll(/\W/g, '-')}`,
		kind,
		url,
		functions: ['', ...functions].map(record),
	};
}

/** Functions whose name starts with `$` belong to the framework of the tests. */
export function isTransparent(_: ScriptRecord, fn: FunctionRecord): boolean {
	return fn.name.startsWith('$');
}

/** The causal tree of a recording, without the framework of the tests. */
export function buildTree(recording: Recording): CausalTree {
	const labels = new LabelTable();
	return buildCausalTree(recording, { labels, functions: labelFunctions(recording.scripts, labels, isTransparent) });
}

/** The causal tree as text, for expectations. */
export function printTree(recording: Recording, options: PrintCausalTreeOptions = {}): string {
	return [...printCausalTree(buildTree(recording), options)].join('\n');
}
