import type { RealmGlobal } from './agent.ts';
import { createOwnChanges, type OwnChanges } from './own-changes.ts';
import { getterOf, setterOf } from './patching.ts';
import { append, apply, asFunction, type Callable } from './intrinsics.ts';

/**
 * The browser's own functions for reading and changing a document. They work with the nodes of all realms, and nothing
 * that the application replaces has an effect on them. The ones that take a node throw for anything else.
 */
export interface Dom {
	isConnected(node: unknown): boolean;
	nodeType(node: unknown): number;
	ownerDocument(node: unknown): Document | null;
	hasChildNodes(node: unknown): boolean;
	/** The window that shows a document. Scripts don't run in other documents. */
	windowOf(document: unknown): RealmGlobal | null;
	contentWindowOf(iframe: unknown): RealmGlobal | null;
	localName(element: unknown): string;
	getAttribute(element: unknown, name: string): string | null;
	getAttributeNames(element: unknown): string[];
	setAttribute(element: unknown, name: string, value: string): void;
	removeAttribute(element: unknown, name: string): void;
	/** Finds elements in an element, a document or a fragment. */
	findAll(root: unknown, selector: string): ArrayLike<Element>;
	/** What `findAll()` doesn't look into: the open shadow root of an element, or the contents of a `<template>`. */
	innerRootOf(element: unknown): DocumentFragment | null;
	/** Whether a node is in a shadow root, or is one. */
	isInShadowRoot(node: unknown): boolean;
	/** The absolute URL of an HTML script or a link. */
	urlOf(element: unknown): string;
	/** The code of a script. An element in the script isn't part of it. */
	textOf(script: unknown): string;
	/** Replaces the text of a script. Returns a function that brings back the nodes that it had before. */
	replaceText(script: Element, text: string): () => void;
	readonly ownChanges: OwnChanges;
}

const ELEMENT = 1;
const DOCUMENT = 9;
const FRAGMENT = 11;

/** Returns undefined in a worker, which has no document. */
export function captureDom(global: RealmGlobal): Dom | undefined {
	if (!global.document) return undefined;
	const { Node, Element, Document, DocumentFragment } = global;
	const method = (owner: object, name: string): any => asFunction((owner as Record<string, Callable>)[name]!);

	const nodeType = getterOf(Node.prototype, 'nodeType')!;
	const childNodes = getterOf(Node.prototype, 'childNodes')!;
	const rootOf = method(Node.prototype, 'getRootNode');
	const localName = getterOf(Element.prototype, 'localName')!;
	const sourceOf = getterOf(global.HTMLScriptElement.prototype, 'src')!;
	const linkOf = getterOf(global.HTMLLinkElement.prototype, 'href')!;
	const shadowRootOf = getterOf(Element.prototype, 'shadowRoot')!;
	const contentOf = getterOf(global.HTMLTemplateElement.prototype, 'content')!;
	const setTextContent = setterOf(Node.prototype, 'textContent')!;
	const textContentOf = getterOf(Node.prototype, 'textContent')!;
	const textOf = getterOf(global.HTMLScriptElement.prototype, 'text')!;
	const setText = setterOf(global.HTMLScriptElement.prototype, 'text')!;
	const { replaceChildren } = Element.prototype as Record<string, any>;
	const ownChanges = createOwnChanges(global);
	const findIn: Record<number, (root: unknown, selector: string) => ArrayLike<Element>> = {
		[ELEMENT]: method(Element.prototype, 'querySelectorAll'),
		[DOCUMENT]: method(Document.prototype, 'querySelectorAll'),
		[FRAGMENT]: method(DocumentFragment.prototype, 'querySelectorAll'),
	};

	return {
		nodeType,
		isConnected: getterOf(Node.prototype, 'isConnected')!,
		ownerDocument: getterOf(Node.prototype, 'ownerDocument')!,
		hasChildNodes: method(Node.prototype, 'hasChildNodes'),
		windowOf: getterOf(Document.prototype, 'defaultView')!,
		contentWindowOf: getterOf(global.HTMLIFrameElement.prototype, 'contentWindow')!,
		localName,
		getAttribute: method(Element.prototype, 'getAttribute'),
		getAttributeNames: method(Element.prototype, 'getAttributeNames'),
		setAttribute: method(Element.prototype, 'setAttribute'),
		removeAttribute: method(Element.prototype, 'removeAttribute'),
		findAll: (root, selector) => findIn[nodeType(root)]?.(root, selector) ?? [],
		innerRootOf(element) {
			if (localName(element) !== 'template') return shadowRootOf(element);
			try {
				return contentOf(element);
			} catch {
				return null; // It's in SVG, where the name means nothing.
			}
		},
		isInShadowRoot(node) {
			const root = rootOf(node);
			return nodeType(root) === 11 && 'host' in root;
		},
		urlOf: (element) => (localName(element) === 'script' ? sourceOf(element) : linkOf(element)),
		textOf(script) {
			try {
				return textOf(script);
			} catch {
				return textContentOf(script); // SVG has script elements of its own.
			}
		},
		replaceText(script, text) {
			// A copy, because the list changes with the element.
			const nodes: Node[] = [];
			const list: NodeList = childNodes(script);
			for (let i = 0; i < list.length; i++) append(nodes, list[i]!);
			ownChanges.hideChildren(script, () => {
				// Otherwise, Firefox would change a text node that the application created.
				apply(replaceChildren, script, []);
				try {
					// This property also takes trusted text.
					setText(script, text);
				} catch {
					setTextContent(script, text);
				}
			});
			return () => ownChanges.hideChildren(script, () => apply(replaceChildren, script, nodes));
		},
		ownChanges,
	};
}
