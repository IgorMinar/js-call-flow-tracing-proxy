import { strip } from '../../instrument/strip.ts';
import type { Agent, Realm } from './agent.ts';
import { isCodeUrl, type CodeUrls } from './code-urls.ts';
import type { Dom } from './dom.ts';
import { scriptKindOf } from './markup.ts';
import { append, isObject, methodOf, weakMapDelete, weakMapGet, weakMapSet } from './intrinsics.ts';

/**
 * Undoes changes that only the browser should see.
 *
 * @param isRefused Whether the browser threw an error, and so didn't look at the elements.
 */
export type Undo = (isRefused?: boolean) => void;

/** Elements that load code. */
export interface FoundElements {
	/** Scripts and links. */
	scripts: Element[];
	iframes: Element[];
}

/** Instruments the scripts that the application adds to a document as elements. */
export interface ScriptElements {
	/**
	 * Finds the scripts, the links that load one, and the iframes, in nodes that are about to become part of a document.
	 *
	 * @param nodes The arguments of a method such as `append()`, which can also be strings.
	 */
	find(nodes: ArrayLike<unknown>): FoundElements;
	/** Gives the elements their instrumented code. The browser reads it at the moment when it gets them. */
	prepare(elements: Element[]): Undo;
	/**
	 * Runs a function that changes the children of a script in a document. The browser runs a script that was empty before
	 * as soon as it has code.
	 */
	changeChildren<T>(script: Element, change: () => T): T;
	/** Prepares a script in a document that is about to get this URL. Returns the URL that it should get instead. */
	prepareUrl(script: Element, url: string): { url: string; undo: Undo };
	/** Gives a script that the proxy instrumented its original text back, once the browser has read it. */
	restoreText(script: Element): void;
}

/** What scripts have for a URL. In SVG it's one of the last two. */
const URL_ATTRIBUTES = ['src', 'href', 'xlink:href'];

const keep: Undo = () => {};

export function createScriptElements(
	agent: Agent,
	{ global, trust }: Realm,
	{ dom, codeUrls }: { dom: Dom; codeUrls: CodeUrls },
): ScriptElements {
	const { dynamicCode, connection, startedScripts, log } = agent;
	const { MutationObserver } = global;
	const observe = methodOf(MutationObserver.prototype, 'observe');
	const disconnect = methodOf(MutationObserver.prototype, 'disconnect');

	/** Watch the scripts that are still empty. */
	const watchers = new WeakMap<object, MutationObserver>();

	const originalOf = (text: string): string => log.quietly(() => strip(text));
	const kindOf = (script: Element): 'script' | 'module' | undefined =>
		log.quietly(() => scriptKindOf((name) => dom.getAttribute(script, name)));

	function change(element: Element, name: string, value: string | null, steps: Undo[]): void {
		const original = dom.getAttribute(element, name);
		const isUrl = name !== 'integrity' && name !== 'type';
		const set = (newValue: string | null): void =>
			dom.ownChanges.hideAttributes(element, () => {
				if (newValue === null) dom.removeAttribute(element, name);
				else dom.setAttribute(element, name, isUrl ? trust.scriptUrl(newValue) : newValue);
			});
		set(value);
		append(steps, () => set(original));
	}

	/** The browser would refuse the instrumented code. The proxy compares the original with the hashes instead. */
	function hideIntegrity(element: Element, url: string, steps: Undo[]): void {
		const integrity = dom.getAttribute(element, 'integrity');
		if (!integrity) return;
		connection.reportIntegrity(url, integrity);
		change(element, 'integrity', null, steps);
	}

	function prepareLink(link: Element, steps: Undo[]): void {
		const rel = dom.getAttribute(link, 'rel') ?? '';
		const as = dom.getAttribute(link, 'as') ?? '';
		const loadsScript = log.quietly(
			() => /\bmodulepreload\b/i.test(rel) || (/\bpreload\b/i.test(rel) && /^script$/i.test(as)),
		);
		if (loadsScript) hideIntegrity(link, dom.urlOf(link), steps);
	}

	function prepareScript(script: Element, steps: Undo[]): void {
		const kind = kindOf(script);
		if (!kind || weakMapGet(startedScripts, script)) return;
		append(steps, (isRefused) => {
			if (isRefused) weakMapDelete(startedScripts, script);
		});
		for (let i = 0; i < URL_ATTRIBUTES.length; i++) {
			const name = URL_ATTRIBUTES[i]!;
			const url = dom.getAttribute(script, name);
			if (url === null) continue;
			weakMapSet(startedScripts, script, keep);
			if (!isCodeUrl(url)) return hideIntegrity(script, dom.urlOf(script), steps);
			const instrumentedUrl = instrumentUrl(url, kind);
			if (instrumentedUrl !== url) change(script, name, instrumentedUrl, steps);
			return;
		}
		// The browser waits until there is some code.
		if (dom.textOf(script) === '') return watchEmptyScript(script);
		const restore = (): void => {
			// Otherwise, a script before it in the same insertion has emptied it, and the browser still waits for its code.
			if (weakMapGet(startedScripts, script)) restoreText(script);
		};
		if (!dom.isConnected(script)) {
			dom.replaceText(script, takeCode(script, kind));
			append(steps, restore);
		} else {
			// The application moves a script that didn't run before, for example because it had another type.
			whileInert(script, () => dom.replaceText(script, takeCode(script, kind)));
			append(steps, () => whileInert(script, restore));
		}
	}

	/** Runs a function that changes the children of a script in a document, without starting the script. */
	function whileInert<T>(script: Element, run: () => T): T {
		const steps: Undo[] = [];
		change(script, 'type', 'text/plain', steps);
		try {
			return run();
		} finally {
			undoAll(steps)();
		}
	}

	/** Empties a script that the browser is about to read, and returns what it should read instead. */
	function takeCode(script: Element, kind: 'script' | 'module'): string {
		const text = dom.textOf(script);
		const original = originalOf(text);
		const undo = dom.replaceText(script, trust.script(''));
		// The proxy already instrumented the text if the application moves a script from HTML to another document.
		const isInstrumented = original !== text;
		weakMapSet(startedScripts, script, isInstrumented ? () => dom.replaceText(script, trust.script(original)) : undo);
		return trust.script(isInstrumented ? text : dynamicCode.instrumentInline(text, kind));
	}

	function changeChildren<T>(script: Element, changeThem: () => T): T {
		const kind = kindOf(script);
		// Is a real one while the script waits for the scripts before it, which are part of the same insertion.
		const restoreWaiting = weakMapGet(startedScripts, script);
		if (!kind || restoreWaiting === keep || hasUrl(script)) return changeThem();
		const watcher = weakMapGet(watchers, script);
		if (watcher) disconnect(watcher);
		let code: string | undefined;
		try {
			return whileInert(script, () => {
				restoreWaiting?.();
				weakMapDelete(startedScripts, script);
				try {
					return changeThem();
				} finally {
					if (dom.textOf(script) !== '') code = takeCode(script, kind);
				}
			});
		} finally {
			if (code === undefined) {
				watchEmptyScript(script);
			} else {
				dom.replaceText(script, code);
				// Firefox keeps waiting. The insertion restores the text in the end.
				if (!restoreWaiting) restoreText(script);
			}
		}
	}

	function restoreText(script: Element): void {
		const undo = weakMapGet(startedScripts, script);
		weakMapSet(startedScripts, script, keep);
		if (undo) return undo();
		const text = dom.textOf(script);
		const original = originalOf(text);
		if (original !== text) dom.replaceText(script, trust.script(original));
	}

	/** Some browsers also run a script when the application changes a text node in it. That's too rare to look for it. */
	function watchEmptyScript(script: Element): void {
		let observer = weakMapGet(watchers, script);
		if (!observer) {
			observer = new MutationObserver(() => {
				if (dom.textOf(script) === '') return;
				disconnect(observer!);
				if (weakMapGet(startedScripts, script)) return;
				const message = "A script isn't recorded, because it got its code after it was added to the document.";
				connection.sendMessage({ type: 'warning', message });
			});
			weakMapSet(watchers, script, observer);
		}
		observe(observer, script, { childList: true, characterData: true, subtree: true });
	}

	function hasUrl(script: Element): boolean {
		for (let i = 0; i < URL_ATTRIBUTES.length; i++) {
			if (dom.getAttribute(script, URL_ATTRIBUTES[i]!) !== null) return true;
		}
		return false;
	}

	function instrumentUrl(url: string, kind: 'script' | 'module'): string {
		const content = codeUrls.read(url);
		if (content) return codeUrls.create(url, dynamicCode.instrument(content.text, kind), content.type);
		const message = "A script from a blob isn't recorded, because the application didn't create the blob from text.";
		connection.sendMessage({ type: 'warning', message });
		return url;
	}

	const undoAll = (steps: Undo[]): Undo => {
		return (isRefused) => {
			for (let i = steps.length - 1; i >= 0; i--) steps[i]!(isRefused);
		};
	};
	const addTo = ({ scripts, iframes }: FoundElements, element: Element): void => {
		const name = dom.localName(element);
		if (name === 'script' || name === 'link') append(scripts, element);
		else if (name === 'iframe') append(iframes, element);
	};

	return {
		find(nodes) {
			const found: FoundElements = { scripts: [], iframes: [] };
			for (let i = 0; i < nodes.length; i++) {
				const node = nodes[i];
				if (!isObject(node)) continue;
				dom.visit(node, (element) => addTo(found, element));
			}
			return found;
		},
		prepare(elements) {
			const steps: Undo[] = [];
			for (let i = 0; i < elements.length; i++) {
				if (dom.localName(elements[i]) === 'script') prepareScript(elements[i]!, steps);
				else prepareLink(elements[i]!, steps);
			}
			return undoAll(steps);
		},
		changeChildren,
		prepareUrl(script, url) {
			const steps: Undo[] = [];
			const kind = kindOf(script);
			if (!kind || weakMapGet(startedScripts, script)) return { url, undo: undoAll(steps) };
			weakMapSet(startedScripts, script, keep);
			if (isCodeUrl(url)) return { url: instrumentUrl(url, kind), undo: undoAll(steps) };
			hideIntegrity(script, url, steps);
			return { url, undo: undoAll(steps) };
		},
		restoreText,
	};
}
