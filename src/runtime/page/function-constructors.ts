import type { Agent, Realm } from './agent.ts';
import { replaceConstructor } from './patching.ts';
import {
	construct,
	getPrototypeOf,
	setPrototypeOf,
	toDomString,
	type Callable,
	type Constructor,
} from './intrinsics.ts';

/**
 * Wraps `new Function()`, and its siblings for asynchronous functions and generators. Those have no global name, only
 * the `constructor` property of a prototype refers to them.
 */
export function installFunctionConstructors(agent: Agent, realm: Realm): void {
	const { global } = realm;
	replaceFunctionConstructor(agent, realm, global, 'Function', 'function');
	// When the runtime prepares another realm from outside, it can't get that realm's prototypes.
	if (global !== globalThis) return;
	const functions = {
		'async function': async () => {},
		'function*': function* () {},
		'async function*': async function* () {},
	};
	for (const [prefix, example] of Object.entries(functions)) {
		replaceFunctionConstructor(agent, realm, Object.getPrototypeOf(example), 'constructor', prefix);
	}
}

/** @param prefix What the text of the functions starts with. */
function replaceFunctionConstructor(agent: Agent, realm: Realm, owner: object, name: string, prefix: string): void {
	const { originals, dynamicCode } = agent;
	const { trust } = realm;
	const nativeEval = realm.global.eval;

	const replacement = replaceConstructor(originals, owner, name, {
		apply: (native: Constructor, _self, args: unknown[]) => create(native, args, native),
		construct: (native: Constructor, args: unknown[], newTarget: Constructor) =>
			create(native, args, newTarget === replacement ? native : newTarget),
	});

	function create(native: Constructor, args: unknown[], newTarget: Constructor): Callable {
		let parameters = '';
		let body = '';
		for (let i = 0; i < args.length; i++) {
			// Convert every argument only once, because the application can notice it.
			const text = toDomString(args[i]);
			if (!trust.isScript(args[i])) args[i] = text;
			if (i === args.length - 1) body = text;
			else parameters += (i > 0 ? ',' : '') + text;
		}
		// The browser reports syntax errors, and enforces the content security policy.
		const created: Callable = construct(native, args, newTarget);
		const source = `(${prefix} anonymous(${parameters}\n) {\n${body}\n})`;
		const code = dynamicCode.instrument(source, 'function');
		if (code === source) return created;
		try {
			const instrumented: Callable = nativeEval(trust.script(code));
			// The functions of a subclass have its prototype.
			return newTarget === native ? instrumented : setPrototypeOf(instrumented, getPrototypeOf(created)!);
		} catch {
			return created;
		}
	}
}
