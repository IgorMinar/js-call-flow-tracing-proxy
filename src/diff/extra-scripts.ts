import type { FunctionCatalog, FunctionSource } from './functions.ts';

/**
 * Knows which scripts only one mode loads, such as the app shell around a micro-frontend.
 *
 * Their functions can run in the middle of code that both modes have, for example as listeners of an event that it
 * dispatches. That doesn't say anything about the code itself. It's a result of what the additional script did before.
 */
export class ExtraScripts {
	#a: Map<number, FunctionSource>;
	#b: Map<number, FunctionSource>;
	/** Hashes of the scripts. */
	#scripts: Set<string>;

	constructor({ sources }: FunctionCatalog) {
		const [a, b] = sources as [Map<number, FunctionSource>, Map<number, FunctionSource>];
		this.#a = a;
		this.#b = b;
		const onlyIn = (mode: Map<number, FunctionSource>, other: Map<number, FunctionSource>): string[] =>
			[...mode]
				.filter(([label, { fn }]) => fn.kind === 'toplevel' && !other.has(label))
				.map(([, { script }]) => script.hash);
		this.#scripts = new Set([...onlyIn(a, b), ...onlyIn(b, a)]);
	}

	/**
	 * Whether a call goes from code that is the same in both modes to such a script. If the caller changed, that's the
	 * better explanation. Both arguments are labels, and `caller` is 0 for the page.
	 */
	explain(caller: number, called: number): boolean {
		const [a, b] = [this.#a.get(called), this.#b.get(called)];
		const source = a && b ? undefined : (a ?? b);
		if (!source || !this.#scripts.has(source.script.hash)) return false;
		return caller === 0 || this.#a.get(caller)?.fn.textHash === this.#b.get(caller)?.fn.textHash;
	}
}
