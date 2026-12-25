import { expect, it } from 'vitest';
import { matchesUrl } from './url-pattern.ts';

it.each([
	['analytics', 'https://example.com/analytics.js', true],
	['analytics', 'https://example.com/app.js', false],
	['/vendor/*.js', 'https://example.com/vendor/react.js?v=2', true],
	['/vendor/*.js', 'https://example.com/app/react.js', false],
	['a.js', 'https://example.com/abjs', false],
	['app.js?v=(1)', 'https://example.com/app.js?v=(1)', true],
])('matches %j with %s: %s', (pattern, url, expected) => {
	expect(matchesUrl([pattern])(url)).toBe(expected);
});

it('matches any of several patterns', () => {
	const matches = matchesUrl(['/a.js', '/b.js']);
	expect(['/a.js', '/b.js', '/c.js'].map((path) => matches(`https://example.com${path}`))).toEqual([true, true, false]);
	expect(matchesUrl([])('https://example.com/')).toBe(false);
});
