import type { Agent, Realm, RealmGlobal } from './agent.ts';
import { getOwnPropertyDescriptor, getPrototypeOf, isObject, mapGet, mapSet, slice, toText } from './intrinsics.ts';
import { getterOf } from './patching.ts';

/** An application can fail again and again. The first errors say enough. */
const MAX_REPORTS = 1000;
/** The same for the errors that it catches, except that equal ones don't count. */
const MAX_CAUGHT_ERRORS = 1000;
const MAX_MESSAGE_LENGTH = 1000;

/**
 * Tells the recorder about errors that the application doesn't catch. They can be the only sign that something is
 * wrong, because an application that fails can still make all the calls that it made before.
 */
export function installErrorReports({ connection, ownListeners }: Agent, { global }: Realm): void {
	const errorEvent = global.ErrorEvent?.prototype;
	const messageOf = getterOf(errorEvent, 'message');
	const fileOf = getterOf(errorEvent, 'filename');
	const lineOf = getterOf(errorEvent, 'lineno');
	const targetOf = getterOf(global.Event.prototype, 'target');
	const reasonOf = getterOf(global.PromiseRejectionEvent?.prototype, 'reason');
	const describe = createErrorDescription(global);
	let count = 0;

	function report(text: string, url = '', line = 0): void {
		if (++count > MAX_REPORTS) return;
		connection.sendMessage({ type: 'error', message: slice(text, 0, MAX_MESSAGE_LENGTH), url, line });
	}

	// An event of another type can also have the name `error`, and then the getters throw. An uncaught error is an event of
	// the window. What the application or the browser sends to an element isn't one.
	ownListeners.add(global, 'error', (event) => {
		try {
			if (targetOf!(event) !== global) return;
			report(messageOf!(event), fileOf!(event), lineOf!(event));
		} catch {}
	});
	ownListeners.add(global, 'unhandledrejection', (event) => {
		try {
			report(`Unhandled rejection: ${describe(reasonOf!(event))}`);
		} catch {}
	});
}

/** Returns a function that describes a caught error with the id of a string, or 0 after too many different errors. */
export function createErrorIds({ log }: Agent, { global }: Realm): (error: unknown) => number {
	const describe = createErrorDescription(global);
	const ids = new Map<string, number>();
	let count = 0;
	return (error) => {
		try {
			const text = log.quietly(() => describe(error));
			const known = mapGet(ids, text);
			if (known !== undefined) return known;
			if (count === MAX_CAUGHT_ERRORS) return 0;
			count++;
			const id = log.stringId(text);
			mapSet(ids, text, id);
			return id;
		} catch {
			// The error can be that the stack is full, and then there's no space for this, either.
			return 0;
		}
	};
}

/**
 * Returns a function that describes what was thrown, like the error's own `toString()`: `TypeError: x is not a function`.
 * It doesn't call code of the application, unless the error is a proxy.
 */
function createErrorDescription(global: RealmGlobal): (error: unknown) => string {
	// The errors that the browser throws itself, for example for a canceled request, have getters for these.
	const exception = global.DOMException?.prototype;
	const native: Record<string, ((error: unknown) => string) | undefined> = {
		name: getterOf(exception, 'name'),
		message: getterOf(exception, 'message'),
	};

	function read(error: object, property: string): string {
		try {
			for (let owner: object | null = error; owner; owner = getPrototypeOf(owner)) {
				const descriptor = getOwnPropertyDescriptor(owner, property);
				if (!descriptor) continue;
				const value: unknown = descriptor.get ? native[property]!(error) : descriptor.value;
				return typeof value === 'string' ? value : '';
			}
		} catch {
			// The application has a getter for it, or the error is a proxy that throws.
		}
		return '';
	}

	return (error) => {
		if (!isObject(error)) return typeof error === 'symbol' ? 'a symbol' : slice(toText(error), 0, MAX_MESSAGE_LENGTH);
		const name = read(error, 'name');
		const message = read(error, 'message');
		const text = name && message ? `${name}: ${message}` : name || message;
		return slice(text || 'an object without a message', 0, MAX_MESSAGE_LENGTH);
	};
}
