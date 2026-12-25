/**
 * Whether a version of Node.js is in a range such as `^22.21.0 || >=26.0.0`. It only knows what `engines` in
 * package.json uses. With a version that isn't supported, npm only prints a warning, and the tool then fails or hangs.
 *
 * ```ts
 * isInRange('22.9.0', '^22.21.0 || >=26.0.0'); // false
 * ```
 */
export function isInRange(version: string, range: string): boolean {
	return range.split(' || ').some((part) => {
		const [, operator, lowest = ''] = /^(\^|>=)(\d+\.\d+\.\d+)$/.exec(part) ?? [];
		if (!operator) throw new Error(`Can't read the range ${part}`);
		const isSameMajor = version.split('.')[0] === lowest.split('.')[0];
		return version.localeCompare(lowest, 'en', { numeric: true }) >= 0 && (operator === '>=' || isSameMajor);
	});
}
