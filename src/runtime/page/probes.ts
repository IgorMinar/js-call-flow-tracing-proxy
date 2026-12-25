import type { Agent, Realm, RealmGlobal } from './agent.ts';
import {
	asFunction,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	includes,
	isArray,
	mapGet,
	mapSet,
	slice,
	toJson,
	toText,
	type Callable,
} from './intrinsics.ts';
import { getterOf } from './patching.ts';

/** An expression with more different values is a counter or something similar. */
const MAX_VALUES = 20;
const MAX_LENGTH = 80;

const ELEMENT = 1;
const TEXT = 3;
const DOCUMENT = 9;
const FRAGMENT = 11;

/** Creates the hook that tells the recorder which values an expression has. It reports each one only once. */
export function createProbe(agent: Agent, realm: Realm): Callable {
	const { log, connection, lastCallback } = agent;
	const describe = createDescription(agent, realm.global);
	const seen = new Map<number, Map<string, true>>();
	let callbackCount = 0;
	return (probe: number, value: unknown) => {
		try {
			// The browser counts the callbacks of the framework around the application, too.
			const isCallbackId = lastCallback.count !== callbackCount && value === lastCallback.id;
			callbackCount = lastCallback.count;
			const text = isCallbackId ? 'number of a callback' : log.quietly(() => describe(value));
			let values = mapGet(seen, probe);
			if (!values) mapSet(seen, probe, (values = new Map()));
			if (values.size < MAX_VALUES && !mapGet(values, text)) {
				mapSet(values, text, true);
				connection.sendMessage({ type: 'seen', probe, value: text });
			}
		} catch {
			// The stack can be full.
		}
		return value;
	};
}

/**
 * Returns a function that describes a value for people: `"text"`, `#document`, `<button#save>` or `click event`. It only
 * uses getters of the browser, so it doesn't call code of the application, unless the value is a proxy.
 */
function createDescription({ dom }: Agent, global: RealmGlobal): (value: unknown) => string {
	const typeOf = getterOf(global.Event?.prototype, 'type');
	const dataOf = getterOf(global.CharacterData?.prototype, 'data');
	const hostOf = getterOf(global.ShadowRoot?.prototype, 'host');
	const functionPrototype = global.Function.prototype as { toString: (this: object) => string };
	const textOf: (fn: object) => string = asFunction(functionPrototype.toString);
	const lengths = [global.NodeList, global.HTMLCollection].map((list) => getterOf(list?.prototype, 'length'));

	/** Calls a function that throws for objects of another type. */
	function attempt<T>(read: (() => T) | undefined): T | undefined {
		try {
			return read?.();
		} catch {
			return undefined;
		}
	}

	/** Every frame has its own `TypeError`, for example. */
	function frameOf(fn: object): string {
		const prototype = getPrototypeOf(fn);
		if (!prototype || prototype === functionPrototype) return '';
		const root = getOwnPropertyDescriptor(prototype, 'constructor')?.value;
		if (typeof root === 'function' && nameOf(root) === 'Function') return ' of another frame';
		return typeof prototype === 'function' ? frameOf(prototype) : '';
	}

	/** `{}` marks objects of the application, whose properties only have the values that some code gave them. */
	function describeClass(object: object): string {
		for (let owner = getPrototypeOf(object); owner; owner = getPrototypeOf(owner)) {
			const constructor: unknown = getOwnPropertyDescriptor(owner, 'constructor')?.value;
			if (typeof constructor !== 'function') continue;
			const name = nameOf(constructor);
			if (name === 'Object') break;
			if (!includes(textOf(constructor), '[native code]')) return `${name} {}`;
			// Then `instanceof` is false, although the name is the right one.
			return includes(name, 'Error') || name === 'DOMException' ? name + frameOf(constructor) : name;
		}
		return '{}';
	}

	function describeNode(node: object, type: number): string | undefined {
		switch (type) {
			case ELEMENT: {
				const id = dom!.getAttribute(node, 'id');
				return `<${dom!.localName(node)}${id ? `#${cut(id)}` : ''}>`;
			}
			case TEXT:
				return `#text ${quote(dataOf!(node))}`;
			case DOCUMENT: {
				// The code can run in an iframe. What matters is whether it gets the document that it belongs to.
				if (node === global.document) return '#document';
				return dom!.windowOf(node) ? '#document of another frame' : '#document without a window';
			}
			case FRAGMENT: {
				const host = attempt(hostOf && (() => hostOf(node)));
				return host ? `#shadow-root of ${describeNode(host, ELEMENT)}` : '#document-fragment';
			}
		}
		return undefined;
	}

	function describeObject(object: object): string {
		if (object === global) return dom ? 'window' : 'self';
		if (isArray(object)) return `Array(${toText(getOwnPropertyDescriptor(object, 'length')?.value)})`;
		const nodeType = dom && attempt(() => dom.nodeType(object));
		const node = nodeType && describeNode(object, nodeType);
		if (node) return node;
		const eventType: string | undefined = attempt(typeOf && (() => typeOf(object)));
		if (eventType !== undefined) return `${cut(eventType)} event`;
		const name = describeClass(object);
		if (name === 'Window') return 'window of another frame';
		for (let i = 0; i < lengths.length; i++) {
			const length = attempt(lengths[i] && (() => lengths[i]!(object)));
			if (length !== undefined) return `${name}(${length})`;
		}
		return name;
	}

	return (value) => {
		switch (typeof value) {
			case 'string':
				return quote(value);
			case 'bigint':
				return `${value}n`;
			case 'function': {
				const name = nameOf(value);
				return (name ? `function ${name}` : 'function') + frameOf(value);
			}
			case 'object':
				return value === null ? 'null' : describeObject(value);
			default:
				return cut(toText(value));
		}
	};
}

/** The name as a value, because a class can have a static getter for it. */
function nameOf(fn: object): string {
	const name: unknown = getOwnPropertyDescriptor(fn, 'name')?.value;
	return typeof name === 'string' ? cut(name) : '';
}

function cut(text: string): string {
	return text.length > MAX_LENGTH ? `${slice(text, 0, MAX_LENGTH)}…` : text;
}

/** The length tells apart long texts that start in the same way. */
function quote(text: string): string {
	if (text.length <= MAX_LENGTH) return toJson(text);
	return `${toJson(slice(text, 0, MAX_LENGTH))}… (${text.length} characters)`;
}
