/**
 * Matches URLs that contain a text, in which `*` stands for anything.
 *
 * ```ts
 * matchesUrl(['/vendor/*.js', 'analytics'])('https://example.com/vendor/react.js?v=2'); // true
 * ```
 */
export function matchesUrl(patterns: readonly string[]): (url: string) => boolean {
	const expressions = patterns.map((pattern) => {
		const parts = pattern.split('*').map((part) => part.replaceAll(/[\\^$.+?()[\]{}|]/g, String.raw`\$&`));
		return new RegExp(parts.join('.*'), 's');
	});
	return (url) => expressions.some((expression) => expression.test(url));
}
