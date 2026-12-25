/** Finds out which file a function comes from, to tell the application's own code from the libraries in a bundle. */

import { originalPositionFor } from '@jridgewell/trace-mapping';
import { parseSourceMap } from '../trace/source-map.ts';
import type { FunctionRecord, Recording, ScriptRecord } from '../trace/types.ts';

/** Returns the path of the file in which a function was written, if the script says so. */
type PathFinder = (fn: FunctionRecord) => string | undefined;

/** The files in which the functions of some recordings were written. Scripts are read when they are needed. */
export class AuthoredPaths {
	#recordings: readonly Recording[];
	#finders: Map<string, PathFinder> = new Map();

	constructor(recordings: readonly Recording[]) {
		this.#recordings = recordings;
	}

	/** The path according to the source map, or to the comments that some bundlers add. */
	pathOf(script: ScriptRecord, fn: FunctionRecord): string | undefined {
		let find = this.#finders.get(script.hash);
		if (!find) this.#finders.set(script.hash, (find = this.#createFinder(script)));
		return find(fn);
	}

	/** Whether a package manager has installed the function. */
	isLibrary(script: ScriptRecord, fn: FunctionRecord): boolean {
		return isInstalled(script.url) || isInstalled(this.pathOf(script, fn) ?? '');
	}

	#createFinder(script: ScriptRecord): PathFinder {
		const map = parseSourceMap(this.#read((recording) => recording.readSourceMap(script.hash)) ?? '');
		if (map) {
			const [firstSource = ''] = map.resolvedSources;
			// The top level of a bundle belongs to all of its files.
			const isUniform =
				map.resolvedSources.length === 1 || map.resolvedSources.every((source) => source && isInstalled(source));
			return ({ kind, line, column }) => {
				if (kind === 'toplevel') return isUniform ? (firstSource ?? undefined) : undefined;
				return originalPositionFor(map, { line, column: column - 1 }).source ?? undefined;
			};
		}
		const comments = this.#read((recording) => recording.readSource(script.hash))?.matchAll(FILE_COMMENT) ?? [];
		const files = Array.from(comments, ({ index, groups }) => ({ start: index, path: groups?.['path'] }));
		return ({ kind, start }) => (kind === 'toplevel' ? undefined : files.findLast((file) => file.start <= start)?.path);
	}

	#read(read: (recording: Recording) => string | undefined): string | undefined {
		for (const recording of this.#recordings) {
			const text = read(recording);
			if (text !== undefined) return text;
		}
		return undefined;
	}
}

/** esbuild writes `// path` before the code of a file, and Rolldown `//#region path`, unless the bundle is minified. */
const FILE_COMMENT = /^\/\/(?:(?:#region)? (?<path>\S+\.[cm]?[jt]sx?)|#endregion)$/gm;

function isInstalled(path: string): boolean {
	return /(?:^|\/)node_modules\//.test(path);
}
