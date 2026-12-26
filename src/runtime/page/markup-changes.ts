import type { Agent, Realm } from './agent.ts';
import type { Dom } from './dom.ts';
import { warnAboutJavaScriptUrl, type FrameElements } from './frame-elements.ts';
import type { HandlerAttributes } from './handler-attributes.ts';
import { mayHaveHandlers } from './markup.ts';
import { findOwner, getterOf, replaceMethod, replaceSetter } from './patching.ts';
import type { ScriptElements } from './script-elements.ts';
import { prepareDocument, prepareEmptyFrames } from './windows.ts';
import {
	append,
	apply,
	includes,
	isObject,
	methodOf,
	startsWith,
	toDomString,
	toLowerCase,
	type Callable,
} from './intrinsics.ts';

const CLOSED_ROOT = /<template\b[^>]*\sshadowrootmode\s*=\s*["']?closed/i;

/** Where the methods that also accept shadow roots in HTML put it. One of them replaces the contents of the element. */
const UNSAFE_METHODS = {
	setHTMLUnsafe: undefined,
	beforeHTMLUnsafe: 'beforebegin',
	prependHTMLUnsafe: 'afterbegin',
	appendHTMLUnsafe: 'beforeend',
	afterHTMLUnsafe: 'afterend',
	replaceWithHTMLUnsafe: 'itself',
};

const ATTRIBUTE_NODE = 2;

/** Wraps everything that puts elements into a document, or that turns text into elements. */
export function installMarkupChanges(
	agent: Agent,
	realm: Realm,
	parts: { dom: Dom; scripts: ScriptElements; handlers: HandlerAttributes; frames: FrameElements },
): void {
	const { originals, log, eventRegistry } = agent;
	const { global, trust } = realm;
	const { dom, handlers } = parts;
	const { Node, Element, Attr, NamedNodeMap, Document, DocumentFragment, ShadowRoot, CharacterData, Range } = global;
	const { HTMLIFrameElement, HTMLScriptElement } = global;
	const parentOf = getterOf(Node.prototype, 'parentNode')!;
	const readyStateOf = getterOf(Document.prototype, 'readyState')!;
	const firstOf = getterOf(Node.prototype, 'firstChild')!;
	const lastOf = getterOf(Node.prototype, 'lastChild')!;
	const previousOf = getterOf(Node.prototype, 'previousSibling')!;
	const nextOf = getterOf(Node.prototype, 'nextSibling')!;
	const ownerOf = getterOf(Attr.prototype, 'ownerElement')!;
	const nameOf = getterOf(Attr.prototype, 'localName')!;

	/** Where HTML can go, with the names of `insertAdjacentHTML()`. The neighbors can be null. */
	type Place = { parent: unknown; previous: unknown; next: unknown };
	const places: Record<string, ((element: unknown) => Place) | null> = {
		__proto__: null,
		beforebegin: (element) => ({ parent: parentOf(element), previous: previousOf(element), next: element }),
		afterbegin: (element) => ({ parent: element, previous: null, next: firstOf(element) }),
		beforeend: (element) => ({ parent: element, previous: lastOf(element), next: null }),
		afterend: (element) => ({ parent: parentOf(element), previous: element, next: nextOf(element) }),
		itself: (element) => ({ parent: parentOf(element), previous: previousOf(element), next: nextOf(element) }),
	};

	installInsertions();
	installCopies();
	installAttributes();
	installFrameAttributes();
	installScriptTexts();
	installHtml();
	installWrite();
	warnAboutLinks();

	function installInsertions(): void {
		const replaceInsertion = (owner: object, name: string, targetOf?: (self: unknown) => unknown): void => {
			// Their second argument is a child that the target already has.
			const insertsOne = name === 'insertBefore' || name === 'replaceChild' || name === 'moveBefore';
			replaceMethod(originals, owner, name, (native) => ({
				insert(this: unknown, ...args: unknown[]) {
					const nodes = keepNodes(insertsOne ? [args[0]] : args);
					return insert(() => apply(native, this, args), nodes, targetOf ? targetOf(this) : this);
				},
			}));
		};
		for (const name of ['appendChild', 'insertBefore', 'replaceChild']) replaceInsertion(Node.prototype, name);
		for (const { prototype } of [Element, Document, DocumentFragment]) {
			for (const name of ['append', 'prepend', 'replaceChildren']) replaceInsertion(prototype, name);
			// A script doesn't start when a text node only moves into it.
			replaceInsertion(prototype, 'moveBefore', (self) => (isScript(self) ? null : self));
		}
		for (const { prototype } of [Element, CharacterData]) {
			for (const name of ['before', 'after', 'replaceWith']) replaceInsertion(prototype, name, parentOf);
		}
		replaceInsertion(Element.prototype, 'insertAdjacentElement');
		const startContainerOf = getterOf(findOwner(Range.prototype, 'startContainer'), 'startContainer')!;
		for (const name of ['insertNode', 'surroundContents']) replaceInsertion(Range.prototype, name, startContainerOf);
	}

	/** @param target The node that gets the new children, or null. It can also be one of their neighbors. */
	function insert(insertThem: () => unknown, nodes: unknown[], target: unknown): unknown {
		const late = eventRegistry.hasHandlerAttributes ? adoptHandlers(nodes, target) : [];
		try {
			return insertScripts(insertThem, nodes, target);
		} finally {
			for (let i = 0; i < late.length; i++) handlers.adopt(late[i]!);
		}
	}

	/**
	 * Instruments the handlers in nodes, because they can run during the insertion. Returns the elements that only get
	 * handlers afterwards: those from another document, for example from a template, and controls that may get a form.
	 */
	function adoptHandlers(nodes: unknown[], target: unknown): Element[] {
		const late: Element[] = [];
		const document = target && (dom.ownerDocument(target) ?? target);
		for (let i = 0; i < nodes.length; i++) {
			if (dom.ownerDocument(nodes[i]) !== document) dom.visit(nodes[i], (element) => append(late, element));
			else if (dom.isConnected(target)) {
				dom.visit(nodes[i], (element) => {
					if (handlers.isWaiting(element)) append(late, element);
					else handlers.adopt(element);
				});
			}
		}
		return late;
	}

	/** Copies don't get the handlers of the originals, and nodes from a template don't have any yet. */
	function installCopies(): void {
		const methods: [object, string[]][] = [
			[Node.prototype, ['cloneNode']],
			[Document.prototype, ['importNode', 'adoptNode']],
			[Range.prototype, ['cloneContents', 'extractContents']],
		];
		for (const [owner, names] of methods) {
			for (const name of names) {
				replaceMethod(originals, owner, name, (native) => ({
					copy(this: unknown, ...args: unknown[]) {
						const node: unknown = apply(native, this, args);
						if (eventRegistry.hasHandlerAttributes) handlers.adoptAll(node);
						return node;
					},
				}));
			}
		}
		const dispatchers: [object, string][] = [
			[global.EventTarget.prototype, 'dispatchEvent'],
			[global.HTMLElement.prototype, 'click'],
		];
		for (const [owner, name] of dispatchers) {
			replaceMethod(originals, owner, name, (native) => ({
				dispatch(this: unknown, ...args: unknown[]) {
					if (eventRegistry.hasHandlerAttributes) handlers.adoptWaiting(this);
					if (name === 'dispatchEvent') agent.pastEvents.onDispatch(this, args[0]);
					return apply(native, this, args) as unknown;
				},
			}));
		}
		replaceMethod(originals, Element.prototype, 'attachShadow', (native) => ({
			attachShadow(this: Element, ...args: unknown[]) {
				const root = apply(native, this, args) as DocumentFragment;
				dom.addShadowRoot(this, root);
				return root;
			},
		}));
	}

	function insertScripts(insertThem: () => unknown, nodes: unknown[], target: unknown): unknown {
		if (!isInDocument(target)) return insertThem();
		if (isScript(target)) return changeContents(target, insertThem);
		const found = parts.scripts.find(nodes);
		const isEmpty = found.scripts.length === 0 && found.iframes.length === 0;
		if (isEmpty || !prepareDocument(agent, realm, target)) return insertThem();
		const undo = parts.scripts.prepare(found.scripts);
		let isRefused = true;
		try {
			const result = insertThem();
			isRefused = false;
			return result;
		} finally {
			undo(isRefused);
			prepareEmptyFrames(agent, realm, found.iframes);
		}
	}

	function isInDocument(node: unknown): boolean {
		try {
			return dom.isConnected(node);
		} catch {
			return false;
		}
	}

	const warn = (message: string): void => agent.connection.sendMessage({ type: 'warning', message });

	const isScript = (node: unknown): boolean => dom.nodeType(node) === 1 && dom.localName(node) === 'script';

	/** Runs a function that changes the contents of a node. If it's a script in a document, that can start the script. */
	function changeContents<T>(node: unknown, change: () => T): T {
		const canStart = isInDocument(node) && isScript(node) && prepareDocument(agent, realm, node);
		return canStart ? parts.scripts.changeChildren(node as Element, change) : change();
	}

	/** Runs a function that adds HTML, and returns the new nodes. */
	function addHtml(element: unknown, position: string, add: () => unknown): unknown[] {
		const place = places[position]?.(element);
		add();
		const nodes: unknown[] = [];
		if (!place?.parent) return nodes;
		let node = place.previous ? nextOf(place.previous) : firstOf(place.parent);
		for (; node && node !== place.next; node = nextOf(node)) append(nodes, node);
		return nodes;
	}

	function warnAboutClosedRoots(html: string): void {
		if (!log.quietly(() => CLOSED_ROOT.test(html))) return;
		warn("Event handlers in a closed shadow root aren't recorded, because it was part of other HTML.");
	}

	/** The arguments that are nodes. The others become text, or the browser refuses them. */
	function keepNodes(args: unknown[]): unknown[] {
		const nodes: unknown[] = [];
		for (let i = 0; i < args.length; i++) {
			// Most of the others are strings. An exception for each of them would take longer than the rest.
			if (!isObject(args[i])) continue;
			try {
				if (dom.nodeType(args[i]) > 0) append(nodes, args[i]);
			} catch {
				// It isn't a node.
			}
		}
		return nodes;
	}

	/** Runs a function that gives a script a URL. If it's in a document, that starts the script. */
	function setScriptUrl(script: Element, value: unknown, set: (url: unknown) => unknown): unknown {
		if (!isInDocument(script) || !prepareDocument(agent, realm, script)) return set(value);
		const original = toDomString(value);
		const { url, undo } = parts.scripts.prepareUrl(script, original);
		try {
			return set(url === original ? value : trust.scriptUrl(url));
		} finally {
			undo();
			if (url !== original) {
				dom.ownChanges.hideAttributes(script, () => dom.setAttribute(script, 'src', trust.scriptUrl(original)));
			}
		}
	}

	function installAttributes(): void {
		const setAttribute = (native: Callable, self: unknown, args: unknown[], nameIndex: number): unknown => {
			const set = (value: unknown): unknown => {
				args[nameIndex + 1] = value;
				return apply(native, self, args);
			};
			const value = args[nameIndex + 1];
			const name = typeof args[nameIndex] === 'string' ? toLowerCase(args[nameIndex]) : '';
			if (name === 'src' && self instanceof HTMLScriptElement) return setScriptUrl(self as Element, value, set);
			if ((name === 'src' || name === 'srcdoc') && self instanceof HTMLIFrameElement) {
				return setFrameContents(name, value, set);
			}
			const result: unknown = apply(native, self, args);
			if (startsWith(name, 'on')) handlers.adoptAttribute(self as Element, name);
			return result;
		};
		replaceMethod(originals, Element.prototype, 'setAttribute', (native) => ({
			setAttribute(this: unknown, ...args: unknown[]) {
				return setAttribute(native, this, args, 0);
			},
		}));
		replaceMethod(originals, Element.prototype, 'setAttributeNS', (native) => ({
			setAttributeNS(this: unknown, ...args: unknown[]) {
				return args[0] ? apply(native, this, args) : setAttribute(native, this, args, 1);
			},
		}));
		/** Takes care of an attribute that the browser has already read. An iframe then loads the changed document instead. */
		const adoptOwner = (attribute: unknown): void => {
			const element: Element | null = ownerOf(attribute);
			if (!element) return;
			handlers.adopt(element);
			const name = nameOf(attribute);
			if (dom.localName(element) !== 'iframe' || (name !== 'src' && name !== 'srcdoc')) return;
			const value = dom.getAttribute(element, name)!;
			const changed = parts.frames.instrument(name, value);
			if (changed === value) return;
			dom.ownChanges.hideAttributes(element, () => dom.setAttribute(element, name, trust.html(changed)));
		};
		const setters: [object, string[]][] = [
			[Element.prototype, ['setAttributeNode', 'setAttributeNodeNS']],
			[NamedNodeMap.prototype, ['setNamedItem', 'setNamedItemNS']],
		];
		for (const [owner, names] of setters) {
			for (const name of names) {
				replaceMethod(originals, owner, name, (native) => ({
					setAttributeNode(this: unknown, ...args: unknown[]) {
						const result: unknown = apply(native, this, args);
						adoptOwner(args[0]);
						return result;
					},
				}));
			}
		}
		const valueSetters: [object, string][] = [
			[Attr.prototype, 'value'],
			[Node.prototype, 'nodeValue'],
			[Node.prototype, 'textContent'],
		];
		for (const [owner, name] of valueSetters) {
			replaceSetter(originals, owner, name, (native) => ({
				set(this: unknown, value: unknown) {
					apply(native, this, [value]);
					if (dom.nodeType(this) === ATTRIBUTE_NODE) adoptOwner(this);
				},
			}));
		}
		replaceSetter(originals, HTMLScriptElement.prototype, 'src', (native) => ({
			src(this: Element, value: unknown) {
				setScriptUrl(this, value, (url) => apply(native, this, [url]));
			},
		}));
	}

	function setFrameContents(name: string, value: unknown, set: (value: unknown) => unknown): unknown {
		if (typeof value !== 'string' && !trust.isHtml(value)) return set(value);
		const original = toDomString(value);
		const changed = parts.frames.instrument(name, original);
		return set(changed === original ? value : trust.htmlLike(value, changed));
	}

	function installFrameAttributes(): void {
		for (const name of ['src', 'srcdoc']) {
			replaceSetter(originals, HTMLIFrameElement.prototype, name, (native) => ({
				set(this: Element, value: unknown) {
					setFrameContents(name, value, (contents) => apply(native, this, [contents]));
				},
			}));
		}
	}

	/** Scripts have properties of their own for their text. */
	function installScriptTexts(): void {
		for (const name of ['text', 'textContent', 'innerText']) {
			replaceSetter(originals, HTMLScriptElement.prototype, name, (native) => ({
				set(this: unknown, value: unknown) {
					changeContents(this, () => apply(native, this, [value]));
				},
			}));
		}
		replaceMethod(originals, Element.prototype, 'insertAdjacentText', (native) => ({
			insertAdjacentText(this: unknown, ...args: unknown[]) {
				changeContents(this, () => apply(native, this, args));
			},
		}));
	}

	function installHtml(): void {
		/** Scripts in this HTML don't run, but handlers do. */
		const afterParsing = (value: unknown, nodes: unknown[]): void => {
			if (typeof value !== 'string' && !trust.isHtml(value)) return;
			const html = toDomString(value);
			if (log.quietly(() => mayHaveHandlers(html))) {
				for (let i = 0; i < nodes.length; i++) handlers.adoptAll(nodes[i]);
				warnAboutClosedRoots(html);
			}
			if (!includes(toLowerCase(html), '<iframe')) return;
			prepareEmptyFrames(agent, realm, parts.scripts.find(nodes).iframes);
		};
		/** Instruments the documents of iframes in HTML before the browser loads them. Returns the original argument. */
		const changeFrames = (args: unknown[], index = 0): unknown => {
			const value = args[index];
			if (typeof value !== 'string' && !trust.isHtml(value)) return value;
			const html = toDomString(value);
			if (!includes(toLowerCase(html), '<iframe')) return value;
			const { html: changed } = log.quietly(() => parts.frames.instrumentIn(html));
			if (changed !== html) args[index] = trust.htmlLike(value, changed);
			return value;
		};
		for (const { prototype } of [Element, ShadowRoot]) {
			replaceSetter(originals, prototype, 'innerHTML', (native) => ({
				innerHTML(this: unknown, ...args: unknown[]) {
					const html = changeFrames(args);
					changeContents(this, () => apply(native, this, args));
					afterParsing(html, [this]);
				},
			}));
			for (const [name, position] of Object.entries(UNSAFE_METHODS)) {
				replaceMethod(originals, prototype, name, (native) => ({
					setHTMLUnsafe(this: unknown, ...args: unknown[]) {
						const html = changeFrames(args);
						const set = (): unknown => apply(native, this, args);
						const nodes = position ? addHtml(this, position, set) : [this];
						if (!position) changeContents(this, set);
						afterParsing(html, nodes);
						if (isObject(args[1]) && (args[1] as { runScripts?: unknown }).runScripts && isInDocument(this)) {
							warn(`Scripts in HTML aren't recorded with ${name}() and its option runScripts.`);
						}
					},
				}));
			}
			for (const name of Object.getOwnPropertyNames(prototype)) {
				if (!/^stream.*HTMLUnsafe$/.test(name)) continue;
				replaceMethod(originals, prototype, name, (native) => ({
					stream(this: unknown, ...args: unknown[]) {
						const stream: unknown = apply(native, this, args);
						warn(`Scripts and event handlers in HTML aren't recorded with ${name}().`);
						return stream;
					},
				}));
			}
		}
		replaceSetter(originals, Element.prototype, 'outerHTML', (native) => ({
			outerHTML(this: unknown, ...args: unknown[]) {
				const html = changeFrames(args);
				const nodes = addHtml(this, 'itself', () => apply(native, this, args));
				afterParsing(html, nodes);
			},
		}));
		replaceMethod(originals, Element.prototype, 'insertAdjacentHTML', (native) => ({
			insertAdjacentHTML(this: unknown, ...args: unknown[]) {
				const html = changeFrames(args, 1);
				args[0] = toDomString(args[0]);
				const nodes = addHtml(this, toLowerCase(args[0] as string), () => apply(native, this, args));
				afterParsing(html, nodes);
			},
		}));
		replaceMethod(originals, Range.prototype, 'createContextualFragment', (native) => ({
			createContextualFragment(this: unknown, ...args: unknown[]) {
				const html = changeFrames(args);
				const fragment: unknown = apply(native, this, args);
				afterParsing(html, [fragment]);
				return fragment;
			},
		}));
		// The browser calls the handlers of these documents once the application moves the elements to its own.
		const parsers: [object, string][] = [
			[global.DOMParser.prototype, 'parseFromString'],
			[Document, 'parseHTMLUnsafe'],
		];
		for (const [owner, name] of parsers) {
			replaceMethod(originals, owner, name, (native) => ({
				parse(this: unknown, ...args: unknown[]) {
					// `parseFromString()` also reads XML, where the syntax is different.
					const html = typeof args[1] !== 'string' || args[1] === 'text/html' ? changeFrames(args) : args[0];
					const parsed: unknown = apply(native, this, args);
					afterParsing(html, [parsed]);
					return parsed;
				},
			}));
		}
	}

	function restoreListeners(document: Document): void {
		const window = dom.windowOf(document);
		if (window) agent.ownListeners.restore(window);
	}

	function installWrite(): void {
		replaceMethod(originals, Document.prototype, 'open', (native) => ({
			open(this: Document, ...args: unknown[]) {
				const result: unknown = apply(native, this, args);
				restoreListeners(this);
				return result;
			},
		}));
		for (const name of ['write', 'writeln']) {
			replaceMethod(originals, Document.prototype, name, (native) => ({
				write(this: Document, ...args: unknown[]) {
					// Scripts and handlers don't run in other documents. They're instrumented once they move to one where they do.
					if (!prepareDocument(agent, realm, this)) {
						// The HTML can come in parts, so a part doesn't show whether there are any handlers.
						eventRegistry.hasHandlerAttributes = true;
						return apply(native, this, args);
					}
					let html = '';
					for (let i = 0; i < args.length; i++) html += toDomString(args[i]);
					const { html: instrumented, isCut } = log.quietly(() =>
						parts.frames.instrumentIn(html, agent.dynamicCode.instrumentInline),
					);
					if (isCut) {
						warn(`A script isn't recorded, because the application wrote it in parts with document.${name}().`);
					}
					// This opens a complete document again, like `document.open()`. So do that first, by writing nothing. Then
					// the runtime also learns about errors in the scripts that follow.
					if (readyStateOf(this) !== 'loading') {
						apply(native, this, [trust.htmlLike(args[0], '')]);
						restoreListeners(this);
					}
					// Otherwise, the browser gets exactly what the application passed.
					apply(native, this, instrumented === html ? args : [trust.htmlLike(args[0], instrumented)]);
					if (!log.quietly(() => mayHaveHandlers(html))) return;
					handlers.adoptAll(this);
					warnAboutClosedRoots(html);
				},
			}));
		}
	}

	/** Browsers run the code in such a link after the last listener. */
	function warnAboutLinks(): void {
		const pathOf = methodOf(global.Event.prototype, 'composedPath');
		agent.ownListeners.add(global, 'click', (event) => {
			const path = pathOf(event) as unknown[];
			for (let i = 0; i < path.length; i++) {
				const node = path[i];
				if (!(node instanceof Element) || !dom.getAttribute(node, 'href')) continue;
				return warnAboutJavaScriptUrl(agent, dom.getAttribute(node, 'href')!);
			}
		});
	}
}
