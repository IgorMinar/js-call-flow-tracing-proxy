import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { rolldown } from 'rolldown';
import { escapeForInlineScript } from '../proxy/page-scripts.ts';

/**
 * Bundles the runtime into one classic script. It can be part of an inline `<script>` element, and of the code of a
 * worker. It expects its configuration in `globalThis.__ftConfig`, see `RuntimeConfig`.
 *
 * ```js
 * const runtime = { code: await bundleRuntime() };
 * ```
 */
export async function bundleRuntime(): Promise<string> {
	const build = await rolldown({
		input: fileURLToPath(new URL('./page/main.ts', import.meta.url)),
		platform: 'browser',
		tsconfig: false,
	});
	try {
		const { output } = await build.generate({ format: 'esm', minify: true, comments: false });
		return wrap(output[0].code);
	} finally {
		await build.close();
	}
}

/**
 * Globals that the bundle, including the parser, uses while the application runs. The application can replace them, so
 * they become local variables. `intrinsics.ts` does the same for methods.
 */
const CAPTURED_GLOBALS = [
	'Array',
	'Error',
	'Int32Array',
	'JSON',
	'Map',
	'Math',
	'Number',
	'Object',
	'Proxy',
	'Reflect',
	'RegExp',
	'Set',
	'String',
	'Symbol',
	'SyntaxError',
	'WeakMap',
	'WeakRef',
];

/** The runtime installs its own code in iframes and workers. It gets the code from the function around it. */
function wrap(code: string): string {
	const captures = `const{${CAPTURED_GLOBALS.join(',')}}=globalThis;`;
	// It goes in front of other code, which should keep its line numbers. The bundler only leaves line breaks in template
	// literals, where the escape sequence means the same.
	const body = code.trimEnd().replaceAll('\n', '\\n');
	const script = escapeForInlineScript(`(function __ftRuntime(){"use strict";${captures}${body}})();`);
	// Escaping is only correct in literals. If it broke the code, this throws.
	new Script(script);
	return script;
}
