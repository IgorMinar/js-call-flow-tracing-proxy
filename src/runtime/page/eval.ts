import type { Agent, Realm, RealmGlobal } from './agent.ts';
import { disguise, getterOf } from './patching.ts';
import { isCallable, isObject, toDomString, weakMapGet, weakMapSet, type Callable } from './intrinsics.ts';
import { prepareWindow } from './windows.ts';

/** Stands in for `eval`, or for an object that it's read from. */
export interface EvalReplacement {
	/** Runs code like the browser's function does under another name, which is always outside of any function. */
	run: Callable;
	/** Has nothing but `run`, as its property `eval`. The browser's function ignores `this`. */
	owner: object;
}

/**
 * Prepares the realm for code that calls `eval()` under another name, such as `window.eval(code)` or `(0, eval)(code)`.
 *
 * The property itself keeps the browser's own function, because only that one can see the local variables of its caller,
 * and because the application can replace it. So the instrumentation passes everything that reads it to a hook.
 */
export function installEval(agent: Agent, { global, trust }: Realm): void {
	const native: Callable = global.eval;
	// An arrow function, because the browser's function isn't a constructor either.
	const run = (code: unknown): unknown => {
		const isCode = typeof code === 'string' || trust.isScript(code);
		return native(isCode ? trust.scriptLike(code, agent.dynamicCode.instrument(toDomString(code), 'eval')) : code);
	};
	disguise(agent.originals, run, native);
	weakMapSet(agent.evalReplacements, native, { run, owner: { __proto__: null, eval: run } });
}

/** Creates the hooks for the expressions that `findEvalUses()` finds. */
export function createEvalHooks(agent: Agent, realm: Realm): { evalName: Callable; evalOwner: Callable } {
	const { global } = realm;
	const { evalReplacements } = agent;
	// It throws for everything that isn't a window.
	const windowOf = getterOf(global, 'window');

	const isGlobal = (value: object): value is RealmGlobal => {
		if (value === global) return true;
		try {
			if (windowOf?.(value) !== value) return false;
		} catch {
			return false;
		}
		return prepareWindow(agent, realm, value as RealmGlobal);
	};

	return {
		evalName: (_: 0, value: unknown) =>
			isCallable(value) ? (weakMapGet(evalReplacements, value)?.run ?? value) : value,
		evalOwner(_: 0, owner: unknown) {
			if (!isObject(owner) || !isGlobal(owner)) return owner;
			const value: unknown = owner.eval;
			return isCallable(value) ? (weakMapGet(evalReplacements, value)?.owner ?? owner) : owner;
		},
	};
}
