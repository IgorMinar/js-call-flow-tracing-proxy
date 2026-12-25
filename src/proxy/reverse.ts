/**
 * Reverse mode: the browser opens the proxy's own address, `http://localhost:<port>`, and sees the application there.
 *
 * It needs no certificate and no proxy settings, but the application now has another origin. The functions here only
 * change what would stop it from working because of that. Absolute URLs in the application's own code still lead to the
 * original site, where nothing is traced.
 */
import { headerText, type Headers } from './headers.ts';
import { parsePolicy, serializePolicy } from './csp.ts';

/** Makes the application see requests as if they came from its own pages. Many servers check this for POST requests. */
export function mapRequestToTarget(headers: Headers, local: URL, target: URL): void {
	if (headers.origin === local.origin) headers.origin = target.origin;
	const referrer = URL.parse(headerText(headers, 'referer') ?? '');
	if (referrer?.origin === local.origin) {
		headers.referer = target.origin + referrer.pathname + referrer.search;
	}
}

export interface LocalResponseOptions {
	local: URL;
	target: URL;
	/** The browser's `User-Agent` header. */
	userAgent: string | undefined;
	warn: (message: string) => void;
}

export function mapResponseToLocal(headers: Headers, { local, target, userAgent, warn }: LocalResponseOptions): void {
	const location = headerText(headers, 'location');
	if (location !== undefined) {
		const destination = URL.parse(location, new URL(local.pathname, target));
		// Servers behind a proxy often redirect to the wrong scheme, so only compare the hosts.
		if (destination?.hostname === target.hostname && isSamePort(destination, target)) {
			headers.location = destination.pathname + destination.search + destination.hash;
		} else if (destination && /^https?:$/.test(destination.protocol)) {
			warn(`${local.href} redirects to ${destination.origin}, where nothing is traced in reverse mode.`);
		}
	}

	if (headers['set-cookie'] !== undefined) {
		headers['set-cookie'] = [headers['set-cookie']].flat().map((cookie) => mapCookie(cookie, userAgent, warn));
	}

	for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
		const policies = headers[name];
		if (policies !== undefined) headers[name] = [policies].flat().map((value) => mapPolicyList(value, target));
	}
}

function isSamePort(a: URL, b: URL): boolean {
	return a.port === b.port || (a.port === '' && b.port === '');
}

/**
 * Makes a cookie work on `http://localhost`:
 *
 * - `Domain` names the original host, so browsers would refuse the cookie. Without it, the cookie belongs to localhost.
 * - Some versions of Safari refuse `Secure` cookies on `http://localhost`. It's only removed if nothing depends on it:
 *   `SameSite=None`, `Partitioned` and the name prefixes `__Host-` and `__Secure-` are only allowed with `Secure`.
 */
function mapCookie(cookie: string, userAgent: string | undefined, warn: (message: string) => void): string {
	const [pair = '', ...attributes] = cookie.split(';');
	const hasPrefix = /^\s*__(host|secure)-/i.test(pair);
	const needsSecure = hasPrefix || attributes.some((text) => /^\s*(samesite\s*=\s*none|partitioned)\s*$/i.test(text));
	if (hasPrefix && isSafari(userAgent)) {
		const name = pair.split('=', 1)[0]?.trim();
		warn(`Safari refuses the cookie ${name} on http://localhost. Use another browser, or the proxy without a target.`);
	}
	return [
		pair,
		...attributes.filter((text) => !/^\s*domain\s*=/i.test(text) && (needsSecure || !/^\s*secure\s*$/i.test(text))),
	].join(';');
}

function isSafari(userAgent = ''): boolean {
	return userAgent.includes('AppleWebKit') && !/Chrome|Chromium|Edg/.test(userAgent);
}

export function mapPolicyList(value: string, target: URL): string {
	return value
		.split(',')
		.map((policy) => mapPolicy(policy, target))
		.join(', ');
}

/**
 * - `upgrade-insecure-requests` makes Safari load everything from `https://localhost`, where nothing is.
 * - A source that names the original site now also has to allow the local one, which is `'self'`.
 */
function mapPolicy(policy: string, target: URL): string {
	const directives = parsePolicy(policy);
	directives.delete('upgrade-insecure-requests');
	for (const [name, sources] of directives) {
		if (!name.endsWith('-src') && !/^script-src-|^style-src-|^form-action$|^base-uri$|^frame-ancestors$/.test(name))
			continue;
		const allowsTarget = sources.some((source) => sourceMatches(source, target));
		if (allowsTarget && !sources.some((source) => source.toLowerCase() === "'self'")) {
			directives.set(name, [...sources, "'self'"]);
		}
	}
	return serializePolicy(directives);
}

/** True when a source expression, such as `https:` or `*.example.com`, includes the origin. Paths are ignored. */
function sourceMatches(source: string, { protocol, hostname, port }: URL): boolean {
	// `connect-src` names WebSockets with their own schemes, but they're on the same servers.
	const normalized = source.toLowerCase().replace(/^ws(s?):/, 'http$1:');
	if (normalized === '*' || normalized === protocol) return true;
	const [, scheme, host, sourcePort] = /^(?:(https?:)\/\/)?([^:/']+)(?::(\d+|\*))?(?:\/.*)?$/.exec(normalized) ?? [];
	if (!host) return false;
	const defaultPort = protocol === 'https:' ? '443' : '80';
	const matchesHost = host.startsWith('*.') ? hostname.endsWith(host.slice(1)) : hostname === host;
	const matchesScheme = !scheme || scheme === protocol || (scheme === 'http:' && protocol === 'https:');
	const matchesPort = sourcePort === '*' || (sourcePort ?? defaultPort) === (port || defaultPort);
	return matchesHost && matchesScheme && matchesPort;
}
