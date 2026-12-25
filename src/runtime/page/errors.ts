import type { Agent, Realm } from './agent.ts';
import { getOwnPropertyDescriptor, isObject, slice, toText } from './intrinsics.ts';
import { getterOf } from './patching.ts';

/** An application can fail again and again. The first errors say enough. */
const MAX_REPORTS = 1000;
const MAX_MESSAGE_LENGTH = 1000;

/**
 * Tells the recorder about errors that the application doesn't catch. They can be the only sign that something is
 * wrong, because an application that fails can still make all the calls that it made before.
 *
 * Has to run before `addEventListener()` is wrapped, because these listeners aren't the application's.
 */
export function installErrorReports({ connection }: Agent, { global }: Realm): void {
	const errorEvent = global.ErrorEvent?.prototype;
	const messageOf = getterOf(errorEvent, 'message');
	const fileOf = getterOf(errorEvent, 'filename');
	const lineOf = getterOf(errorEvent, 'lineno');
	const reasonOf = getterOf(global.PromiseRejectionEvent?.prototype, 'reason');
	let count = 0;

	function report(text: string, url = '', line = 0): void {
		if (++count > MAX_REPORTS) return;
		connection.sendMessage({ type: 'error', message: slice(text, 0, MAX_MESSAGE_LENGTH), url, line });
	}

	// An event of another type can also have the name `error`, and then the getters throw.
	global.addEventListener('error', (event: Event) => {
		try {
			report(messageOf!(event), fileOf!(event), lineOf!(event));
		} catch {}
	});
	global.addEventListener('unhandledrejection', (event: Event) => {
		try {
			report(`Unhandled rejection: ${describeReason(reasonOf!(event))}`);
		} catch {}
	});
}

/** The message of an error, without calling code of the application. */
function describeReason(reason: unknown): string {
	if (!isObject(reason)) return typeof reason === 'symbol' ? 'a symbol' : toText(reason);
	const message: unknown = getOwnPropertyDescriptor(reason, 'message')?.value;
	return typeof message === 'string' ? message : 'an object without a message';
}
