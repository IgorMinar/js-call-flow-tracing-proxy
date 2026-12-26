/**
 * The built-in functions that the runtime uses after it started. The runtime runs before the application, so these are
 * the browser's own. The application can replace or instrument them later, and that must neither break the runtime nor
 * show up in the recording. For the same reason, code that runs after start-up avoids iterators (`for...of`, spread and
 * array destructuring) and array methods.
 */

export type Callable = (this: any, ...args: any[]) => any;
export type Constructor = new (...args: any[]) => any;

export const getProperty: (target: object, name: PropertyKey, receiver: unknown) => unknown = Reflect.get;
export const apply: (target: Callable, self: unknown, args: ArrayLike<unknown>) => any = Reflect.apply;
export const construct: (target: Constructor, args: ArrayLike<unknown>, newTarget?: Constructor) => any =
	Reflect.construct;
export const getPrototypeOf: (value: object) => object | null = Object.getPrototypeOf;
export const setPrototypeOf: <T extends object>(value: T, prototype: object) => T = Object.setPrototypeOf;
export const hasOwn: typeof Object.hasOwn = Object.hasOwn;
export const isArray: typeof Array.isArray = Array.isArray;
export const floor: typeof Math.floor = Math.floor;
export const max: typeof Math.max = Math.max;
export const min: typeof Math.min = Math.min;
export const imul: typeof Math.imul = Math.imul;
export const toJson: (value: string | number | boolean) => string = JSON.stringify;
export const parseJson: typeof JSON.parse = JSON.parse;
export const toText: StringConstructor = String;
export const toObject: (value: unknown) => object = Object;
export const encodeUri: typeof encodeURIComponent = encodeURIComponent;

const definePropertyFrom = Object.defineProperty;
const readOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

/** `Object.defineProperty()`, also when the application added a property such as `get` to `Object.prototype`. */
export function defineProperty<T extends object>(object: T, name: PropertyKey, descriptor: PropertyDescriptor): T {
	return definePropertyFrom(object, name, { __proto__: null, ...descriptor } as PropertyDescriptor);
}

/** `Object.getOwnPropertyDescriptor()`. The result only has the parts that the property has, see `defineProperty()`. */
export function getOwnPropertyDescriptor(object: object, name: PropertyKey): PropertyDescriptor | undefined {
	const descriptor = readOwnPropertyDescriptor(object, name);
	return descriptor && ({ __proto__: null, ...descriptor } as PropertyDescriptor);
}

// The application can replace `Function` later.
const functionPrototype = Function.prototype;

/** Turns a method into a function that takes `this` as its first argument. */
export function asFunction<Self, Args extends unknown[], Result>(
	method: (this: Self, ...args: Args) => Result,
): (self: Self, ...args: Args) => Result {
	return functionPrototype.call.bind(method);
}

/** Reads a method of a prototype, as a function that takes `this` as its first argument. */
export function methodOf<Owner extends object, Name extends keyof Owner>(
	owner: Owner,
	name: Name,
): Owner[Name] extends (...args: infer Args) => infer Result ? (self: Owner, ...args: Args) => Result : never {
	return asFunction(owner[name] as Callable) as ReturnType<typeof methodOf<Owner, Name>>;
}

/** Converts a value like the browser converts an argument that should be a string. `String()` accepts symbols too. */
export function toDomString(value: unknown): string {
	return `${value as string}`;
}

export const startsWith: (text: string, prefix: string) => boolean = methodOf(String.prototype, 'startsWith');
export const includes: (text: string, part: string) => boolean = methodOf(String.prototype, 'includes');
export const indexOf: (text: string, part: string, start?: number) => number = methodOf(String.prototype, 'indexOf');
export const charCodeAt: (text: string, index: number) => number = methodOf(String.prototype, 'charCodeAt');
export const slice: (text: string, start: number, end?: number) => string = methodOf(String.prototype, 'slice');
export const toLowerCase: (text: string) => string = methodOf(String.prototype, 'toLowerCase');

export const mapGet: <K, V>(map: Map<K, V>, key: K) => V | undefined = methodOf(Map.prototype, 'get');
export const mapSet: <K, V>(map: Map<K, V>, key: K, value: V) => unknown = methodOf(Map.prototype, 'set');
export const mapDelete: <K, V>(map: Map<K, V>, key: K) => boolean = methodOf(Map.prototype, 'delete');
export const mapClear: (map: Map<any, any>) => void = methodOf(Map.prototype, 'clear');
export const mapForEach: <K, V>(map: Map<K, V>, callback: (value: V, key: K) => void) => void = methodOf(
	Map.prototype,
	'forEach',
);

export const weakMapGet: <K extends WeakKey, V>(map: WeakMap<K, V>, key: K) => V | undefined = methodOf(
	WeakMap.prototype,
	'get',
);
export const weakMapSet: <K extends WeakKey, V>(map: WeakMap<K, V>, key: K, value: V) => unknown = methodOf(
	WeakMap.prototype,
	'set',
);
export const weakMapDelete: (map: WeakMap<WeakKey, unknown>, key: WeakKey) => boolean = methodOf(
	WeakMap.prototype,
	'delete',
);
export const deref: <T extends WeakKey>(ref: WeakRef<T>) => T | undefined = methodOf(WeakRef.prototype, 'deref');

/** `list.push(value)`, also when the application added a setter for an index to `Array.prototype`. */
export function append<T>(list: T[], value: T): void {
	const index = list.length;
	// Defining a property is much slower, and most applications have none like that.
	if (index in list) defineProperty(list, index, { value, writable: true, enumerable: true, configurable: true });
	else list[index] = value;
}

export function isCallable(value: unknown): value is Callable {
	return typeof value === 'function';
}

export function isObject(value: unknown): value is object {
	return (typeof value === 'object' && value !== null) || typeof value === 'function';
}
