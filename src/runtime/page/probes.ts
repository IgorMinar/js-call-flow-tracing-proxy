import type { Agent, Realm, RealmGlobal } from './agent.ts';
import {
	asFunction,
	getOwnPropertyDescriptor,
	getPrototypeOf,
	hasOwn,
	includes,
	isArray,
	mapGet,
	mapSet,
	slice,
	toJson,
	toText,
	weakMapGet,
	weakMapSet,
	type Callable,
} from './intrinsics.ts';
import { DEPTH } from './event-log.ts';
import { getterOf } from './patching.ts';

/** An expression with more different values is a counter or something similar. */
const MAX_VALUES = 20;
/** How many steps of loops to report for an expression, in all of its calls together. */
const MAX_STEPS = 100;
const MAX_LENGTH = 80;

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
}

/** The hooks in the functions whose values are recorded. */
export interface Probes {
	/** Around an expression. Returns its value. */
	see: Callable;
	/** At the start of each call. */
	startCall: Callable;
}

/**
 * Creates the hooks that tell the recorder which values an expression has. They report each value only once, and each
 * sequence of values in a call, because the values in a loop only mean something in their order.
 */
export function createProbes(agent: Agent, realm: Realm): Probes {
	const { log, connection, lastCallback } = agent;
	const { cells } = log;
	const describe = createDescription(agent, realm.global);
	const expressions = new Map<number, Expression>();
	/** For each depth of the stack, the last step of each expression in the call that runs there. */
	const calls: (Map<number, Step> | undefined)[] = [];
	const createStep = (id: number): Step => ({ id, next: new Map() });
	const unknownStep = createStep(0);
	let stepCount = 0;
	let callbackCount = 0;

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

	return {
		see: (probe: number, value: unknown) => {
			try {
				// The browser counts the callbacks of the framework around the application, too.
				const isCallbackId = lastCallback.count !== callbackCount && value === lastCallback.id;
				callbackCount = lastCallback.count;
				let expression = mapGet(expressions, probe);
				if (!expression) {
					expression = { values: new Map(), start: createStep(0), stepCount: 0, isCut: false };
					mapSet(expressions, probe, expression);
				}
				// Some expressions run a million times.
				if (expression.values.size === MAX_VALUES) return value;
				report(expression, probe, isCallbackId ? 'number of a callback' : log.quietly(() => describe(value)));
			} catch {
				// The stack can be full.
			}
			return value;
		},
		startCall: () => {
			calls[cells[DEPTH]!] = undefined;
		},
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
