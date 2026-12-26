import { HOOK_PREFIX, Op } from '../protocol.ts';
import type { Agent, Realm, RealmGlobal } from './agent.ts';
import {
	apply,
	asFunction,
	charCodeAt,
	getOwnPropertyDescriptor,
	getProperty,
	getPrototypeOf,
	hasOwn,
	includes,
	indexOf,
	isCallable,
	isArray,
	mapGet,
	mapSet,
	slice,
	startsWith,
	toJson,
	toObject,
	toText,
	weakMapGet,
	weakMapSet,
	type Callable,
} from './intrinsics.ts';
import { DEPTH, LENGTH } from './event-log.ts';
import { getterOf, originalOf } from './patching.ts';

/** An expression with more different values is a counter or something similar. */
const MAX_VALUES = 20;
/** How many steps of loops to report for an expression, in all of its calls together. */
const MAX_STEPS = 100;
const MAX_LENGTH = 80;
/** How many values of an expression get into the event log. React has functions that run a million times. */
const MAX_EVENTS = 5000;

const ELEMENT = 1;
const TEXT = 3;
const DOCUMENT = 9;
const FRAGMENT = 11;

interface ObjectClass {
	/** With `{}` for objects of the application, whose properties only have the values that some code gave them. */
	name: string;
	/** Whether the browser defines the class, or one that it extends. */
	isBuiltIn: boolean;
}

/** The application can replace the global one. */
const NativeProxy = Proxy;

const PLAIN: ObjectClass = { name: '{}', isBuiltIn: false };

/** A value of an expression, after certain other values in the same call. */
interface Step {
	id: number;
	/** What came after it, by the value. */
	next: Map<string, Step>;
}

/** What is known about an expression. */
interface Expression {
	values: Map<string, true>;
	/** Before the first value in a call. */
	start: Step;
	stepCount: number;
	/** Whether the recorder knows that some steps are missing. */
	isCut: boolean;
	/** Number of its values in the event log. */
	eventCount: number;
}

/** The hooks in the functions whose values are recorded. */
export interface Probes {
	/** Around an expression. Returns its value. */
	see: Callable;
	/** At the start of each call. */
	startCall: Callable;
	/** Around an expression that decides about a call. Returns its value. It only gets into the event log. */
	look: Callable;
	/** Around the object in `a.b()`. Notes what `a.b` is. */
	lookAtMethod: Callable;
}

/**
 * Creates the hooks that tell the recorder which values an expression has. They report each value only once, and each
 * sequence of values in a call, because the values in a loop only mean something in their order.
 *
 * The first values also go into the event log, between the calls. So the recorder knows which way each call of a function
 * went, and which function an expression called.
 */
export function createProbes(agent: Agent, realm: Realm): Probes {
	const { log, connection, lastCallback } = agent;
	const { cells, events } = log;
	const describe = createDescription(agent, realm.global);
	const functionIdOf = createFunctionIds(realm.global);
	const describeUnrecorded = createUnrecordedDescription(agent, realm.global);
	const expressions = new Map<number, Expression>();
	/** For each depth of the stack, the last step of each expression in the call that runs there. */
	const calls: (Map<number, Step> | undefined)[] = [];
	const createStep = (id: number): Step => ({ id, next: new Map() });
	const unknownStep = createStep(0);
	let stepCount = 0;
	let callbackCount = 0;

	function expressionOf(probe: number): Expression {
		let expression = mapGet(expressions, probe);
		if (!expression) {
			expression = { values: new Map(), start: createStep(0), stepCount: 0, isCut: false, eventCount: 0 };
			mapSet(expressions, probe, expression);
		}
		return expression;
	}

	function report(expression: Expression, probe: number, value: string): void {
		const depth = cells[DEPTH]!;
		const call = (calls[depth] ??= new Map());
		const previous = mapGet(call, probe) ?? expression.start;
		let step: Step | undefined = mapGet(previous.next, value);
		const isNewValue = !mapGet(expression.values, value);
		if (isNewValue) mapSet(expression.values, value, true);
		if (step || previous === unknownStep) {
			if (isNewValue) connection.sendMessage({ type: 'seen', probe, value });
		} else if (expression.stepCount < MAX_STEPS) {
			step = createStep(++stepCount);
			expression.stepCount++;
			mapSet(previous.next, value, step);
			connection.sendMessage({ type: 'seen', probe, value, step: step.id, after: previous.id });
		} else if (isNewValue || !expression.isCut) {
			expression.isCut = true;
			connection.sendMessage({ type: 'seen', probe, value });
		}
		mapSet(call, probe, step ?? unknownStep);
		// Later values aren't looked at anymore.
		if (expression.values.size === MAX_VALUES && !expression.isCut) {
			expression.isCut = true;
			connection.sendMessage({ type: 'seen', probe, value });
		}
	}

	/** @param text The value in words. Undefined if there are too many different ones. */
	function writeEvent(expression: Expression, probe: number, value: unknown, text: string | undefined): void {
		if (expression.eventCount === MAX_EVENTS) return;
		if (++expression.eventCount === MAX_EVENTS) return connection.sendMessage({ type: 'cut', probe });
		const functionId = isCallable(value) ? functionIdOf(value) : 0;
		const words = (isCallable(value) && functionId === 0 && describeUnrecorded(value)) || text;
		const textId = words === undefined ? 0 : log.stringId(words);
		const position = log.reserve();
		events[position] = Op.Seen;
		events[position + 1] = probe;
		events[position + 2] = textId;
		events[position + 3] = functionId;
		cells[LENGTH] = position + 4;
	}

	function look(probe: number, value: unknown): unknown {
		try {
			const isObject = typeof value === 'object' && value !== null;
			// Unlike the words for a value in the report, this must not even get the prototype, which a proxy would notice.
			const text = isObject ? 'object' : isCallable(value) ? 'function' : describe(value);
			writeEvent(expressionOf(probe), probe, value, text);
		} catch {
			// The stack can be full.
		}
		return value;
	}

	return {
		see: (probe: number, value: unknown) => {
			try {
				// The browser counts the callbacks of the framework around the application, too.
				const isCallbackId = lastCallback.count !== callbackCount && value === lastCallback.id;
				callbackCount = lastCallback.count;
				const expression = expressionOf(probe);
				// Some expressions run a million times.
				if (expression.values.size === MAX_VALUES) {
					writeEvent(expression, probe, value, undefined);
					return value;
				}
				const text = isCallbackId ? 'number of a callback' : log.quietly(() => describe(value));
				report(expression, probe, text);
				writeEvent(expression, probe, value, text);
			} catch {
				// The stack can be full.
			}
			return value;
		},
		startCall: () => {
			calls[cells[DEPTH]!] = undefined;
		},
		look,
		lookAtMethod: (probe: number, owner: unknown) => {
			// Without an object, the browser throws its own error, or a `?.` ends the chain.
			if (owner === undefined || owner === null || expressionOf(probe).eventCount === MAX_EVENTS) return owner;
			const get = (_: object, name: PropertyKey): unknown => {
				const method = getProperty(toObject(owner), name, owner);
				look(probe, method);
				// The browser throws its own error for anything else, after it evaluated the arguments.
				return isCallable(method) ? (...args: unknown[]) => apply(method, owner, args) : method;
			};
			// The code only uses it for `.b()`, so the application never gets it.
			return new NativeProxy({ __proto__: null }, { __proto__: null, get } as ProxyHandler<object>);
		},
	};
}

/** Returns the browser's own function for the code of a function, with everything that was inserted. */
function createTextOf(global: RealmGlobal): (fn: object) => string {
	return asFunction((global.Function.prototype as { toString: (this: object) => string }).toString);
}

/** Whether a function's text is one of a class. A method can have a name such as `classNames`. */
function isClass(text: string): boolean {
	return startsWith(text, 'class') && includes(' \t\r\n{/', slice(text, 5, 6));
}

/** The hooks at the start of a function, whose first argument is the id of the function. */
const ENTER_HOOKS = ' E A N U UA ';

/**
 * Returns a function that finds the id of a recorded function in its code. It's 0 for all others, such as functions of
 * the browser, bound functions and proxies, and for classes, which nobody can call.
 */
function createFunctionIds(global: RealmGlobal): (fn: object) => number {
	const textOf = createTextOf(global);
	const ids = new WeakMap<object, number>();

	function readId(text: string): number {
		if (isClass(text)) return 0;
		let result = 0;
		for (let at = indexOf(text, HOOK_PREFIX); at !== -1; at = indexOf(text, HOOK_PREFIX, at + 1)) {
			const nameStart = at + HOOK_PREFIX.length;
			const nameEnd = indexOf(text, '(', nameStart);
			if (nameEnd === -1) break;
			if (nameEnd - nameStart > 2 || !includes(ENTER_HOOKS, ` ${slice(text, nameStart, nameEnd)} `)) continue;
			let id = 0;
			for (let i = nameEnd + 1; ; i++) {
				const digit = charCodeAt(text, i) - 48;
				if (!(digit >= 0 && digit <= 9)) break;
				id = id * 10 + digit;
			}
			// The functions inside of it have larger numbers. They can come first, in the default value of a parameter.
			if (result === 0 || id < result) result = id;
		}
		return result;
	}

	return (fn) => {
		let id = weakMapGet(ids, fn);
		if (id === undefined) weakMapSet(ids, fn, (id = readId(textOf(fn))));
		return id;
	};
}

/**
 * Returns a function that describes a function that isn't recorded: `function add of the browser`, `function add of the
 * browser in another frame`, or `function add of another script`. `reason.ts` reads these words. Undefined for functions
 * that it can't tell apart: bound functions, proxies and some others only have a text without a name.
 */
function createUnrecordedDescription({ originals }: Agent, global: RealmGlobal): (fn: object) => string | undefined {
	const textOf = createTextOf(global);
	// The application can replace `Function` later.
	const functionPrototype = global.Function.prototype;
	const descriptions = new WeakMap<object, string>();

	/** The prototype of `HTMLElement` is `Element`, for example, so this looks for the one that all functions have. */
	function isOfAnotherFrame(fn: object): boolean {
		for (let prototype = getPrototypeOf(fn); isCallable(prototype); prototype = getPrototypeOf(prototype)) {
			if (prototype === functionPrototype) return false;
			const name = nativeName(textOf(prototype));
			if (name === '') return true;
			// The application has set it, and it could be a proxy.
			if (name === undefined || name === PROXY_IN_WEBKIT) return false;
		}
		return false;
	}

	function read(fn: object): string {
		// The runtime replaces some functions of the browser.
		const original = originalOf(originals, fn);
		const text = textOf(original);
		const name = nativeName(text);
		if (name === undefined) {
			// The functions of recorded scripts that have no id are classes.
			if (isClass(text) || includes(text, HOOK_PREFIX)) return '';
			const ownName = nameOf(fn);
			return `function${ownName && ` ${ownName}`} of another script`;
		}
		// Bound functions and proxies have no name in this text.
		if (name === '' || name === PROXY_IN_WEBKIT) return '';
		// It's no proxy, so nobody notices this. WebKit's text for a bound function is the one of the function itself, but
		// it has another name, unless the application gave it the same one.
		if (nameOf(original) !== name) return '';
		return `function ${name} of the browser${isOfAnotherFrame(original) ? ' in another frame' : ''}`;
	}

	return (fn) => {
		let description = weakMapGet(descriptions, fn);
		if (description === undefined) weakMapSet(descriptions, fn, (description = read(fn)));
		return description || undefined;
	};
}

/** The name in WebKit's text for each proxy of a function. */
const PROXY_IN_WEBKIT = 'ProxyObject';

/** The name in `function name() { [native code] }`, or undefined for the text of any other function. */
function nativeName(text: string): string | undefined {
	const start = 'function';
	const open = indexOf(text, '(');
	const code = indexOf(text, '[native code]');
	if (!startsWith(text, start) || open === -1 || code < open) return undefined;
	// In a script, this text can only be in a string or a comment.
	for (let i = open + 1; i < code; i++) if (!includes(') {\n', slice(text, i, i + 1))) return undefined;
	const nameStart = start.length + (charCodeAt(text, start.length) === 32 ? 1 : 0);
	return cut(slice(text, nameStart, open));
}

/**
 * Returns a function that describes a value for people: `"text"`, `#document`, `<button#save>` or `click event`. It only
 * uses getters of the browser, so it doesn't call code of the application, unless the value is a proxy.
 */
function createDescription({ dom }: Agent, global: RealmGlobal): (value: unknown) => string {
	const typeOf = getterOf(global.Event?.prototype, 'type');
	const dataOf = getterOf(global.CharacterData?.prototype, 'data');
	const hostOf = getterOf(global.ShadowRoot?.prototype, 'host');
	const textOf = createTextOf(global);
	const lengths = [global.NodeList, global.HTMLCollection].map((list) => getterOf(list?.prototype, 'length'));

	// The application can replace `Function` later.
	const functionPrototype = global.Function.prototype;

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

	const classes = new WeakMap<object, ObjectClass>();

	/** Remembers the result, because the text of a large class takes long to get. */
	function classOf(object: object): ObjectClass {
		const prototype = getPrototypeOf(object);
		if (!prototype) return PLAIN;
		let result = weakMapGet(classes, prototype);
		if (!result) weakMapSet(classes, prototype, (result = readClass(prototype)));
		return result;
	}

	function readClass(prototype: object): ObjectClass {
		const constructor: unknown = getOwnPropertyDescriptor(prototype, 'constructor')?.value;
		if (typeof constructor !== 'function') return classOf(prototype);
		const name = nameOf(constructor);
		if (name === 'Object') return PLAIN;
		if (!includes(textOf(constructor), '[native code]')) {
			return { name: `${name} {}`, isBuiltIn: classOf(prototype).isBuiltIn };
		}
		// Then `instanceof` is false, although the name is the right one.
		const isError = includes(name, 'Error') || name === 'DOMException';
		return { name: isError ? name + frameOf(constructor) : name, isBuiltIn: true };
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
		const { name, isBuiltIn } = classOf(object);
		// The getters below would throw, which is slow, and frameworks have many of these objects.
		if (!isBuiltIn) return name;
		const nodeType = dom && attempt(() => dom.nodeType(object));
		const node = nodeType && describeNode(object, nodeType);
		if (node) return node;
		const eventType: string | undefined = attempt(typeOf && (() => typeOf(object)));
		if (eventType !== undefined) return `${cut(eventType)} event`;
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
				// Nobody compares the methods of another frame, but `error.constructor === TypeError` is common.
				return (name ? `function ${name}` : 'function') + (hasOwn(value, 'prototype') ? frameOf(value) : '');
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
