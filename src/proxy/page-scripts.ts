/**
 * The code that the proxy adds to documents, workers and scripts. The runtime itself comes from `src/runtime`; this is
 * only what connects it to the page.
 */
import { HOOK_PREFIX, type RuntimeConfig } from '../runtime/protocol.ts';

/** Suffixes of all the hooks that instrumented code calls. */
const HOOKS = ['E', 'X', 'A', 'N', 'U', 'UA', 'Y', 'R', 'C', 'K', 'W', 'S', 'Z', 'V', 'Q', 'G', 'I', 'P'];

/** The last characters of a guard. */
const GUARD_END = `/*${HOOK_PREFIX}Guard*/`;

export interface PageScriptOptions {
	/** The runtime, as a classic script. */
	runtimeCode: string;
	/** The kind of agent is left out, because the proxy can't always tell the kinds of workers apart. */
	config: Omit<RuntimeConfig, 'agent'>;
}

export interface PageScripts {
	/** For a document: installs everything, and then removes its own script element. */
	document: string;
	/** For a worker: goes in front of its script. */
	worker: string;
	/**
	 * For a service worker that handles requests. It also hides the reserved path from the application's `fetch`
	 * listener, so that the application can't see or answer the tool's own requests.
	 */
	serviceWorker: string;
	/** Goes in front of every instrumented script, for the realms that the proxy couldn't prepare. See `createGuard()`. */
	guard: string;
}

export function createPageScripts(options: PageScriptOptions): PageScripts {
	const { path } = options.config;
	const guard = createGuard(path);
	const runtime = installRuntime(options);
	return {
		document: `${runtime}${guard}document.currentScript?.remove();`,
		worker: runtime + guard,
		// The listener has to be the first one, also before the ones that the runtime wraps.
		serviceWorker: hideReservedPath(path) + runtime + guard,
		guard,
	};
}

/** Puts code in front of a script, without changing what the script means. */
export function prependToScript(prefix: string, code: string, kind: 'script' | 'module'): string {
	// A directive only counts at the start of a script, so repeat it in front of the prefix.
	const directive = kind === 'script' && hasUseStrictDirective(code) ? '"use strict";' : '';
	// `#!` is only a comment at the very start, and `-->` only at the start of a line.
	const rest = code.startsWith('#!') ? `//${code}` : /^\s*-->/.test(code) ? `\n${code}` : code;
	return directive + prefix + rest;
}

/** Undoes `prependToScript()` with a guard. */
export function removeGuard(code: string): string {
	const end = code.indexOf(GUARD_END);
	if (end === -1) return code;
	return code.slice(end + GUARD_END.length).replace(/^\/\/(?=#!)|^\n(?=\s*-->)/, '');
}

/** Makes code safe inside a `<script>` element, whatever the document's encoding is. */
export function escapeForInlineScript(code: string): string {
	return code
		.replace(/<(?=\/script|!--)/gi, '\\x3c')
		.replace(/[^\0-\x7f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * True when a script starts with a `"use strict"` directive. Other directives and comments can come before it. Only
 * looks at the start of the script, so it's cheap for large bundles.
 */
export function hasUseStrictDirective(source: string): boolean {
	const trivia = /(?:[\s\ufeff]|\/\/.*|\/\*[^]*?\*\/|<!--.*|(?<![^])#!.*)*/y;
	const string = /(["'])((?:(?!\1)[^\\\n\r]|\\[^])*)\1/y;
	const skip = (pattern: RegExp, position: number): RegExpExecArray | null => {
		pattern.lastIndex = position;
		return pattern.exec(source);
	};

	let position = skip(trivia, 0)?.[0].length ?? 0;
	for (;;) {
		const literal = skip(string, position);
		if (!literal) return false;
		position += literal[0].length;
		const space = skip(trivia, position)?.[0] ?? '';
		position += space.length;
		const next = source.slice(position, position + 10);
		const endsStatement = next === '' || /^[;}]/.test(next);
		// Without a semicolon, a line break ends the statement, unless the next line continues the expression.
		const endsAtLineBreak = /[\n\r]/.test(space) && !/^([.,+\-*/%<>=!&|^?:([`]|in\b|instanceof\b)/.test(next);
		if (!endsStatement && !endsAtLineBreak) return false;
		if (literal[2] === 'use strict') return true;
		if (next.startsWith(';')) position++;
		position += skip(trivia, position)?.[0].length ?? 0;
	}
}

function installRuntime({ runtimeCode, config }: PageScriptOptions): string {
	const agent =
		'g.ServiceWorkerGlobalScope?"serviceworker":g.SharedWorkerGlobalScope?"sharedworker":g.WorkerGlobalScope?"worker":"window"';
	return compact(`
		try{
		(g=>{g.${HOOK_PREFIX}Config={...${JSON.stringify(config)},agent:${agent}}})(globalThis);
	`).concat(runtimeCode, `}catch(e){globalThis.${HOOK_PREFIX}Error=String(e)}`);
}

/**
 * Instrumented code can end up in a realm that has no runtime, for example in an iframe that a script created, or in a
 * worker that was made from a `blob:` URL. Its hooks then come from a parent window of the same origin, or from the
 * runtime that a worker can still load. If there is neither, the hooks do nothing, and the recording gets a warning.
 */
function createGuard(path: string): string {
	return compact(`
		globalThis.${HOOK_PREFIX}E||(g=>{
			let source;
			try{for(let w=g;!source&&w.parent&&w!==w.parent;){w=w.parent;if(w.${HOOK_PREFIX}E)source=w}}catch{}
			if(!source&&g.importScripts&&!g.${HOOK_PREFIX}Error)try{importScripts(g.origin+"${path}/runtime.js")}catch{}
			if(g.${HOOK_PREFIX}E)return;
			for(const name of "${HOOKS.join(' ')}".split(" "))
				Object.defineProperty(g,"${HOOK_PREFIX}"+name,
					{configurable:true,writable:true,value:source?source["${HOOK_PREFIX}"+name]:(token,value)=>value});
			if(!source)try{
				fetch(g.origin+"${path}/warning",{method:"POST",mode:"no-cors",
					body:"The runtime is missing in "+g.location.href+", so its calls aren't recorded. "+(g.${HOOK_PREFIX}Error||"")}).catch(()=>{})
			}catch{}
		})(globalThis);${GUARD_END}
	`);
}

function hideReservedPath(path: string): string {
	return compact(`
		{const send=fetch.bind(globalThis);
		addEventListener("fetch",event=>{
			const {pathname}=new URL(event.request.url);
			if(!pathname.startsWith("${path}/"))return;
			event.stopImmediatePropagation();
			if(pathname==="${path}/last")event.respondWith(send(event.request));
		})}
	`);
}

/** Joins lines, so that the added code doesn't move the application's code to another line. */
function compact(code: string): string {
	return code.replace(/\n\s*/g, '');
}
