import type { Agent, Realm } from './agent.ts';
import type { Dom } from './dom.ts';
import type { HandlerAccessors } from './event-registry.ts';
import { apply, getPrototypeOf, isCallable, startsWith, weakMapGet, weakMapSet } from './intrinsics.ts';
import { strip } from '../../instrument/strip.ts';

const BLOCKED_HANDLER =
	"An event handler attribute isn't recorded, because a content security policy only allows its hash.";

/** Instruments the code in attributes such as `onclick`. */
export interface HandlerAttributes {
	/** Instruments an attribute that was just set. Its name has to be in lower case. */
	adoptAttribute(element: Element, name: string): void;
	/** Instruments the attributes of an element that have changed, if it has any. */
	adopt(element: Element): void;
	/** The same for all elements in an element, a document or a fragment. */
	adoptAll(root: unknown): void;
	/** Whether the application uses such attributes, so that it's worth to look for them in new elements. */
	areUsed(): boolean;
}

/**
 * Keeps the attributes as the application wrote them. The browser compiles the code when something reads the property
 * with the same name. So this changes the attribute for a moment, takes the function that the browser creates from it,
 * and sets it as the property. A function that is created in any other way would have another scope.
 */
export function createHandlerAttributes(agent: Agent, { trust }: Realm, dom: Dom): HandlerAttributes {
	const { dynamicCode, log, eventRegistry, connection } = agent;
	/** The code of each attribute that has been taken care of, by element. */
	const adopted = new WeakMap<object, Record<string, string>>();
	let areUsed = false;

	function adoptAttribute(element: Element, name: string): void {
		const value = dom.getAttribute(element, name);
		const accessors = nativeAccessors(element, name);
		if (!value || !accessors) return;
		areUsed = true;
		const original = log.quietly(() => strip(value));
		// The proxy instruments the attributes in the HTML.
		const isInstrumented = original !== value;
		if (!dom.windowOf(dom.ownerDocument(element))) {
			// It only gets its handlers when it moves to another document.
			if (isInstrumented) {
				dom.ownChanges.hideAttributes(element, () => dom.setAttribute(element, name, trust.script(original)));
			}
			return;
		}
		const code = isInstrumented ? value : dynamicCode.instrument(value, 'handler');
		remember(element, name, original);
		if (code === original) return;

		const { get, set } = accessors;
		// Without a function, a policy forbids the code, or the element is in a document without a window.
		let handler: unknown = apply(get, element, []);
		const isFromAttribute = isCallable(handler) && !weakMapGet(eventRegistry.handlers, handler);
		if (!isFromAttribute && !isInstrumented) return;
		dom.ownChanges.hideAttributes(element, () => {
			if (!isInstrumented) {
				dom.setAttribute(element, name, trust.script(code));
				handler = apply(get, element, []);
				if (!handler) connection.sendMessage({ type: 'warning', message: BLOCKED_HANDLER });
			}
			dom.setAttribute(element, name, trust.script(original));
		});
		if (isFromAttribute && handler) apply(set, element, [handler]);
	}

	function remember(element: Element, name: string, code: string): void {
		const known = weakMapGet(adopted, element);
		if (known) known[name] = code;
		else weakMapSet(adopted, element, { __proto__: null, [name]: code } as never);
	}

	/** The application can define such a property itself. That doesn't change what the browser does with the attribute. */
	function nativeAccessors(element: Element, name: string): HandlerAccessors | undefined {
		for (let owner: object | null = element; owner; owner = getPrototypeOf(owner)) {
			const accessors = weakMapGet(eventRegistry.handlerAccessors, owner)?.[name];
			if (accessors) return accessors;
		}
		return undefined;
	}

	function adopt(element: Element): void {
		const names = dom.getAttributeNames(element);
		for (let i = 0; i < names.length; i++) {
			const name = names[i]!;
			if (!startsWith(name, 'on')) continue;
			// The application can have replaced or removed the handler since then.
			if (weakMapGet(adopted, element)?.[name] !== dom.getAttribute(element, name)) adoptAttribute(element, name);
		}
	}

	return {
		adoptAttribute,
		adopt,
		adoptAll(root) {
			areUsed = true;
			const elements = dom.findAll(root, '*');
			for (let i = 0; i < elements.length; i++) adopt(elements[i]!);
		},
		areUsed: () => areUsed,
	};
}
