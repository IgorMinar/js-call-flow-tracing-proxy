import { MARKER_ATTRIBUTE } from '../protocol.ts';
import type { Agent, Realm } from './agent.ts';
import type { Dom } from './dom.ts';
import type { HandlerAttributes } from './handler-attributes.ts';
import { getterOf } from './patching.ts';
import type { ScriptElements } from './script-elements.ts';
import { mapDelete, mapSet, methodOf } from './intrinsics.ts';

/** Changes the elements that the proxy changed back to what the application wrote. */
export interface OriginalMarkup {
	/** Called when the window starts to load a document. */
	watch(options: { hasHandlers: boolean }): void;
	/** Called when a classic script starts. */
	restoreCurrentScript(): void;
}

/** Restores the markup of a document that is still loading, whenever the parser added something. */
export interface LoadingDocument {
	/** Called when recorded code starts to run. Until the end of the task, only code can add something. */
	pause(): void;
	/** Called at the end of the task. */
	resume(): void;
}

/**
 * Applications read their own markup: frameworks compare it with what they would render, and scripts look for elements
 * with a certain attribute. The browser only needs the changes until it has read a script, or compiled a handler. The
 * proxy marks the elements that it changed.
 */
export function createOriginalMarkup(
	{ loadingDocuments }: Agent,
	{ global }: Realm,
	{ dom, scripts, handlers }: { dom: Dom; scripts: ScriptElements; handlers: HandlerAttributes },
): OriginalMarkup {
	const { MutationObserver, Document, EventTarget } = global;
	const currentScriptOf = getterOf(Document.prototype, 'currentScript')!;
	const readyStateOf = getterOf(Document.prototype, 'readyState')!;
	const nextSiblingOf = getterOf(global.Node.prototype, 'nextSibling')!;
	const parentOf = getterOf(global.Node.prototype, 'parentNode')!;
	const observe = methodOf(MutationObserver.prototype, 'observe');
	const takeRecords = methodOf(MutationObserver.prototype, 'takeRecords');
	const disconnect = methodOf(MutationObserver.prototype, 'disconnect');
	const addListener = methodOf(EventTarget.prototype, 'addEventListener');

	/** Whether the browser is done with what the proxy changed in an element. It only reads a script at its end tag. */
	function isComplete(element: Element): boolean {
		if (dom.localName(element) !== 'script') return true;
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

	/** Restores the elements in templates and shadow roots. */
	function restoreInnerRoots(root: unknown): void {
		const elements = dom.findAll(root, '*');
		for (let i = 0; i < elements.length; i++) {
			const inner = dom.innerRootOf(elements[i]);
			if (!inner) continue;
			const changed = dom.findAll(inner, `[${MARKER_ATTRIBUTE}]`);
			for (let j = 0; j < changed.length; j++) restore(changed[j]!);
			restoreInnerRoots(inner);
		}
	}

	return {
		watch({ hasHandlers }) {
			const { document } = global;
			const restoreAll = (isLoading: boolean): void => {
				const elements = dom.findAll(document, `[${MARKER_ATTRIBUTE}]`);
				for (let i = 0; i < elements.length; i++) {
					if (!isLoading || isComplete(elements[i]!)) restore(elements[i]!);
				}
			};
			const finish = (): void => {
				restoreAll(false);
				// Nothing says when one of these is new, and looking at all elements again and again takes too long.
				restoreInnerRoots(document);
				if (hasHandlers) handlers.adoptAll(document);
			};
			if (readyStateOf(document) !== 'loading') return finish();

			// The browser calls it before it runs the next script, also one that isn't recorded. Recorded code must not trigger
			// it: the first change that any observer notices decides when the browser calls the application's observers, too.
			const update = (): void => {
				restoreAll(true);
				if (hasHandlers) handlers.adoptAll(document);
			};
			const observer = new MutationObserver(update);
			const resume = (): void => {
				if (dom.windowOf(document)) observe(observer, document, { childList: true, subtree: true });
				else mapDelete(loadingDocuments, document);
			};
			const pause = (): void => {
				const isChanged = takeRecords(observer).length > 0;
				disconnect(observer);
				if (isChanged) update();
			};
			mapSet(loadingDocuments, document, { pause, resume });
			resume();
			// Now the document is complete, but modules and deferred scripts didn't run yet.
			const onReady = (): void => {
				disconnect(observer);
				mapDelete(loadingDocuments, document);
				finish();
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
