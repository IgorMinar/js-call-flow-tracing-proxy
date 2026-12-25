import { strip } from '../../instrument/strip.ts';
import { removeGuard } from '../../proxy/page-scripts.ts';
import { HOOK_PREFIX } from '../protocol.ts';
import type { Agent, Realm } from './agent.ts';
import { isCodeUrl, type CodeUrls } from './code-urls.ts';
import type { Dom } from './dom.ts';
import { scriptKindOf } from './markup.ts';
import { append, includes, isObject, methodOf, weakMapGet, weakMapSet } from './intrinsics.ts';

/** Undoes changes that only the browser should see. */
export type Undo = () => void;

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
	/** Prepares a script in a document that is about to get this URL. Returns the URL that it should get instead. */
	prepareUrl(script: Element, url: string): { url: string; undo: Undo };
	/** Gives a script that the proxy instrumented its original text back, once the browser has read it. */
	restoreText(script: Element): void;
}

/** What scripts have for a URL. In SVG it's one of the last two. */
const URL_ATTRIBUTES = ['src', 'href', 'xlink:href'];

export function createScriptElements(
	agent: Agent,
	{ global, trust }: Realm,
	{ dom, codeUrls }: { dom: Dom; codeUrls: CodeUrls },
): ScriptElements {
	const { dynamicCode, connection, startedScripts, log } = agent;
	const { MutationObserver } = global;
	const observe = methodOf(MutationObserver.prototype, 'observe');
	const disconnect = methodOf(MutationObserver.prototype, 'disconnect');

	function change(element: Element, name: string, value: string | undefined, steps: Undo[]): void {
		const original = dom.getAttribute(element, name)!;
		const trusted = (text: string): string => (name === 'integrity' ? text : trust.scriptUrl(text));
		dom.ownChanges.hideAttributes(element, () => {
			if (value === undefined) dom.removeAttribute(element, name);
			else dom.setAttribute(element, name, trusted(value));
		});
		append(steps, () =>
			dom.ownChanges.hideAttributes(element, () => dom.setAttribute(element, name, trusted(original))),
		);
	}

	/** The browser would refuse the instrumented code. The proxy compares the original with the hashes instead. */
	function hideIntegrity(element: Element, url: string, steps: Undo[]): void {
		const integrity = dom.getAttribute(element, 'integrity');
		if (!integrity) return;
		connection.reportIntegrity(url, integrity);
		change(element, 'integrity', undefined, steps);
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
		const kind = log.quietly(() => scriptKindOf(dom.getAttribute(script, 'type')));
		if (!kind || weakMapGet(startedScripts, script)) return;
		for (let i = 0; i < URL_ATTRIBUTES.length; i++) {
			const name = URL_ATTRIBUTES[i]!;
			const url = dom.getAttribute(script, name);
			if (url === null) continue;
			weakMapSet(startedScripts, script, true);
			if (!isCodeUrl(url)) return hideIntegrity(script, dom.urlOf(script), steps);
			const instrumentedUrl = instrumentUrl(url, kind);
			if (instrumentedUrl !== url) change(script, name, instrumentedUrl, steps);
			return;
		}
		const text = dom.textOf(script);
		// The browser waits until there is some.
		if (text === '') return watchEmptyScript(script);
		weakMapSet(startedScripts, script, true);
		// The proxy already instrumented it if the application moves a script from HTML to another document.
		if (includes(text, HOOK_PREFIX)) return append(steps, () => restoreText(script));
		const code = dynamicCode.instrumentInline(text, kind);
		if (code !== text) append(steps, dom.replaceText(script, trust.script(code)));
	}

	function restoreText(script: Element): void {
		weakMapSet(startedScripts, script, true);
		const text = dom.textOf(script);
		if (!includes(text, HOOK_PREFIX)) return;
		const original = log.quietly(() => strip(removeGuard(text)));
		if (original !== text) dom.replaceText(script, trust.script(original));
	}

	/** Rare enough to only say so, instead of looking at every change of every text. */
	function watchEmptyScript(script: Element): void {
		const observer = new MutationObserver(() => {
			disconnect(observer);
			if (weakMapGet(startedScripts, script) || dom.textOf(script) === '') return;
			const message = "A script isn't recorded, because it got its code after it was added to the document.";
			connection.sendMessage({ type: 'warning', message });
		});
		observe(observer, script, { childList: true });
	}

	function instrumentUrl(url: string, kind: 'script' | 'module'): string {
		const content = codeUrls.read(url);
		if (content) return codeUrls.create(url, dynamicCode.instrument(content.text, kind), content.type);
		const message = "A script from a blob isn't recorded, because the application didn't create the blob from text.";
		connection.sendMessage({ type: 'warning', message });
		return url;
	}

	const undoAll = (steps: Undo[]): Undo => {
		return () => {
			for (let i = steps.length - 1; i >= 0; i--) steps[i]!();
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
				if (dom.nodeType(node) === 1) addTo(found, node as Element);
				if (!dom.hasChildNodes(node)) continue;
				const elements = dom.findAll(node, 'script,link[integrity],iframe');
				for (let j = 0; j < elements.length; j++) addTo(found, elements[j]!);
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
		prepareUrl(script, url) {
			const steps: Undo[] = [];
			const kind = log.quietly(() => scriptKindOf(dom.getAttribute(script, 'type')));
			if (!kind || weakMapGet(startedScripts, script)) return { url, undo: undoAll(steps) };
			weakMapSet(startedScripts, script, true);
			if (isCodeUrl(url)) return { url: instrumentUrl(url, kind), undo: undoAll(steps) };
			hideIntegrity(script, url, steps);
			return { url, undo: undoAll(steps) };
		},
		restoreText,
	};
}
