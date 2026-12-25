/** Loads the application's own source maps, so that a report can show the authored code. */

import { isIP, type LookupFunction } from 'node:net';
import { canDecode, contentCodings, decodeBody, readUpTo } from '../proxy/body.ts';
import { hostWithoutBrackets, lookupHost, Upstream, type UpstreamSettings } from '../proxy/upstream.ts';
import type { ScriptRecord } from '../trace/types.ts';
import { isLocalAddress } from './local-addresses.ts';

/** A script of a recording, with what it takes to find its source map. */
export interface ScriptWithSource extends ScriptRecord {
	source: string;
	/** The `SourceMap` header. */
	sourceMapUrl?: string;
}

const MAX_SIZE = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT = 15_000;

/** Some servers put this in front of JSON, which the source map specification allows. */
const PREFIX = /^\)\]\}[^\n]*\n/;

/**
 * Loads each source map once, also when several recordings have the same script.
 *
 * Maps come from the servers directly, without the cookies of the browser. A script whose map isn't there has none in
 * the recording: production sites often don't publish them, so that isn't worth a warning.
 *
 * A website must not make this tool read something that only this computer or its network can reach. So local addresses
 * are only for scripts that come from one, too.
 */
export class SourceMapLoader {
	readonly #lookup: LookupFunction;
	readonly #upstream: Upstream;
	/** Doesn't connect to local addresses. */
	readonly #publicUpstream: Upstream;
	readonly #maps = new Map<string, Promise<string | undefined>>();

	constructor(settings: UpstreamSettings = {}) {
		this.#lookup = settings.lookup ?? lookupHost;
		this.#upstream = new Upstream([], settings);
		this.#publicUpstream = new Upstream([], { ...settings, lookup: this.#lookupPublic.bind(this) });
	}

	/** Returns the text of a script's source map, if it has one. */
	load(script: ScriptWithSource): Promise<string | undefined> {
		let map = this.#maps.get(script.hash);
		if (!map) {
			map = this.#load(script).catch(() => undefined);
			this.#maps.set(script.hash, map);
		}
		return map;
	}

	close(): void {
		this.#upstream.close();
		this.#publicUpstream.close();
	}

	async #load({ source, url, sourceMapUrl }: ScriptWithSource): Promise<string | undefined> {
		const reference = sourceMapUrl ?? findSourceMapUrl(source);
		const mapUrl = reference === undefined ? null : URL.parse(reference, url);
		if (!mapUrl) return undefined;
		const text = mapUrl.protocol === 'data:' ? await readDataUrl(mapUrl) : await this.#fetch(mapUrl, url);
		return text !== undefined && isSourceMap(text) ? text : undefined;
	}

	async #fetch(firstUrl: URL, scriptUrl: string): Promise<string | undefined> {
		const signal = AbortSignal.timeout(TIMEOUT);
		const isLocalScript = await this.#isLocal(scriptUrl);
		const upstream = isLocalScript ? this.#upstream : this.#publicUpstream;
		let url = firstUrl;
		for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
			if (!/^https?:$/.test(url.protocol)) return undefined;
			const host = hostWithoutBrackets(url);
			// Nothing looks up a host that is an address already.
			if (!isLocalScript && isLocalAddress(host)) return undefined;
			const response = await upstream.send(
				{
					method: 'GET',
					origin: new URL(url.origin),
					path: url.pathname + url.search,
					headers: { host: url.host, accept: '*/*', 'accept-encoding': 'gzip, br' },
					signal,
				},
				undefined,
			);
			const { statusCode = 0, headers } = response;
			const nextUrl = headers.location === undefined ? null : URL.parse(headers.location, url);
			const codings = contentCodings(headers['content-encoding']);
			if (statusCode !== 200 || !canDecode(codings)) {
				response.destroy();
				if (statusCode < 300 || statusCode >= 400 || !nextUrl) return undefined;
				url = nextUrl;
				continue;
			}
			const body = await readUpTo(MAX_SIZE, decodeBody(response, codings));
			if (body.complete) return new TextDecoder().decode(body.bytes);
			response.destroy();
			return undefined;
		}
		return undefined;
	}

	async #isLocal(scriptUrl: string): Promise<boolean> {
		const url = URL.parse(scriptUrl);
		if (!url) return false;
		const host = hostWithoutBrackets(url);
		if (isIP(host)) return isLocalAddress(host);
		return new Promise((resolve) => {
			this.#lookup(host, { all: true }, (error, addresses) => resolve(!error && hasLocalAddress(addresses)));
		});
	}

	/**
	 * Checks the address that the connection really goes to, whatever the name of the host is. Node.js doesn't use this for
	 * the proxy of a company, which usually has a local address.
	 */
	#lookupPublic(...[host, options, callback]: Parameters<LookupFunction>): void {
		this.#lookup(host, options, (error, addresses, family) => {
			const isForbidden = !error && hasLocalAddress(addresses);
			callback(isForbidden ? new Error(`${host} is a local address`) : error, addresses, family);
		});
	}
}

function hasLocalAddress(addresses: string | { address: string }[]): boolean {
	return [addresses].flat().some((entry) => isLocalAddress(typeof entry === 'string' ? entry : entry.address));
}

/** The last comment counts. It has to be at the end, but bundlers and servers sometimes add something after it. */
export function findSourceMapUrl(source: string): string | undefined {
	const start = source.lastIndexOf('# sourceMappingURL=');
	if (start < 2) return undefined;
	const [, url] = /^\/[/*]# sourceMappingURL=([^\s'"`*]+)/.exec(source.slice(start - 2)) ?? [];
	return url;
}

async function readDataUrl(url: URL): Promise<string> {
	return (await fetch(url)).text();
}

function isSourceMap(text: string): boolean {
	const map = JSON.parse(text.replace(PREFIX, '')) as { mappings?: unknown; sections?: unknown } | null;
	return typeof map?.mappings === 'string' || Array.isArray(map?.sections);
}
