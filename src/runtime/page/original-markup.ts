import { MARKER_ATTRIBUTE } from '../protocol.ts';
import type { Realm } from './agent.ts';
import type { Dom } from './dom.ts';
import type { HandlerAttributes } from './handler-attributes.ts';
import { getterOf } from './patching.ts';
import type { ScriptElements } from './script-elements.ts';
import { methodOf } from './intrinsics.ts';

/** Changes the elements that the proxy changed back to what the application wrote. */
export interface OriginalMarkup {
	/** Called when the window starts to load a document. */
	watch(options: { hasHandlers: boolean }): void;
	/** Called when a classic script starts. */
	restoreCurrentScript(): void;
}

/**
 * Applications read their own markup: frameworks compare it with what they would render, and scripts look for elements
 * with a certain attribute. The browser only needs the changes until it has read a script, or compiled a handler. The
 * proxy marks the elements that it changed.
 */
export function createOriginalMarkup(
	{ global }: Realm,
	{ dom, scripts, handlers }: { dom: Dom; scripts: ScriptElements; handlers: HandlerAttributes },
): OriginalMarkup {
	const { MutationObserver, Document, EventTarget } = global;
	const currentScriptOf = getterOf(Document.prototype, 'currentScript')!;
	const readyStateOf = getterOf(Document.prototype, 'readyState')!;
	const nextSiblingOf = getterOf(global.Node.prototype, 'nextSibling')!;
	const parentOf = getterOf(global.Node.prototype, 'parentNode')!;
	const observe = methodOf(MutationObserver.prototype, 'observe');
	const disconnect = methodOf(MutationObserver.prototype, 'disconnect');
	const addListener = methodOf(EventTarget.prototype, 'addEventListener');

	/** Whether the parser is done with an element. The browser only reads a script at its end tag. */
	function isComplete(element: Element): boolean {
		for (let node: Node | null = element; node; node = parentOf(node)) if (nextSiblingOf(node)) return true;
		return false;
	}

	function restore(element: Element): void {
		dom.ownChanges.hideAttributes(element, () => {
			const integrity = dom.getAttribute(element, MARKER_ATTRIBUTE);
			if (integrity) dom.setAttribute(element, 'integrity', integrity);
			dom.removeAttribute(element, MARKER_ATTRIBUTE);
		});
		if (dom.localName(element) === 'script') scripts.restoreText(element);
		handlers.adopt(element);
	}

	return {
		watch({ hasHandlers }) {
			const { document } = global;
			const restoreAll = (isLoading: boolean): void => {
				const elements = dom.findAll(document, `[${MARKER_ATTRIBUTE}]`);
				for (let i = 0; i < elements.length; i++) {
					if (!isLoading || isComplete(elements[i]!)) restore(elements[i]!);
				}
				if (hasHandlers) handlers.adoptAll(document);
			};
			if (readyStateOf(document) !== 'loading') return restoreAll(false);

			// The browser calls it before it runs the next script.
			const observer = new MutationObserver(() => restoreAll(true));
			observe(observer, document, { childList: true, subtree: true });
			// Now the document is complete, but modules and deferred scripts didn't run yet.
			const onReady = (): void => {
				disconnect(observer);
				restoreAll(false);
			};
			addListener(document, 'readystatechange', onReady, { once: true });
		},
		restoreCurrentScript() {
			const script: Element | null = currentScriptOf(global.document);
			if (!script) return;
			if (dom.getAttribute(script, MARKER_ATTRIBUTE) !== null) restore(script);
			else scripts.restoreText(script);
		},
	};
}
