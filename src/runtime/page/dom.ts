import type { RealmGlobal } from './agent.ts';
import { createOwnChanges, type OwnChanges } from './own-changes.ts';
import { getterOf, setterOf } from './patching.ts';
import { append, apply, asFunction, weakMapGet, weakMapSet, type Callable } from './intrinsics.ts';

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
	/** What `findAll()` doesn't look into: the shadow root of an element, or the contents of a `<template>`. */
	innerRootOf(element: unknown): DocumentFragment | null;
	/** Makes a closed shadow root known, which the browser doesn't tell. */
	addShadowRoot(host: Element, root: DocumentFragment): void;
	/** Calls a function with a node if it's an element, and with all elements in it, also in shadow roots. */
	visit(node: unknown, visitor: (element: Element) => void): void;
	/** The form that a control belongs to, or null. Undefined for elements that never have one. */
	formOf(element: unknown): object | null | undefined;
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
	const hasChildNodes = method(Node.prototype, 'hasChildNodes');
	const localName = getterOf(Element.prototype, 'localName')!;
	const sourceOf = getterOf(global.HTMLScriptElement.prototype, 'src')!;
	const linkOf = getterOf(global.HTMLLinkElement.prototype, 'href')!;
	const openRootOf = getterOf(Element.prototype, 'shadowRoot')!;
	const closedRoots = new WeakMap<object, DocumentFragment>();
	const contentOf = getterOf(global.HTMLTemplateElement.prototype, 'content')!;
	const setTextContent = setterOf(Node.prototype, 'textContent')!;
	const textContentOf = getterOf(Node.prototype, 'textContent')!;
	const textOf = getterOf(global.HTMLScriptElement.prototype, 'text')!;
	const setText = setterOf(global.HTMLScriptElement.prototype, 'text')!;
	const formGetters: Record<string, (element: unknown) => object | null> = { __proto__: null as never };
	const { HTMLButtonElement, HTMLFieldSetElement, HTMLInputElement, HTMLObjectElement } = global;
	const { HTMLOutputElement, HTMLSelectElement, HTMLTextAreaElement } = global;
	for (const [name, { prototype }] of Object.entries({
		button: HTMLButtonElement,
		fieldset: HTMLFieldSetElement,
		input: HTMLInputElement,
		object: HTMLObjectElement,
		output: HTMLOutputElement,
		select: HTMLSelectElement,
		textarea: HTMLTextAreaElement,
	})) {
		formGetters[name] = getterOf(prototype, 'form')!;
	}
	const { replaceChildren } = Element.prototype as Record<string, any>;
	const ownChanges = createOwnChanges(global);
	const findIn: Record<number, (root: unknown, selector: string) => ArrayLike<Element>> = {
		[ELEMENT]: method(Element.prototype, 'querySelectorAll'),
		[DOCUMENT]: method(Document.prototype, 'querySelectorAll'),
		[FRAGMENT]: method(DocumentFragment.prototype, 'querySelectorAll'),
	};

	const shadowRootOf = (element: unknown): DocumentFragment | null =>
		openRootOf(element) ?? weakMapGet(closedRoots, element as object) ?? null;
	const findAll = (root: unknown, selector: string): ArrayLike<Element> =>
		findIn[nodeType(root)]?.(root, selector) ?? [];

	function visit(node: unknown, visitor: (element: Element) => void): void {
		if (nodeType(node) === ELEMENT) visitElement(node as Element, visitor);
		if (!hasChildNodes(node)) return;
		const elements = findAll(node, '*');
		for (let i = 0; i < elements.length; i++) visitElement(elements[i]!, visitor);
	}
	function visitElement(element: Element, visitor: (element: Element) => void): void {
		visitor(element);
		const root = shadowRootOf(element);
		if (root) visit(root, visitor);
	}

	return {
		nodeType,
		isConnected: getterOf(Node.prototype, 'isConnected')!,
		ownerDocument: getterOf(Node.prototype, 'ownerDocument')!,
		hasChildNodes,
		windowOf: getterOf(Document.prototype, 'defaultView')!,
		contentWindowOf: getterOf(global.HTMLIFrameElement.prototype, 'contentWindow')!,
		localName,
		getAttribute: method(Element.prototype, 'getAttribute'),
		getAttributeNames: method(Element.prototype, 'getAttributeNames'),
		setAttribute: method(Element.prototype, 'setAttribute'),
		removeAttribute: method(Element.prototype, 'removeAttribute'),
		findAll,
		innerRootOf(element) {
			if (localName(element) !== 'template') return shadowRootOf(element);
			try {
				return contentOf(element);
			} catch {
				return null; // It's in SVG, where the name means nothing.
			}
		},
		addShadowRoot: (host, root) => weakMapSet(closedRoots, host, root),
		visit,
		formOf(element) {
			try {
				return formGetters[localName(element)]?.(element);
			} catch {
				return undefined; // It's in SVG or MathML, where the name means nothing.
			}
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
