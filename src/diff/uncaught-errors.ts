/** Compares the errors that the application didn't catch. They don't always show in its calls. */

import { withoutVersion } from '../trace/names.ts';
import type { Recording, UncaughtError } from '../trace/types.ts';

/** Finds the errors that happen in every recording of one mode, and in no recording of the other. */
export function errorsOnlyIn(recordings: Recording[], others: Recording[]): UncaughtError[] {
	const known = new Set(others.flatMap(({ info }) => info.errors ?? []).map(keyOf));
	const [first, ...rest] = recordings.map(
		({ info }) => new Map((info.errors ?? []).map((error) => [keyOf(error), error])),
	);
	return [...(first ?? [])]
		.filter(([key]) => !known.has(key) && rest.every((errors) => errors.has(key)))
		.map(([, error]) => error);
}

/** `TypeError: x is not a function (/app.js:12)` */
export function describeError({ message, url, line }: UncaughtError): string {
	return url === undefined ? message : `${message} (${url}${line === undefined ? '' : `:${line}`})`;
}

/** The same for errors that only differ in ids, times or the version of a script. */
function keyOf({ message, url = '' }: UncaughtError): string {
	return `${message.replaceAll(/\d+/g, '#')} ${withoutVersion(url)}`;
}
