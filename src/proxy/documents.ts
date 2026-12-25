/** What documents say about the scripts they load, which the proxy needs when the browser requests those scripts. */
import type { ScriptKind } from '../trace/types.ts';

/** A document can load the same file as a classic script and as a module. */
export type HintedKind = Extract<ScriptKind, 'script' | 'module'> | 'both';

export interface ScriptHint {
	/** From the elements that load the script. */
	kind?: HintedKind;
	/** From the `charset` attribute. */
	charset?: string;
	/** The proxy removes `integrity` from the page, and checks it instead of the browser. */
	integrity?: string;
}

/** Hints by the URL of the script. */
export class ScriptHints {
	readonly #hints = new Map<string, ScriptHint>();

	/** Remembers what a `<script>` element says about its script. */
	addScript(url: string, hint: ScriptHint): void {
		const known = this.#hints.get(url);
		this.#hints.set(url, { ...known, ...hint, ...mergeKinds(known, hint) });
	}

	/** Remembers what a preload link or an import map says. A `<script>` element for the same URL knows better. */
	addPreload(url: string, hint: ScriptHint): void {
		const known = this.#hints.get(url);
		this.#hints.set(url, { ...hint, ...known, ...mergeKinds(known, hint) });
	}

	get(url: string): ScriptHint | undefined {
		return this.#hints.get(url);
	}
}

function mergeKinds(a: ScriptHint | undefined, b: ScriptHint): ScriptHint {
	return a?.kind && b.kind && a.kind !== b.kind ? { kind: 'both' } : {};
}

/** A document that went through the proxy. */
export class DocumentRecord {
	/** Policies that the browser enforces, as the application sent them. Grows when a `<meta>` element adds one. */
	readonly policies: string[] = [];
	/** Allows the scripts that the proxy added or changed. */
	readonly nonce: string;
	readonly scripts: ScriptHints = new ScriptHints();
	/** Scripts without a declared encoding use this one. */
	encoding: string | undefined;

	constructor(nonce: string) {
		this.nonce = nonce;
	}
}

export class DocumentRegistry {
	/**
	 * Hints for scripts that don't run in the document that contains them. Web Fragments runs the scripts of a fragment
	 * in an iframe, and the browser then names the iframe's document in the request.
	 */
	readonly detachedScripts: ScriptHints = new ScriptHints();
	readonly #documents = new Map<string, DocumentRecord>();
	readonly #scripts = new Set<string>();
	readonly #serviceWorkers = new Set<string>();
	/** URLs of scripts that the browser already has. */
	readonly #sentScripts = new Set<string>();

	addDocument(url: string, document: DocumentRecord): void {
		this.#documents.set(url, document);
	}

	getDocument(url: string | undefined): DocumentRecord | undefined {
		return url === undefined ? undefined : this.#documents.get(url);
	}

	/** Remembers that a URL is a script. A CORS request that comes from a script is an import. */
	addScript(url: string, { isServiceWorker }: { isServiceWorker: boolean }): void {
		this.#scripts.add(url);
		if (isServiceWorker) this.#serviceWorkers.add(url);
	}

	isScript(url: string | undefined): boolean {
		return url !== undefined && this.#scripts.has(url);
	}

	isServiceWorker(url: string | undefined): boolean {
		return url !== undefined && this.#serviceWorkers.has(url);
	}

	hasServiceWorker(origin: string): boolean {
		return [...this.#serviceWorkers].some((url) => URL.parse(url)?.origin === origin);
	}

	markSent(url: string): void {
		this.#sentScripts.add(url);
	}

	/**
	 * Remembers an `integrity` attribute that a script of the page set. The page says so right before it requests the
	 * script.
	 *
	 * @returns Whether it's in time to check the script.
	 */
	addIntegrity(documentUrl: string, url: string, integrity: string): boolean {
		const scripts = this.getDocument(documentUrl)?.scripts ?? this.detachedScripts;
		const isKnown = scripts.get(url)?.integrity === integrity;
		scripts.addScript(url, { integrity });
		return isKnown || !this.#sentScripts.has(url);
	}

	/**
	 * Finds what is known about a script. The hints belong to the document that requests it, because another document can
	 * describe the same URL differently. The browser doesn't always say which document that is: imports name the importing
	 * script, and a referrer policy can hide it. Then the hints of all documents count.
	 */
	hintsFor(url: string, referrer: string | undefined): ScriptHint[] {
		const own = this.getDocument(referrer);
		if (own) return [own.scripts.get(url) ?? this.detachedScripts.get(url)].filter((hint) => hint !== undefined);
		const all = [...this.#documents.values()].map(({ scripts }) => scripts.get(url));
		return [...all, this.detachedScripts.get(url)].filter((hint) => hint !== undefined);
	}

	/** Moves the hints along when a script's URL redirects, because they describe the final response. */
	followRedirect(from: string, to: string, referrer: string | undefined): void {
		const own = this.getDocument(referrer)?.scripts;
		for (const scripts of [this.detachedScripts, ...(own ? [own] : this.#allScripts())]) {
			const hint = scripts.get(from);
			if (hint) scripts.addScript(to, hint);
		}
	}

	#allScripts(): ScriptHints[] {
		return [...this.#documents.values()].map(({ scripts }) => scripts);
	}
}
