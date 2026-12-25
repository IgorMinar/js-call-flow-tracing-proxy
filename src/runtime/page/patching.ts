import {
	defineProperty,
	getOwnPropertyDescriptor,
	isCallable,
	asFunction,
	weakMapGet,
	weakMapSet,
	type Callable,
	type Constructor,
} from './intrinsics.ts';

/** The browser's functions, by the functions that replace them. All realms of an agent share it. */
export type Originals = WeakMap<object, object>;

/**
 * Replaces a method, so that the application can't tell the difference: same name, same number of parameters, same
 * property attributes, and the same text from `toString()`. Does nothing if the browser doesn't have the method.
 *
 * @param create Returns an object with the replacement as its only method. Methods are like the browser's functions:
 *   they get their `this` from the caller, and can't be called with `new`.
 */
export function replaceMethod(
	originals: Originals,
	owner: object | undefined,
	name: string,
	create: (native: Callable) => Record<string, Callable>,
): void {
	const descriptor = owner && getOwnPropertyDescriptor(owner, name);
	if (!isCallable(descriptor?.value)) return;
	const replacement = disguise(originals, onlyMethod(create(descriptor.value)), descriptor.value);
	defineProperty(owner!, name, { ...descriptor, value: replacement });
}

/** Makes a function look like the one that it replaces. */
export function disguise(originals: Originals, replacement: Callable, native: Callable): Callable {
	for (const property of ['name', 'length']) {
		const descriptor = getOwnPropertyDescriptor(native, property);
		if (descriptor) defineProperty(replacement, property, descriptor);
	}
	weakMapSet(originals, replacement, native);
	return replacement;
}

/**
 * Replaces a constructor with a proxy for it, and returns the proxy.
 *
 * @param owner The global object, or the prototype that refers to the constructor as its `constructor`.
 */
export function replaceConstructor(
	originals: Originals,
	owner: object,
	name: string,
	handler: Pick<ProxyHandler<any>, 'apply' | 'construct'>,
): Constructor | undefined {
	const descriptor = getOwnPropertyDescriptor(owner, name);
	if (!isCallable(descriptor?.value)) return undefined;
	const native = descriptor.value;
	// The application can add a property such as `get` to `Object.prototype`.
	const ownHandler = { __proto__: null, ...handler };
	const replacement: Constructor & Callable = new Proxy(native, ownHandler);
	weakMapSet(originals, replacement, native);
	defineProperty(native.prototype, 'constructor', { value: replacement });
	defineProperty(owner, name, { ...descriptor, value: replacement });
	return replacement;
}

/** The browser's function that a function replaces, or the value itself. */
export function originalOf<T extends object>(originals: Originals, value: T): T {
	return (weakMapGet(originals, value) as T | undefined) ?? value;
}

/** Finds the object that has the property. Workers have most of their functions on a prototype. */
export function findOwner(object: object, name: string): object | undefined {
	for (let owner: object | null = object; owner; owner = Object.getPrototypeOf(owner)) {
		if (getOwnPropertyDescriptor(owner, name)) return owner;
	}
	return undefined;
}

/** The parts of a property descriptor. TypeScript declares them as methods, but they are plain functions here. */
interface Accessors {
	get?: Callable;
	set?: Callable;
}

/** The getter of a property, as a function that takes the object. */
export function getterOf(owner: object | undefined, name: string): ((object: unknown) => any) | undefined {
	const accessors: Accessors | undefined = owner && getOwnPropertyDescriptor(owner, name);
	return accessors?.get && asFunction(accessors.get);
}

/** The setter of a property, as a function that takes the object and the new value. */
export function setterOf(owner: object, name: string): ((object: unknown, value: unknown) => void) | undefined {
	const accessors: Accessors | undefined = getOwnPropertyDescriptor(owner, name);
	return accessors?.set && asFunction(accessors.set);
}

/** Replaces the getter of a property. See `replaceMethod()`. */
export function replaceGetter(
	originals: Originals,
	owner: object | undefined,
	name: string,
	create: (native: Callable) => Record<string, Callable>,
): void {
	const descriptor: (Accessors & PropertyDescriptor) | undefined = owner && getOwnPropertyDescriptor(owner, name);
	if (!descriptor?.get || !descriptor.configurable) return;
	const getter = disguise(originals, onlyMethod(create(descriptor.get)), descriptor.get);
	defineProperty(owner!, name, { ...descriptor, get: getter });
}

/** Replaces the setter of a property. See `replaceMethod()`. */
export function replaceSetter(
	originals: Originals,
	owner: object | undefined,
	name: string,
	create: (native: Callable) => Record<string, Callable>,
): void {
	const descriptor: (Accessors & PropertyDescriptor) | undefined = owner && getOwnPropertyDescriptor(owner, name);
	if (!descriptor?.set || !descriptor.configurable) return;
	const setter = disguise(originals, onlyMethod(create(descriptor.set)), descriptor.set);
	defineProperty(owner!, name, { ...descriptor, set: setter });
}

function onlyMethod(object: Record<string, Callable>): Callable {
	return Object.values(object)[0]!;
}
