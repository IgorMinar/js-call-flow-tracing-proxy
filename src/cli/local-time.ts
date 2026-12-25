/**
 * The time as on the user's clock, in a form that can be a part of a file name.
 *
 * ```ts
 * formatLocalTime(new Date()); // '2026-12-24T17-13-33'
 * ```
 */
export function formatLocalTime(date: Date): string {
	const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
	return shifted.toISOString().slice(0, 19).replaceAll(':', '-');
}
