import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
	allowsChangedEventHandlers,
	judgeExternalScript,
	judgeInlineScript,
	relaxPolicy,
	splitPolicies,
} from './csp.ts';

const sha256 = (text: string) => `sha256-${createHash('sha256').update(text).digest('base64')}`;

describe('relaxPolicy()', () => {
	const relax = (policy: string) =>
		relaxPolicy(policy, {
			scriptSource: "'nonce-P'",
			connectSources: ['wss://app.test/__ft_1/'],
			trustedTypesPolicy: 'ft',
		});

	test.each([
		['a list of sources', "script-src 'self' 'nonce-a'", "script-src 'self' 'nonce-a' 'nonce-P'"],
		[
			'the most specific directive',
			"script-src a.test; script-src-elem 'sha256-x='",
			"script-src a.test; script-src-elem 'sha256-x=' 'nonce-P'",
		],
		['only its own directives', 'img-src *; frame-ancestors a.test', 'img-src *; frame-ancestors a.test'],
		['a policy without scripts', "script-src 'none'", "script-src 'none'"],
		[
			"'unsafe-inline', which a nonce would switch off",
			"script-src 'unsafe-inline' https:",
			"script-src 'unsafe-inline' https:",
		],
		[
			"an ignored 'unsafe-inline'",
			"script-src 'unsafe-inline' 'strict-dynamic' 'nonce-a'",
			"script-src 'unsafe-inline' 'strict-dynamic' 'nonce-a' 'nonce-P'",
		],
		['connect-src', "connect-src 'none'", 'connect-src wss://app.test/__ft_1/'],
		[
			'trusted-types',
			"trusted-types app; require-trusted-types-for 'script'",
			"trusted-types app ft; require-trusted-types-for 'script'",
		],
		["trusted-types 'none'", "trusted-types 'none'", 'trusted-types ft'],
		['trusted-types *', 'trusted-types *', 'trusted-types *'],
	])('handles %s', (_name, policy, expected) => {
		expect(relax(policy)).toBe(expected);
	});

	test('copies default-src instead of relaxing it for everything', () => {
		expect(relax("default-src 'self'")).toBe(
			"default-src 'self'; script-src 'self' 'nonce-P'; connect-src 'self' wss://app.test/__ft_1/",
		);
	});
});

test('splitPolicies() handles repeated headers and lists', () => {
	expect(splitPolicies(["img-src 'self', script-src a.test", "object-src 'none'"])).toEqual([
		"img-src 'self'",
		'script-src a.test',
		"object-src 'none'",
	]);
	expect(splitPolicies(undefined)).toEqual([]);
});

test('judgeInlineScript() tells why a script is allowed', () => {
	const text = 'run();\r\nrun();';
	const hash = sha256('run();\nrun();');
	expect(judgeInlineScript("img-src 'self'", { text })).toBe('allowed');
	expect(judgeInlineScript("script-src 'unsafe-inline'", { text })).toBe('allowed');
	expect(judgeInlineScript("script-src 'nonce-a'", { text, nonce: 'a' })).toBe('nonce');
	expect(judgeInlineScript("script-src 'nonce-a'", { text, nonce: 'b' })).toBe('blocked');
	expect(judgeInlineScript(`default-src '${hash}'`, { text })).toBe('hash');
	expect(judgeInlineScript(`script-src 'unsafe-inline' '${hash}'`, { text: 'other()' })).toBe('blocked');
});

describe('judgeExternalScript()', () => {
	const judge = (policy: string, script: { url?: string; nonce?: string; integrity?: string } = {}) =>
		judgeExternalScript(policy, { url: 'https://cdn.test/js/app.js', documentUrl: 'https://app.test/page', ...script });

	test.each([
		['no rule for scripts', "img-src 'self'", 'allowed'],
		['its host', 'script-src cdn.test', 'allowed'],
		['another host', 'script-src other.test', 'blocked'],
		['all subdomains', 'script-src *.cdn.test', 'blocked'],
		['its scheme', 'script-src https:', 'allowed'],
		['a scheme that it is safer than', 'script-src http://cdn.test', 'allowed'],
		['any host', "script-src '*'", 'blocked'],
		['a wildcard', 'script-src *', 'allowed'],
		['the origin of the page', "script-src 'self'", 'blocked'],
		['its folder', 'script-src cdn.test/js/', 'allowed'],
		['another file', 'script-src cdn.test/js/other.js', 'blocked'],
		['another port', 'script-src cdn.test:8443', 'blocked'],
		['any port', 'default-src cdn.test:*', 'allowed'],
		['a host next to strict-dynamic', "script-src cdn.test 'strict-dynamic'", 'blocked'],
	])('compares the URL with %s', (_name, policy, expected) => expect(judge(policy)).toBe(expected));

	test('knows the origin of the page', () => {
		expect(judge("script-src 'self'", { url: 'https://app.test/a.js' })).toBe('allowed');
	});

	test('compares the nonce', () => {
		expect(judge("script-src 'nonce-a'", { nonce: 'a' })).toBe('nonce');
		expect(judge("script-src 'nonce-a'", { nonce: 'b' })).toBe('blocked');
	});

	test('needs every hash of the integrity attribute to be listed', () => {
		expect(judge("script-src 'sha256-a='", { integrity: 'sha256-a=' })).toBe('hash');
		expect(judge("script-src 'sha256-a='", { integrity: 'sha256-a= sha256-b=' })).toBe('blocked');
		expect(judge("script-src 'self'", { integrity: 'sha256-a=' })).toBe('blocked');
	});
});

test('allowsChangedEventHandlers() rules out policies with nonces and hashes', () => {
	expect(allowsChangedEventHandlers("img-src 'self'")).toBe(true);
	expect(allowsChangedEventHandlers("script-src 'unsafe-inline'")).toBe(true);
	expect(allowsChangedEventHandlers("script-src 'nonce-a'; script-src-attr 'unsafe-inline'")).toBe(true);
	expect(allowsChangedEventHandlers("script-src 'unsafe-inline' 'nonce-a'")).toBe(false);
	expect(allowsChangedEventHandlers("default-src 'self' 'unsafe-hashes' 'sha256-a='")).toBe(false);
});
