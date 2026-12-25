import { describe, expect, test } from 'vitest';
import type { Headers } from './headers.ts';
import { mapRequestToTarget, mapResponseToLocal } from './reverse.ts';

const target = new URL('https://www.example.com');
const local = new URL('http://localhost:4000/account/settings');

function mapResponse(headers: Headers, userAgent = 'Chrome') {
	const warnings: string[] = [];
	mapResponseToLocal(headers, { local, target, userAgent, warn: (message) => warnings.push(message) });
	return { headers, warnings };
}

test('requests look as if they came from the original site', () => {
	const headers: Headers = { origin: 'http://localhost:4000', referer: 'http://localhost:4000/a?b' };
	mapRequestToTarget(headers, local, target);
	expect(headers).toEqual({ origin: 'https://www.example.com', referer: 'https://www.example.com/a?b' });

	const foreign: Headers = { origin: 'https://other.test', referer: 'https://other.test/' };
	mapRequestToTarget(foreign, local, target);
	expect(foreign).toEqual({ origin: 'https://other.test', referer: 'https://other.test/' });
});

describe('redirects', () => {
	test.each([
		['https://www.example.com/login?next=1#x', '/login?next=1#x'],
		['http://www.example.com/login', '/login'],
		['/login', '/login'],
		['login', '/account/login'],
	])('to %s stay local', (location, expected) => {
		const { headers, warnings } = mapResponse({ location });
		expect(headers.location).toBe(expected);
		expect(warnings).toEqual([]);
	});

	test('to another site leave, with a warning', () => {
		const { headers, warnings } = mapResponse({ location: 'https://login.test/' });
		expect(headers.location).toBe('https://login.test/');
		expect(warnings).toEqual([expect.stringContaining('https://login.test')]);
	});
});

describe('cookies', () => {
	const mapCookie = (cookie: string) => mapResponse({ 'set-cookie': cookie }).headers['set-cookie'];

	test.each([
		['a=1; Domain=.example.com; Path=/; Secure; HttpOnly', 'a=1; Path=/; HttpOnly'],
		['a=1; Secure; SameSite=None', 'a=1; Secure; SameSite=None'],
		['__Host-a=1; Secure; Path=/', '__Host-a=1; Secure; Path=/'],
		['__Secure-a=1; Secure; Domain=example.com', '__Secure-a=1; Secure'],
		['a=secure; Max-Age=1', 'a=secure; Max-Age=1'],
	])('%s', (cookie, expected) => expect(mapCookie(cookie)).toEqual([expected]));

	test('that Safari refuses cause a warning there', () => {
		const cookie = { 'set-cookie': ['__Host-a=1; Secure; Path=/'] };
		expect(mapResponse(cookie, 'Mozilla/5.0 AppleWebKit/605 Version/27 Safari/605').warnings).toHaveLength(1);
		expect(mapResponse(cookie, 'Mozilla/5.0 AppleWebKit/537 Chrome/159 Safari/537').warnings).toHaveLength(0);
	});
});

test.each([
	["upgrade-insecure-requests; img-src 'self'", "img-src 'self'"],
	["script-src https://www.example.com 'nonce-a'", "script-src https://www.example.com 'nonce-a' 'self'"],
	['script-src *.example.com:443/js/', "script-src *.example.com:443/js/ 'self'"],
	['default-src https:', "default-src https: 'self'"],
	["connect-src 'self' https:", "connect-src 'self' https:"],
	['script-src https://cdn.test https://example.com', 'script-src https://cdn.test https://example.com'],
	['connect-src wss://www.example.com', "connect-src wss://www.example.com 'self'"],
	["object-src 'none'", "object-src 'none'"],
])('the policy %j allows the same as before', (policy, expected) => {
	expect(mapResponse({ 'content-security-policy': policy }).headers['content-security-policy']).toEqual([expected]);
});
