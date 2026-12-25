/**
 * Recognizes the functions that bundlers and compilers add to an application. They are hidden in every comparison,
 * because which of them exist depends on the settings of a build, and nobody wrote them.
 */

import type { FunctionRecord, ScriptRecord } from '../trace/types.ts';

/** The names that esbuild, Rolldown, Rollup, Vite, webpack and TypeScript use, if the code isn't minified. */
const NAMES = new RegExp(
	`^(?:${[
		'__(?:commonJS|esm)(?:Min)?',
		'__(?:export(?:All|Star)?|reExport|toESM|toCommonJS|copyProps|require|name|glob)',
		'__(?:publicField|private\\w+|accessCheck|typeError|defNormalProp|earlyAccess)',
		'__(?:spreadValues|spreadProps|objRest|template|decorate\\w*|runInitializers|using|callDispose)',
		'__(?:async|await|asyncGenerator|yieldStar|forAwait)',
		'__(?:awaiter|generator|assign|rest|spreadArray|extends|importDefault|importStar|createBinding)',
		'__webpack_require__',
		'__vite__mapDeps',
		'__vitePreload',
		'getDefaultExportFromCjs',
	].join('|')})\\$?\\d*$`,
);

/** What a minifier keeps of esbuild's helpers for the fields and private members of a class. */
const TEXTS =
	/Cannot add the same private member more than once|["'`](?:read from|write to) private field["'`]|["'`]access private method["'`]|\.has\(\w+\) ?\|\| ?\w+\(["'`]Cannot ["'`]|enumerable: ?(?:!0|true), ?configurable: ?(?:!0|true), ?writable: ?(?:!0|true), ?value(?:: ?\w+)? ?\}\) ?: ?\w+\[|^\(?(\w+)\)? ?=> ?\{\s*throw TypeError\(\1\);?\s*\}$|typeof (\w+) ?!=(?:=)? ?["'`]symbol["'`] ?\? ?\2 ?\+/;

/** The wrapper that runs the function of a CommonJS module when it's needed for the first time. */
const MODULE_WRAPPER = /\(\w+ ?= ?\{ ?exports: ?\{ ?\} ?\}\)\.exports, ?\w+\)/;

/** `(exports, module) => { … }`, in which bundlers put the code of a CommonJS module. Minifiers rename the parameters. */
const MODULE_FUNCTION =
	/^(?:"[^"]*"|'[^']*')?\((?:exports|__unused_rolldown_module\w*)\w*(?:, ?(?:module|__unused\w*)\w*)?\) ?(?:=> ?)?\{/;

/**
 * How the polyfill starts that Vite adds to the entry of an application for browsers without `modulepreload`. It's longer
 * than all other helpers.
 */
const PRELOAD_POLYFILL =
	/^function[^{]*\{\s*(?:const|let|var) ([\w$]+) ?= ?document\.createElement\(["'`]link["'`]\)\.relList[,;]\s*if ?\(!?\(?\1 ?&& ?\1\.supports ?&& ?\1\.supports\(["'`]modulepreload["'`]\)/;

const MAX_HELPER_LENGTH = 400;

export function isBundlerHelper({ functions }: ScriptRecord, fn: FunctionRecord, source: string): boolean {
	if (fn.kind === 'toplevel') return false;
	const startOf = ({ start, end }: FunctionRecord): string =>
		source.slice(start, Math.min(end, start + MAX_HELPER_LENGTH));
	if (MODULE_FUNCTION.test(startOf(fn))) return true;
	// Helpers contain other functions, which have no name of their own.
	const around: FunctionRecord[] = [];
	for (
		let outer: FunctionRecord | undefined = fn;
		outer && outer.kind !== 'toplevel';
		outer = functions[outer.parent]
	) {
		around.push(outer);
	}
	if (around.some((outer) => PRELOAD_POLYFILL.test(startOf(outer)))) return true;
	for (const outer of around) {
		if (NAMES.test(outer.name)) return true;
		if (outer.end - outer.start > MAX_HELPER_LENGTH) return false;
		const text = startOf(outer);
		if (TEXTS.test(text) || MODULE_WRAPPER.test(text)) return true;
	}
	return false;
}
