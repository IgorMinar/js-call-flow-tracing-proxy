/**
 * Relaxes Content Security Policies just enough for the instrumented page to work.
 *
 * Policies are never removed, because applications can observe them: a script that the original policy blocks has to
 * stay blocked. Every function here takes one serialized policy. A header with several policies is split first.
 */
import { createHash } from 'node:crypto';

type Directives = Map<string, string[]>;

/** The directives that decide about `<script>` elements, most specific first. */
const SCRIPT_ELEMENT_DIRECTIVES = ['script-src-elem', 'script-src', 'default-src'];
const EVENT_HANDLER_DIRECTIVES = ['script-src-attr', 'script-src', 'default-src'];
const CONNECT_DIRECTIVES = ['connect-src', 'default-src'];

export interface Relaxation {
	/** Allows the scripts that the proxy adds or changes, for example `'nonce-abc'`. */
	scriptSource: string;
	/** Lets the runtime send its events, for example `wss://example.com/__ft_1234/`. */
	connectSources: string[];
	/** Name of the Trusted Types policy that the runtime creates. */
	trustedTypesPolicy: string;
}

/** Splits header values into policies. A header can hold several, separated by commas, and can be repeated. */
export function splitPolicies(header: string | string[] | undefined): string[] {
	if (header === undefined) return [];
	return [header]
		.flat()
		.flatMap((value) => value.split(','))
		.map((policy) => policy.trim())
		.filter(Boolean);
}

export function relaxPolicy(policy: string, { scriptSource, connectSources, trustedTypesPolicy }: Relaxation): string {
	const directives = parsePolicy(policy);

	const scriptDirective = effectiveDirective(directives, SCRIPT_ELEMENT_DIRECTIVES);
	if (scriptDirective) {
		const sources = directives.get(scriptDirective) ?? [];
		// A nonce would switch 'unsafe-inline' off, and block inline scripts that the page relies on.
		const allowsEnough = isNonceOrHash(scriptSource) && allowsAllInline(sources);
		if (!isNone(sources) && !allowsEnough) {
			const ownDirective = scriptDirective === 'default-src' ? 'script-src' : scriptDirective;
			addSources(directives, ownDirective, scriptDirective, [scriptSource]);
		}
	}

	const connectDirective = effectiveDirective(directives, CONNECT_DIRECTIVES);
	if (connectDirective) addSources(directives, 'connect-src', connectDirective, connectSources);

	const trustedTypes = directives.get('trusted-types');
	if (trustedTypes && !trustedTypes.includes('*')) {
		directives.set('trusted-types', [...(isNone(trustedTypes) ? [] : trustedTypes), trustedTypesPolicy]);
	}
	return serializePolicy(directives);
}

/** How a policy judges an inline script. `hash` means that changing the script would block it. */
export type InlineVerdict = 'allowed' | 'nonce' | 'hash' | 'blocked';

export function judgeInlineScript(policy: string, script: { nonce?: string; text: string }): InlineVerdict {
	const directives = parsePolicy(policy);
	const directive = effectiveDirective(directives, SCRIPT_ELEMENT_DIRECTIVES);
	if (!directive) return 'allowed';
	const sources = directives.get(directive) ?? [];
	if (allowsAllInline(sources)) return 'allowed';
	if (script.nonce && sources.includes(`'nonce-${script.nonce}'`)) return 'nonce';
	// The browser hashes the text after it was decoded and its line breaks were normalized, not the original bytes.
	const text = script.text.replace(/\r\n?/g, '\n').replaceAll('\0', '\ufffd');
	return sources.some((source) => matchesHash(source, text)) ? 'hash' : 'blocked';
}

/** What a policy needs to know about an external script. */
export interface ExternalScript {
	url: string;
	/** The document that has the script. */
	documentUrl: string;
	nonce?: string | undefined;
	integrity?: string | undefined;
}

/** Judges a script with a URL. `hash` means that the policy only allows it because of its `integrity` attribute. */
export function judgeExternalScript(policy: string, script: ExternalScript): InlineVerdict {
	const directives = parsePolicy(policy);
	const directive = effectiveDirective(directives, SCRIPT_ELEMENT_DIRECTIVES);
	if (!directive) return 'allowed';
	const sources = directives.get(directive) ?? [];
	if (script.nonce && sources.includes(`'nonce-${script.nonce}'`)) return 'nonce';
	// With this, the browser doesn't look at URLs.
	const isStrict = sources.some((source) => source.toLowerCase() === "'strict-dynamic'");
	if (!isStrict && sources.some((source) => matchesUrl(source, script.url, script.documentUrl))) return 'allowed';
	const hashes = (script.integrity ?? '').split(/\s+/).filter((hash) => /^sha(256|384|512)-/.test(hash));
	const hasHashes = hashes.length > 0 && hashes.every((hash) => sources.includes(`'${hash.split('?')[0]}'`));
	return hasHashes ? 'hash' : 'blocked';
}

/** Whether a source such as `https:`, `'self'` or `*.example.com/scripts/` allows a URL. */
function matchesUrl(source: string, url: string, documentUrl: string): boolean {
	const target = new URL(url);
	const self = new URL(documentUrl);
	const matchesScheme = (scheme: string): boolean =>
		target.protocol === scheme || (scheme === 'http:' && target.protocol === 'https:');
	const lowerCaseSource = source.toLowerCase();
	if (lowerCaseSource === "'self'") return target.host === self.host && matchesScheme(self.protocol);
	if (source === '*') return /^https?:$/.test(target.protocol) || target.protocol === self.protocol;
	if (/^[a-z][a-z\d+.-]*:$/.test(lowerCaseSource)) return matchesScheme(lowerCaseSource);

	const match = /^(?:([a-z][a-z\d+.-]*:)\/\/)?(\*|(?:\*\.)?[^:/*']+)(?::(\d+|\*))?(\/.*)?$/i.exec(source);
	if (!match) return false;
	const [, scheme, host = '', port, path] = match;
	if (!matchesScheme((scheme ?? self.protocol).toLowerCase())) return false;
	const hostname = host.toLowerCase();
	const matchesHost = hostname.startsWith('*')
		? target.hostname.endsWith(hostname.slice(1))
		: target.hostname === hostname;
	const defaultPort = target.protocol === 'https:' ? '443' : '80';
	const matchesPort = port === '*' || (port ?? defaultPort) === (target.port || defaultPort);
	const matchesPath = !path || (path.endsWith('/') ? target.pathname.startsWith(path) : target.pathname === path);
	return matchesHost && matchesPort && matchesPath;
}

/** True when `onclick` and similar attributes can be changed. A nonce can't allow them, so a hash rules them out. */
export function allowsChangedEventHandlers(policy: string): boolean {
	const directives = parsePolicy(policy);
	const directive = effectiveDirective(directives, EVENT_HANDLER_DIRECTIVES);
	return !directive || allowsAllInline(directives.get(directive) ?? []);
}

export function parsePolicy(policy: string): Directives {
	const directives: Directives = new Map();
	for (const directive of policy.split(';')) {
		const [name = '', ...values] = directive.trim().split(/[\t\n\f\r ]+/);
		const key = name.toLowerCase();
		// Browsers ignore a directive that repeats an earlier one.
		if (key && !directives.has(key)) directives.set(key, values);
	}
	return directives;
}

export function serializePolicy(directives: Directives): string {
	return [...directives].map(([name, values]) => [name, ...values].join(' ')).join('; ');
}

function effectiveDirective(directives: Directives, candidates: string[]): string | undefined {
	return candidates.find((name) => directives.has(name));
}

/** Adds sources to a directive. If it's inherited from another one, it's copied first, so that the other stays as is. */
function addSources(directives: Directives, name: string, inheritedFrom: string, sources: string[]): void {
	const current = directives.get(inheritedFrom) ?? [];
	directives.set(name, [...(isNone(current) ? [] : current), ...sources]);
}

function isNone(sources: string[]): boolean {
	return sources.length === 0 || (sources.length === 1 && sources[0]?.toLowerCase() === "'none'");
}

function isNonceOrHash(source: string): boolean {
	return /^'(nonce-|sha(256|384|512)-)/i.test(source);
}

function allowsAllInline(sources: string[]): boolean {
	const keywords = sources.map((source) => source.toLowerCase());
	return keywords.includes("'unsafe-inline'") && !keywords.includes("'strict-dynamic'") && !sources.some(isNonceOrHash);
}

function matchesHash(source: string, text: string): boolean {
	const [, algorithm, hash] = /^'(sha256|sha384|sha512)-([^']+)'$/i.exec(source) ?? [];
	if (!algorithm || !hash) return false;
	const expected = hash.replaceAll('-', '+').replaceAll('_', '/');
	return createHash(algorithm.toLowerCase()).update(text).digest('base64') === expected;
}
