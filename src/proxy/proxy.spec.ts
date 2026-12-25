// cspell:ignore Jvbmc

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import zlib from 'node:zlib';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocket, type ClientOptions } from 'ws';
import { startProxy } from './proxy.ts';
import {
	DOCUMENT,
	FETCH,
	MODULE,
	openSecureTunnel,
	openTunnel,
	SCRIPT,
	send,
	type ClientOptions as RequestOptions,
} from './testing/client.ts';
import { startOrigin, type Website } from './testing/origin.ts';
import { createTestTools, testUpstream } from './testing/tools.ts';
import type { ProxyOptions } from './types.ts';
import type { UpstreamSettings } from './upstream.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanUp of cleanups.splice(0).reverse()) await cleanUp();
});

async function setUp(website: Website, options: Partial<ProxyOptions> = {}, upstream: UpstreamSettings = testUpstream) {
	const origin = await startOrigin(website);
	cleanups.push(() => origin.close());
	const tools = createTestTools();
	const proxy = await startProxy({ ...tools, ...options }, upstream);
	cleanups.push(() => proxy.close());
	return {
		origin,
		proxy,
		...tools,
		app: `https://app.test:${origin.securePort}`,
		cdn: `https://cdn.test:${origin.securePort}`,
		plain: `http://app.test:${origin.port}`,
	};
}

const reservedPath = (html: string): string => /\/__ft_\w+/.exec(html)?.[0] ?? '';

describe('connections', () => {
	const website: Website = { '/a.js': { body: 'a()' }, '/data': { type: 'application/json', body: '{}' } };

	test.each(['h2', 'http/1.1'] as const)('speak %s with the browser', async (protocol) => {
		const { proxy, app, origin, instrumented } = await setUp(website);
		const script = await send(proxy, `${app}/a.js`, { protocol, headers: SCRIPT });
		expect(script.status).toBe(200);
		expect(await script.text()).toContain('__ftE("script https://app.test');
		expect(instrumented).toMatchObject([{ source: 'a()', kind: 'script', url: `${app}/a.js` }]);
		const data = await send(proxy, `${app}/data`, { protocol, headers: FETCH });
		expect(await data.text()).toBe('{}');
		expect(data.headers['alt-svc']).toBeUndefined();
		expect(origin.requestFor('/a.js')?.headers.host).toBe(`app.test:${origin.securePort}`);
	});

	test('tell the instrumenter about the SourceMap header, which is wrong for the changed script', async () => {
		const { proxy, app, instrumented } = await setUp({
			'/a.js': { body: 'a()', headers: { sourcemap: 'maps/a.js.map' } },
		});
		const script = await send(proxy, `${app}/a.js`, { headers: SCRIPT });
		await script.text();
		expect(script.headers['sourcemap']).toBeUndefined();
		expect(instrumented).toMatchObject([{ sourceMapUrl: 'maps/a.js.map' }]);
	});

	test('work without TLS', async () => {
		const { proxy, plain, instrumented } = await setUp(website);
		// Browsers don't send Sec-Fetch headers here.
		const response = await send(proxy, `${plain}/a.js`);
		expect(await response.text()).toContain('__ftE(');
		expect(instrumented).toHaveLength(1);
	});

	test('use the same connection to the server again', async () => {
		const { proxy, app, origin } = await setUp(website);
		for (let i = 0; i < 3; i++) await (await send(proxy, `${app}/data`)).text();
		expect(new Set(origin.requests.map(({ socket }) => socket.remotePort)).size).toBe(1);
	});

	test('survive a server that closes an idle connection', async () => {
		let count = 0;
		const { proxy, plain, origin } = await setUp({
			'/data': (request, response) => {
				// Answers the first request, and drops the connection when the second one arrives.
				if (++count === 2) request.socket.destroy();
				else response.end(String(count));
			},
		});
		await (await send(proxy, `${plain}/data`)).text();
		expect(await (await send(proxy, `${plain}/data`)).text()).toBe('3');
		expect(origin.requests).toHaveLength(3);
	});

	test('go through the proxy of the environment', async () => {
		const seen: string[] = [];
		const companyProxy = http.createServer((request, response) => {
			seen.push(request.url ?? '');
			response.end('from the company proxy');
		});
		await new Promise<void>((resolve) => companyProxy.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => companyProxy.close().closeAllConnections());
		const { port } = companyProxy.address() as AddressInfo;
		const { proxy, plain } = await setUp({}, {}, { ...testUpstream, env: { http_proxy: `http://127.0.0.1:${port}` } });
		expect(await (await send(proxy, `${plain}/data`)).text()).toBe('from the company proxy');
		expect(seen).toEqual([`${plain}/data`]);
	});

	test('only come from this machine, and only for other addresses', async () => {
		const { proxy } = await setUp(website);
		const addresses = Object.values((await import('node:os')).networkInterfaces()).flat();
		const external = addresses.find((address) => address && !address.internal && address.family === 'IPv4');
		if (external) {
			const socket = net.connect(proxy.port, external.address);
			await expect(
				new Promise((resolve, reject) => socket.on('connect', resolve).on('error', reject)),
			).rejects.toThrow();
		}
		const response = await fetch(`${proxy.url}/a.js`);
		expect(response.status).toBe(400);
		expect(await response.text()).toMatch(/This is a proxy/);
	});
});

describe('a proxy with a password', () => {
	const credentials = { username: 'name', password: 'secret' };
	const authorization = `Basic ${Buffer.from('name:secret').toString('base64')}`;

	/** Sends the start of a connection, and returns what the proxy answers. */
	async function connect(port: number, start: string): Promise<string> {
		const socket = net.connect(port, '127.0.0.1');
		socket.write(`${start}\r\n\r\n`);
		const [answer] = (await once(socket, 'data')) as [Buffer];
		socket.destroy();
		return answer.toString();
	}

	test('refuses tunnels and requests without it', async () => {
		const { proxy, plain, origin } = await setUp({ '/data': { body: 'data' } }, { credentials });
		const tunnel = `CONNECT app.test:${origin.port} HTTP/1.1\r\nHost: app.test:${origin.port}`;
		const request = `GET ${plain}/data HTTP/1.1\r\nHost: app.test:${origin.port}`;
		for (const start of [tunnel, request, `${request}\r\nProxy-Authorization: Basic d3Jvbmc6d3Jvbmc=`]) {
			const answer = await connect(proxy.port, start);
			expect(answer).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required\r\n/);
			expect(answer).toMatch(/\r\nproxy-authenticate: Basic realm="/i);
		}
		expect(origin.requests).toEqual([]);
	});

	test('works with it, and does not tell the server', async () => {
		const { proxy, plain, origin } = await setUp({ '/data': { body: 'data' } }, { credentials });
		const headers = { ...FETCH, 'proxy-authorization': authorization };
		expect(await (await send(proxy, `${plain}/data`, { headers })).text()).toBe('data');
		expect(origin.requests[0]?.headers['proxy-authorization']).toBeUndefined();
		const start = `CONNECT app.test:${origin.port} HTTP/1.1\r\nProxy-Authorization: ${authorization}`;
		expect(await connect(proxy.port, start)).toMatch(/^HTTP\/1\.1 200 /);
	});

	test('does not take another program for the browser that has the same port at the other address', async () => {
		const { proxy, plain, origin } = await setUp({ '/data': { body: 'data' } }, { credentials });
		const browser = net.connect(proxy.port, '127.0.0.1');
		cleanups.push(() => browser.destroy());
		browser.write(`CONNECT app.test:${origin.port} HTTP/1.1\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
		await once(browser, 'data');
		browser.write(`GET /data HTTP/1.1\r\nHost: app.test:${origin.port}\r\n\r\n`);
		expect(String(await once(browser, 'data'))).toMatch(/^HTTP\/1\.1 200 /);

		const other = net.connect({ port: proxy.port, host: '::1', localAddress: '::1', localPort: browser.localPort! });
		cleanups.push(() => other.destroy());
		other.write(`GET ${plain}/data HTTP/1.1\r\nHost: app.test:${origin.port}\r\n\r\n`);
		expect(String(await once(other, 'data'))).toMatch(/^HTTP\/1\.1 407 /);
	});

	test('needs none for its own address in reverse mode', async () => {
		const origin = await startOrigin({ '/data': { body: 'data' } });
		cleanups.push(() => origin.close());
		const target = `http://localhost:${origin.port}`;
		const proxy = await startProxy({ ...createTestTools(), target, credentials }, testUpstream);
		cleanups.push(() => proxy.close());
		expect(await (await fetch(`http://localhost:${proxy.port}/data`)).text()).toBe('data');
	});
});

test('tells which requests are open, and why a document failed', async () => {
	const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
	const { proxy, plain } = await setUp({
		'/slow': async (_request, response) => {
			response.write('start');
			await finished;
			response.end();
		},
	});
	const start = performance.now();
	expect([...proxy.network.openSince]).toEqual([]);
	const response = await send(proxy, `${plain}/slow`, { headers: FETCH });
	const [openSince] = proxy.network.openSince;
	expect(openSince).toBeGreaterThanOrEqual(start);
	finish();
	await response.text();
	await vi.waitFor(() => expect([...proxy.network.openSince]).toEqual([]));
	expect(proxy.network.lastEnd).toBeGreaterThan(openSince!);

	// A server can't pretend that the proxy has a problem.
	const url = 'http://localhost:1/';
	expect(proxy.loadFailure(url)).toBeUndefined();
	expect((await send(proxy, url, { headers: DOCUMENT })).status).toBe(502);
	expect(proxy.loadFailure(url)).toBe('Nothing answers at localhost:1 (ECONNREFUSED). Is the server running?');
	expect(proxy.loadFailure(`${plain}/slow`)).toBeUndefined();
});

describe('a request that fails', () => {
	const error = { status: 500, type: 'text/plain', body: 'broken' };

	test.each([
		['a page', DOCUMENT],
		['a frame', { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' }],
		['a script', SCRIPT],
		['a worker', { 'sec-fetch-dest': 'worker', 'sec-fetch-mode': 'same-origin' }],
	])('causes a warning if it is for %s, but only one', async (_name, headers) => {
		const { proxy, app, warnings } = await setUp({ '/broken': error });
		for (let i = 0; i < 2; i++) expect((await send(proxy, `${app}/broken`, { headers })).status).toBe(500);
		expect(warnings).toEqual([`${app}/broken has the status 500 Internal Server Error`]);
	});

	test('causes a warning if only the page tells that it is for a script', async () => {
		const { proxy, plain, warnings } = await setUp({ '/': { body: '<script src="/a.js"></script>' }, '/a.js': error });
		await (await send(proxy, `${plain}/`, { headers: { 'upgrade-insecure-requests': '1' } })).text();
		await send(proxy, `${plain}/a.js`, { headers: { referer: `${plain}/` } });
		expect(warnings).toEqual([`${plain}/a.js has the status 500 Internal Server Error`]);
	});

	test.each([
		['data', FETCH],
		['an image', { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }],
		['something unknown', {}],
	])('causes no warning if it is for %s', async (_name, headers) => {
		const { proxy, app, warnings } = await setUp({ '/broken': error });
		expect((await send(proxy, `${app}/broken`, { headers })).status).toBe(500);
		expect(warnings).toEqual([]);
	});

	test('causes one warning if there is no response, whatever the reasons are', async () => {
		const reasons = ['first', 'second'];
		const { proxy, warnings } = await setUp(
			{},
			{},
			{ lookup: (_host, _options, callback) => callback(new Error(reasons.shift()), '') },
		);
		for (let i = 0; i < 2; i++) {
			await expect(send(proxy, 'https://app.test/a.js', { headers: SCRIPT })).rejects.toThrow();
		}
		expect(warnings).toEqual(['https://app.test/a.js failed: first']);
	});
});

describe('certificates of servers', () => {
	const website: Website = { '/': { body: '<p>secret' }, '/data': { body: '{}' } };

	test('must be valid', async () => {
		const { proxy, app, warnings } = await setUp(website, { insecureUpstreams: [] });
		const document = await send(proxy, `${app}/`, { headers: DOCUMENT });
		expect(document.status).toBe(502);
		expect(await document.text()).toMatch(
			/The certificate of app\.test:\d+ isn't valid: [^;]+\. If you trust its issuer, set the environment variable NODE_EXTRA_CA_CERTS/,
		);
		await expect(send(proxy, `${app}/data`, { headers: FETCH })).rejects.toThrow();
		expect(warnings).toHaveLength(2);
	});

	test.each([
		['DEPTH_ZERO_SELF_SIGNED_CERT', true],
		['UNABLE_TO_VERIFY_LEAF_SIGNATURE', true],
		['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', true],
		['CERT_HAS_EXPIRED', false],
		['ERR_TLS_CERT_ALTNAME_INVALID', false],
	])('have advice for %s only if it helps: %s', async (code, helps) => {
		const error = Object.assign(new Error('the reason; if the root CA is installed locally, try …'), { code });
		const { proxy } = await setUp({}, {}, { lookup: (_host, _options, callback) => callback(error, '') });
		const message = await (await send(proxy, 'https://app.test/', { headers: DOCUMENT })).text();
		expect(message).toContain("The certificate of app.test isn't valid: the reason.");
		expect(message.includes('NODE_EXTRA_CA_CERTS')).toBe(helps);
	});

	test('are only there with HTTPS', async () => {
		const { proxy, origin } = await setUp(website);
		const response = await send(proxy, `https://app.test:${origin.port}/`, { headers: DOCUMENT });
		expect(await response.text()).toContain(
			`app.test:${origin.port} doesn't answer with HTTPS (EPROTO). Does its address start with http://?`,
		);
	});

	test('can be anything on this machine', async () => {
		const { proxy, origin } = await setUp(website, { insecureUpstreams: [] });
		for (const host of ['localhost', '127.0.0.1', 'site.localhost']) {
			const response = await send(proxy, `https://${host}:${origin.securePort}/`, { headers: DOCUMENT });
			expect(await response.text()).toContain('<p>secret');
		}
	});
});

describe('bodies', () => {
	test.each([
		['gzip', zlib.gzipSync],
		['br', zlib.brotliCompressSync],
		['zstd', zlib.zstdCompressSync],
		['deflate', zlib.deflateSync],
	])('compressed with %s are instrumented, or stay as they are', async (coding, compress) => {
		const headers = { 'content-encoding': coding };
		const { proxy, app, origin } = await setUp({
			'/a.js': { headers, body: compress('a()') },
			'/data': { headers, type: 'application/json', body: compress('{}') },
		});
		const accepted = { 'accept-encoding': 'gzip, deflate, br, zstd, dcb' };
		const script = await send(proxy, `${app}/a.js`, { headers: { ...SCRIPT, ...accepted } });
		expect(script.headers['content-encoding']).toBeUndefined();
		expect(await script.text()).toMatch(/a\(\)\n;__ftE\(/);
		expect(origin.requestFor('/a.js')?.headers['accept-encoding']).toBe('gzip, deflate, br, zstd');
		const data = await send(proxy, `${app}/data`, { headers: { ...FETCH, ...accepted } });
		expect(data.headers['content-encoding']).toBe(coding);
		expect(await data.bytes()).toEqual(compress('{}'));
	});

	test('in an unknown coding reach the browser with a warning', async () => {
		const { proxy, app, warnings } = await setUp({ '/a.js': { headers: { 'content-encoding': 'odd' }, body: 'a()' } });
		const response = await send(proxy, `${app}/a.js`, { headers: SCRIPT });
		expect([response.headers['content-encoding'], await response.text()]).toEqual(['odd', 'a()']);
		expect(warnings).toEqual([expect.stringContaining('unknown Content-Encoding odd')]);
	});

	test('that are damaged fail for the browser, too', async () => {
		const body = zlib.gzipSync('a()').fill(0xff, 10, 14);
		const { proxy, app, warnings } = await setUp({ '/a.js': { headers: { 'content-encoding': 'gzip' }, body } });
		await expect(send(proxy, `${app}/a.js`, { headers: SCRIPT })).rejects.toThrow();
		expect(warnings).toHaveLength(1);
	});

	test.each(['identity', 'gzip', 'br', 'zstd'])('of documents arrive as they are sent (%s)', async (coding) => {
		const steps = new PassThrough();
		const { proxy, app } = await setUp({
			'/': (_request, response) => {
				response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': coding });
				response.flushHeaders();
				const compressor = {
					identity: () => new PassThrough(),
					gzip: () => zlib.createGzip(),
					br: () => zlib.createBrotliCompress(),
					zstd: () => zlib.createZstdCompress(),
				}[coding]!();
				compressor.pipe(response);
				steps.on('data', (chunk) => {
					compressor.write(chunk);
					if ('flush' in compressor) compressor.flush();
				});
				steps.on('end', () => compressor.end());
			},
		});
		const response = await send(proxy, `${app}/`, { headers: DOCUMENT });
		let received = '';
		response.body.on('data', (chunk: Buffer) => (received += chunk));
		for (const step of ['<title>1</title>', '<p>2</p>', '<script>three()</script>', '<p>4']) {
			steps.write(step);
			const visible = step.replace(/<\/?script>/g, '');
			await vi.waitFor(() => expect(received).toContain(visible), { interval: 5 });
		}
		steps.end();
	});

	test('stream in both directions at the same time', async () => {
		const { proxy, plain } = await setUp({ '/echo': (request, response) => request.pipe(response) });
		const body = new PassThrough();
		body.write('first');
		const response = await send(proxy, `${plain}/echo`, { method: 'POST', body });
		const chunks = response.body[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
		expect(String((await chunks.next()).value)).toBe('first');
		body.end('second');
		expect(String((await chunks.next()).value)).toBe('second');
	});

	test('of requests arrive complete', async () => {
		const { proxy, app } = await setUp({
			'/hash': async (request, response) => {
				response.end(
					createHash('sha256')
						.update(await buffer(request))
						.digest('hex'),
				);
			},
		});
		const body = Buffer.alloc(5_000_000, 'abcdefg');
		const hash = createHash('sha256').update(body).digest('hex');
		for (const protocol of ['h2', 'http/1.1'] as const) {
			const response = await send(proxy, `${app}/hash`, { method: 'POST', body, protocol });
			expect(await response.text()).toBe(hash);
		}
	});

	test('of large scripts stay as they are, with a warning', async () => {
		const body = Buffer.alloc(33 * 1024 * 1024, ' ');
		const { proxy, app, warnings } = await setUp({ '/a.js': { body } });
		const response = await send(proxy, `${app}/a.js`, { headers: SCRIPT });
		expect((await response.bytes()).equals(body)).toBe(true);
		expect(warnings).toEqual([expect.stringContaining('larger than 32 MB')]);
	});
});

test.each(['h2', 'http/1.1'] as const)('a request ends when the browser leaves (%s)', async (protocol) => {
	const closed = vi.fn();
	const { proxy, app, origin, warnings } = await setUp({
		'/events': (request, response) => {
			response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
			response.on('close', closed);
		},
		'/slow': (_request, response) => void response.on('close', closed),
	});
	const events = await send(proxy, `${app}/events`, { protocol });
	events.abort();
	await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));

	const browser = new AbortController();
	const slow = send(proxy, `${app}/slow`, { protocol, signal: browser.signal });
	await vi.waitFor(() => expect(origin.requestFor('/slow')).toBeDefined());
	browser.abort();
	await expect(slow).rejects.toThrow();
	await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2));
	expect(warnings).toEqual([]);
});

describe('with varied latency', () => {
	/** Much longer than a request takes on a slow computer. */
	const LONG_DELAY = 1500;
	const makeDelaysLong = (): void => void vi.spyOn(Math, 'random').mockReturnValue(LONG_DELAY / 300);
	const website: Website = {
		'/index.html': { type: 'text/html', body: '<p>' },
		'/a.js': { body: 'a()' },
		'/data': { type: 'application/json', body: '{}' },
	};
	afterEach(() => void vi.restoreAllMocks());

	test('only the responses to fetch() and XMLHttpRequest wait', async () => {
		const { proxy, app } = await setUp(website, { varyLatency: true });
		makeDelaysLong();
		const finished: string[] = [];
		const start = performance.now();
		const load = async (path: string, headers: NonNullable<RequestOptions['headers']>): Promise<void> => {
			await (await send(proxy, app + path, { headers })).text();
			finished.push(path);
		};
		await Promise.all([load('/data', FETCH), load('/a.js', SCRIPT).then(() => load('/index.html', DOCUMENT))]);
		expect(finished).toEqual(['/a.js', '/index.html', '/data']);
		expect(performance.now() - start).toBeGreaterThan(LONG_DELAY - 10);
	});

	test('nothing waits without the option', async () => {
		const { proxy, app } = await setUp(website);
		makeDelaysLong();
		const start = performance.now();
		await (await send(proxy, `${app}/data`, { headers: FETCH })).text();
		expect(performance.now() - start).toBeLessThan(LONG_DELAY);
	});

	test('a request can still be canceled', async () => {
		const closed = vi.fn();
		const { proxy, app, origin, warnings } = await setUp(
			{ '/data': (_request, response) => void response.on('close', closed).write('{') },
			{ varyLatency: true },
		);
		makeDelaysLong();
		const browser = new AbortController();
		const data = send(proxy, `${app}/data`, { headers: FETCH, signal: browser.signal });
		await vi.waitFor(() => expect(origin.requestFor('/data')).toBeDefined());
		browser.abort();
		await expect(data).rejects.toThrow();
		await vi.waitFor(() => expect(closed).toHaveBeenCalled());
		expect(warnings).toEqual([]);
	});
});

test('a response that breaks off is broken for the browser, too', async () => {
	const { proxy, app, warnings } = await setUp({
		'/data': (request, response) => {
			response.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 }).write('{');
			setTimeout(() => request.socket.destroy(), 20);
		},
	});
	for (const protocol of ['h2', 'http/1.1'] as const) {
		const response = await send(proxy, `${app}/data`, { protocol, headers: FETCH });
		await expect(response.bytes()).rejects.toThrow();
	}
	expect(warnings.length).toBeLessThanOrEqual(1);
});

describe('caching', () => {
	test('works with entity tags of instrumented bodies', async () => {
		const { proxy, app, origin } = await setUp({
			'/a.js': (request, response) => {
				response.setHeader('etag', '"v1"');
				if (request.headers['if-none-match'] === '"v1"') return response.writeHead(304).end();
				response.setHeader('content-type', 'text/javascript').end('a()');
			},
		});
		const first = await send(proxy, `${app}/a.js`, { headers: SCRIPT });
		const { etag } = first.headers;
		expect(etag).toMatch(/^"v1-ft\w+-script-no-cors"$/);
		expect(await first.text()).toContain('__ftE(');

		const second = await send(proxy, `${app}/a.js`, { headers: { ...SCRIPT, 'if-none-match': etag } });
		expect([second.status, second.headers.etag]).toEqual([304, etag]);

		// The browser has this one from before, without instrumentation.
		const third = await send(proxy, `${app}/a.js`, {
			headers: { ...SCRIPT, 'if-none-match': '"v1"', 'if-modified-since': 'Thu, 24 Dec 2026 00:00:00 GMT' },
		});
		expect(await third.text()).toContain('__ftE(');
		expect(origin.requests.at(-1)?.headers).not.toHaveProperty('if-modified-since');

		// It can also be from an element, and now the application wants to read the file.
		const fetched = await send(proxy, `${app}/a.js`, { headers: { ...FETCH, 'if-none-match': etag } });
		expect([fetched.status, await fetched.text()]).toEqual([200, 'a()']);
	});

	test('keeps bodies apart that are for different uses', async () => {
		const { proxy, app } = await setUp({
			'/a.js': { headers: { vary: 'Origin' }, body: 'a()' },
			'/a.json': { type: 'application/json', body: '{}' },
		});
		const varyOf = async (path: string, headers: OutgoingHttpHeaders): Promise<string | undefined> =>
			(await send(proxy, app + path, { headers })).headers.vary;
		expect(await varyOf('/a.js', SCRIPT)).toBe('Origin, Sec-Fetch-Dest, Sec-Fetch-Mode');
		expect(await varyOf('/a.js', FETCH)).toBe('Origin, Sec-Fetch-Dest, Sec-Fetch-Mode');
		expect(await varyOf('/a.json', FETCH)).toBeUndefined();
	});

	test('keeps the policy of a cached document in line with its nonces', async () => {
		const policy = { 'content-security-policy': "script-src 'nonce-APP'" };
		const { proxy, app } = await setUp({
			'/': (request, response) => {
				response.setHeaders(new Map(Object.entries({ etag: '"v1"', ...policy })));
				if (request.headers['if-none-match']) response.writeHead(304).end();
				else response.setHeader('content-type', 'text/html').end('<head></head>');
			},
		});
		const first = await send(proxy, `${app}/`, { headers: DOCUMENT });
		const nonce = /<script nonce="?([^\s">]+)/.exec(await first.text())?.[1];
		expect(nonce).toHaveLength(22);
		expect(first.headers['content-security-policy']).toContain(`'nonce-${nonce}'`);
		const second = await send(proxy, `${app}/`, {
			headers: { ...DOCUMENT, 'if-none-match': first.headers.etag },
		});
		expect(second.status).toBe(304);
		expect(second.headers['content-security-policy']).toBe(first.headers['content-security-policy']);
	});
});

test.each(['h2', 'http/1.1'] as const)(
	'HEAD requests get the headers of the changed response (%s)',
	async (protocol) => {
		const headers = { etag: '"v1"', 'content-length': '3', 'content-security-policy': "script-src 'nonce-APP'" };
		const { proxy, app } = await setUp({ '/': { headers, body: '<p>' }, '/a.js': { headers, body: 'a()' } });
		for (const [path, kind] of [
			['/', DOCUMENT],
			['/a.js', SCRIPT],
		] as const) {
			const response = await send(proxy, app + path, { method: 'HEAD', protocol, headers: kind });
			expect(response.status).toBe(200);
			expect(response.headers.etag).toMatch(/^"v1-ft/);
			expect(response.headers).not.toHaveProperty('content-length');
			expect(await response.text()).toBe('');
		}
	},
);

test('a service worker sees that a page could not be loaded', async () => {
	const { proxy, app } = await setUp({ '/': (request) => request.socket.destroy() });
	const forwarded = { ...FETCH, 'upgrade-insecure-requests': '1' };
	await expect(send(proxy, `${app}/`, { headers: forwarded })).rejects.toThrow();
	expect((await send(proxy, `${app}/`, { headers: DOCUMENT })).status).toBe(502);
});

test('requests that change something are never sent twice', async () => {
	const { proxy, app, origin } = await setUp({
		'/data': { type: 'application/json', body: '{}' },
		'/order': (request) => request.socket.destroy(),
	});
	await (await send(proxy, `${app}/data`)).text();
	await expect(send(proxy, `${app}/order`, { method: 'POST', headers: FETCH })).rejects.toThrow();
	expect(origin.requests.filter(({ url }) => url === '/order')).toHaveLength(1);
});

test('scripts are always requested completely', async () => {
	const { proxy, app, origin } = await setUp({ '/a.js': { body: 'a()' }, '/video': { type: 'video/mp4', body: 'v' } });
	await send(proxy, `${app}/a.js`, { headers: { ...SCRIPT, range: 'bytes=0-1' } });
	await send(proxy, `${app}/video`, { headers: { 'sec-fetch-dest': 'video', range: 'bytes=0-1' } });
	expect(origin.requestFor('/a.js')?.headers.range).toBeUndefined();
	expect(origin.requestFor('/video')?.headers.range).toBe('bytes=0-1');
});

describe('scripts of a page', () => {
	test('are instrumented as what the page says they are', async () => {
		const script = Buffer.from('a("\xc6")', 'latin1');
		const { proxy, app, instrumented } = await setUp({
			'/': { body: '<script type=module src=/m.js></script><script src=/c.js charset=windows-1251></script>' },
			'/m.js': { body: 'a()' },
			'/dep.js': { body: 'a()' },
			'/c.js': { type: 'text/javascript', body: script },
		});
		await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text();
		const referer = `${app}/`;
		await send(proxy, `${app}/m.js`, { headers: { ...MODULE, referer } });
		await send(proxy, `${app}/dep.js`, { headers: { ...MODULE, referer: `${app}/m.js` } });
		const classic = await send(proxy, `${app}/c.js`, { headers: { ...SCRIPT, referer } });
		expect(instrumented.map(({ kind, source }) => [kind, source])).toEqual([
			['module', 'a()'],
			['module', 'a()'],
			['script', 'a("Ж")'],
		]);
		expect((await classic.bytes()).includes(script)).toBe(true);
	});

	test('must match their integrity attribute', async () => {
		const hash = `sha256-${createHash('sha256').update('a()').digest('base64')}`;
		const { proxy, app, warnings } = await setUp({
			'/': {
				body: `<script src=/good.js integrity="${hash}"></script><script src=/bad.js integrity="${hash}"></script>`,
			},
			'/good.js': { body: 'a()' },
			'/bad.js': { body: 'b()' },
		});
		const page = await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text();
		// The runtime brings the attributes back once the browser has read the elements.
		expect(page).not.toContain('integrity=');
		const headers = { ...SCRIPT, referer: `${app}/` };
		expect(await (await send(proxy, `${app}/good.js`, { headers })).text()).toContain('a()');
		await expect(send(proxy, `${app}/bad.js`, { headers })).rejects.toThrow();
		expect(warnings).toEqual([`${app}/bad.js failed: the script doesn't match its integrity attribute`]);
	});

	describe('that the page adds', () => {
		const hash = `sha256-${createHash('sha256').update('a()').digest('base64')}`;

		/** Opens a page, whose runtime connects when `connectPage()` is called. */
		async function openPage() {
			const { proxy, app, warnings } = await setUp({
				'/': { body: '<p>' },
				'/a.js': { body: 'a()' },
				'/b.js': { body: 'b()' },
			});
			const path = reservedPath(await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text());
			const openAgain = () => send(proxy, `${app}/`, { headers: DOCUMENT });
			const load = (file: string) => send(proxy, `${app}/${file}`, { headers: { ...SCRIPT, referer: `${app}/` } });
			const connectPage = async (onSync: (id: number, webSocket: WebSocket) => void): Promise<void> => {
				const tunnel = await openSecureTunnel(proxy, new URL(app), 'http/1.1');
				const url = `${app.replace('https', 'wss')}${path}/ws?agent=${randomUUID()}&first=0&window`;
				const webSocket = new WebSocket(url, { createConnection: () => tunnel });
				cleanups.push(() => webSocket.terminate());
				webSocket.on('message', (data: Buffer) => {
					const message = JSON.parse(data.toString()) as { type: string; id: number };
					if (message.type === 'sync') onSync(message.id, webSocket);
				});
				await new Promise((resolve, reject) => webSocket.on('open', resolve).on('error', reject));
			};
			return { app, warnings, load, connectPage, openAgain };
		}

		test('wait until the page has said what they must match', async () => {
			const { app, warnings, load, connectPage, openAgain } = await openPage();
			const connect = () =>
				connectPage((id, webSocket) => {
					for (const url of [`${app}/a.js`, `${app}/b.js`]) {
						webSocket.send(`proxy:${JSON.stringify({ type: 'integrity', document: `${app}/`, url, integrity: hash })}`);
					}
					webSocket.send(`proxy:{"type":"synced","id":${id}}`);
				});
			// The page before this one can still be there. It doesn't know anything about the scripts.
			const { promise: oldPageAnswered, resolve: onAnswer } = Promise.withResolvers<void>();
			await connectPage((id, webSocket) => {
				webSocket.send(`proxy:{"type":"synced","id":${id}}`);
				onAnswer();
			});
			await openAgain();
			// The first script can come before the page is connected.
			const wrong = load('b.js').then(
				() => 'loaded',
				() => 'blocked',
			);
			await oldPageAnswered;
			await connect();
			expect(await wrong).toBe('blocked');
			expect(await (await load('a.js')).text()).toContain('a()');
			expect(warnings).toEqual([`${app}/b.js failed: the script doesn't match its integrity attribute`]);
		});

		test('do not wait long for a page that is busy, and only once', async () => {
			const { load, connectPage } = await openPage();
			let syncs = 0;
			await connectPage(() => syncs++);
			expect(await (await load('a.js')).text()).toContain('a()');
			const start = performance.now();
			expect(await (await load('b.js')).text()).toContain('b()');
			expect(performance.now() - start).toBeLessThan(900);
			expect(syncs).toBe(1);
		});
	});

	test('can be excluded', async () => {
		const { proxy, app, instrumented } = await setUp(
			{ '/': { body: '<script>inline()</script>' }, '/vendor.js': { body: 'a()' } },
			{ exclude: (url) => url.includes('vendor') },
		);
		expect(await (await send(proxy, `${app}/vendor.js`, { headers: SCRIPT })).text()).toBe('a()');
		await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text();
		expect(instrumented.map(({ source }) => source)).toEqual(['inline()']);
	});
});

describe('what a script fetches', () => {
	const PAGES = { '/': { body: '<p>fragment<script>inline()</script>' }, '/a.js': { body: 'a()' } };

	test('stays as it is', async () => {
		const { proxy, app, instrumented } = await setUp(PAGES);
		const headers = { ...FETCH, referer: `${app}/page` };
		expect(await (await send(proxy, `${app}/`, { headers })).text()).toBe(PAGES['/'].body);
		expect(await (await send(proxy, `${app}/a.js`, { headers })).text()).toBe('a()');
		expect(instrumented).toEqual([]);
	});

	test('is instrumented when a service worker can have forwarded the request of an element', async () => {
		const { proxy, app, instrumented } = await setUp({ ...PAGES, '/sw.js': { body: 'sw()' } });
		const worker = { 'sec-fetch-dest': 'serviceworker', 'sec-fetch-mode': 'same-origin', 'service-worker': 'script' };
		await (await send(proxy, `${app}/sw.js`, { headers: worker })).text();
		const text = await (await send(proxy, `${app}/`, { headers: { ...FETCH, referer: `${app}/page` } })).text();
		expect(text).not.toContain('__ftConfig');
		expect(text).toMatch(/^<p>fragment<script/);
		expect(instrumented.map(({ source }) => source)).toEqual(['sw()', 'inline()']);
	});
});

test('an Integrity-Policy is removed with a warning', async () => {
	const headers = { 'integrity-policy': 'blocked-destinations=(script)' };
	const { proxy, app, warnings } = await setUp({ '/': { headers, body: '<p>' } });
	const response = await send(proxy, `${app}/`, { headers: DOCUMENT });
	expect(response.headers).not.toHaveProperty('integrity-policy');
	expect(warnings).toEqual([expect.stringContaining('Integrity-Policy')]);
});

test('early hints reach the browser without integrity', async () => {
	const { proxy, app } = await setUp({
		'/': (_request, response) => {
			response.writeEarlyHints({ link: '</a.js>; rel=preload; as=script; integrity="sha256-abc"' });
			response.setHeader('content-type', 'text/html').end('<p>');
		},
	});
	const tunnel = await openSecureTunnel(proxy, new URL(app), 'http/1.1');
	cleanups.push(() => tunnel.destroy());
	let received = '';
	tunnel.on('data', (chunk: Buffer) => (received += chunk));
	tunnel.write('GET / HTTP/1.1\r\nHost: app.test\r\nSec-Fetch-Dest: document\r\nSec-Fetch-Mode: navigate\r\n\r\n');
	await vi.waitFor(() => expect(received).toContain('HTTP/1.1 200 OK'));
	expect(received).toMatch(/^HTTP\/1\.1 103 Early Hints\r\nLink: <\/a\.js>; rel=preload; as=script\r\n/i);
});

describe('WebSockets', () => {
	async function connect(proxyPort: number, url: string, ca: string, options: ClientOptions = {}): Promise<WebSocket> {
		const { hostname, port, protocol } = new URL(url);
		const tunnel =
			protocol === 'wss:'
				? await openSecureTunnel({ port: proxyPort, caCertificate: ca } as never, new URL(url), 'http/1.1')
				: await openTunnel(proxyPort, `${hostname}:${port}`);
		const webSocket = new WebSocket(url, { ...options, createConnection: () => tunnel });
		cleanups.push(() => webSocket.terminate());
		await new Promise((resolve, reject) => webSocket.on('open', resolve).on('error', reject));
		return webSocket;
	}
	const nextMessage = (webSocket: WebSocket) =>
		new Promise((resolve) =>
			webSocket.once('message', (data: Buffer, isBinary) => resolve(isBinary ? data : data.toString())),
		);

	test.each(['wss', 'ws'])('of the application work (%s)', async (scheme) => {
		const { proxy, origin } = await setUp({});
		const port = scheme === 'wss' ? origin.securePort : origin.port;
		const webSocket = await connect(proxy.port, `${scheme}://app.test:${port}/ws`, proxy.caCertificate, {
			headers: { cookie: 'a=1', origin: 'https://app.test' },
		});
		webSocket.send('hello');
		expect(await nextMessage(webSocket)).toBe('echo:hello');
		webSocket.send(Buffer.alloc(300_000, 7));
		expect(await nextMessage(webSocket)).toEqual(Buffer.alloc(300_000, 7));
		expect(origin.requestFor('/ws')?.headers).toMatchObject({ cookie: 'a=1', origin: 'https://app.test' });
	});

	test('that the server refuses are refused for the browser', async () => {
		const { proxy, app } = await setUp({});
		const tunnel = await openSecureTunnel(proxy, new URL(app), 'http/1.1');
		tunnel.write('GET /forbidden HTTP/1.1\r\nHost: app.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
		const answer = (await buffer(tunnel)).toString();
		expect(answer).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
		expect(answer).not.toMatch(/chunked/i);
		expect(answer).toMatch(/\r\n\r\nno$/);
	});

	test('on the reserved path go to the sink', async () => {
		const connections: { received: unknown[]; isClosed: boolean }[] = [];
		const { proxy, app, origin } = await setUp(
			{ '/': { body: '<p>' } },
			{
				sink: {
					connect(sendToRuntime) {
						const connection = { received: [] as unknown[], isClosed: false };
						connections.push(connection);
						return {
							message(data) {
								const isAligned = typeof data === 'string' || data.byteOffset % 4 === 0;
								connection.received.push(typeof data === 'string' ? data : [isAligned, [...data]]);
								if (data === 'hello') sendToRuntime({ type: 'finish' } as never);
							},
							close: () => void (connection.isClosed = true),
						};
					},
					warn: () => {},
				},
			},
		);
		const path = reservedPath(await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text());
		const webSocket = await connect(
			proxy.port,
			`${app.replace('https', 'wss')}${path}/ws?agent=1`,
			proxy.caCertificate,
		);
		const answer = nextMessage(webSocket);
		webSocket.send('hello');
		webSocket.send(Uint8Array.of(1, 2, 3, 4));
		expect(await answer).toBe('{"type":"finish"}');
		await vi.waitFor(() => expect(connections[0]?.received).toEqual(['hello', [true, [1, 2, 3, 4]]]));
		webSocket.close(1000);
		await vi.waitFor(() => expect(connections).toMatchObject([{ isClosed: true }]));
		expect(origin.requests).toHaveLength(1);
	});
});

test('the last frames of a page arrive before the proxy closes', async () => {
	const received: unknown[] = [];
	const sink = {
		connect: () => ({ message: (data: unknown) => received.push(data), close: () => received.push('closed') }),
		warn: () => {},
	};
	const { proxy, app } = await setUp({ '/': { body: '<p>' } }, { sink });
	const path = reservedPath(await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text());
	const body = JSON.stringify({ first: 0, frames: [{ type: 'warning', message: 'last' }, [1, 2]] });
	await send(proxy, `${app}${path}/last?agent=1`, { method: 'POST', body });
	await proxy.close();
	expect(received).toEqual(['{"type":"warning","message":"last"}', Uint8Array.of(1, 0, 0, 0, 2, 0, 0, 0), 'closed']);
});

test('the reserved path serves the runtime and takes warnings', async () => {
	const { proxy, app, warnings, origin } = await setUp({ '/': { body: '<p>' } });
	const path = reservedPath(await (await send(proxy, `${app}/`, { headers: DOCUMENT })).text());
	const runtime = await send(proxy, `${app}${path}/runtime.js`);
	expect(runtime.headers).toMatchObject({
		'content-type': 'text/javascript; charset=utf-8',
		'cache-control': 'no-store',
	});
	expect(await runtime.text()).toContain('__ftConfig');
	expect((await send(proxy, `${app}${path}/warning`, { method: 'POST', body: 'Something' })).status).toBe(204);
	expect(warnings).toEqual(['Something']);
	expect((await send(proxy, `${app}${path}/other`)).status).toBe(404);
	expect(origin.requests).toHaveLength(1);
});

test('the proxy knows whether a browser uses it', async () => {
	const { proxy, app } = await setUp({ '/': { body: '<p>' }, '/data': { body: '{}' } });
	await send(proxy, `${app}/data`, { headers: FETCH });
	expect(proxy.sawDocument()).toBe(false);
	await send(proxy, `${app}/`, { headers: DOCUMENT });
	expect(proxy.sawDocument()).toBe(true);
});

describe('reverse mode', () => {
	async function setUpReverse(website: Website) {
		const origin = await startOrigin(website);
		cleanups.push(() => origin.close());
		const tools = createTestTools();
		const proxy = await startProxy({ ...tools, target: `http://localhost:${origin.port}` }, testUpstream);
		cleanups.push(() => proxy.close());
		return { origin, proxy, ...tools, local: `http://localhost:${proxy.port}` };
	}
	/** `fetch()` doesn't allow the Host header. */
	const get = (port: number, headers: Record<string, string>) =>
		new Promise<IncomingMessage>((resolve, reject) => {
			http.get({ host: '127.0.0.1', port, path: '/', headers }, resolve).on('error', reject);
		});

	test('shows the application at the address of the proxy', async () => {
		const { local, origin, instrumented } = await setUpReverse({
			'/': {
				headers: { 'set-cookie': 'a=1; Domain=localhost; Secure', 'cache-control': 'max-age=60' },
				body: '<script>inline()</script>',
			},
			'/a.js': { body: 'a()' },
		});
		const page = await fetch(`${local}/`, { headers: { 'sec-fetch-dest': 'document', referer: `${local}/x` } });
		expect(await page.text()).toContain('__ftConfig');
		expect(page.headers.getSetCookie()).toEqual(['a=1']);
		expect(page.headers.get('cache-control')).toBe('no-cache');
		await fetch(`${local}/a.js`);
		expect(instrumented.map(({ url }) => url)).toEqual([`${local}/`, `${local}/a.js`]);
		expect(origin.requestFor('/')?.headers).toMatchObject({
			host: `localhost:${origin.port}`,
			referer: `http://localhost:${origin.port}/x`,
		});
	});

	test('keeps redirects local', async () => {
		const { local } = await setUpReverse({
			'/': (request, response) => response.writeHead(302, { location: `http://${request.headers.host}/next` }).end(),
		});
		const response = await fetch(`${local}/`, { redirect: 'manual' });
		expect(response.headers.get('location')).toBe('/next');
	});

	test('connects WebSockets', async () => {
		const { proxy, origin } = await setUpReverse({});
		const webSocket = new WebSocket(`ws://localhost:${proxy.port}/ws`, { origin: `http://localhost:${proxy.port}` });
		cleanups.push(() => webSocket.terminate());
		await new Promise((resolve, reject) => webSocket.on('open', resolve).on('error', reject));
		webSocket.send('hello');
		expect(String(await new Promise((resolve) => webSocket.once('message', resolve)))).toBe('echo:hello');
		expect(origin.requestFor('/ws')?.headers.origin).toBe(`http://localhost:${origin.port}`);
	});

	test('refuses websites that point their own name at this machine', async () => {
		const { proxy, origin } = await setUpReverse({ '/': { body: 'secret' } });
		const response = await get(proxy.port, { host: `attacker.test:${proxy.port}` });
		expect(response.statusCode).toBe(400);
		expect(origin.requests).toHaveLength(0);
	});

	test('is there for every browser, whichever address of localhost it prefers', async () => {
		const { proxy } = await setUpReverse({ '/': { body: 'the application' } });
		for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
			const response = await fetch(`http://${host}:${proxy.port}/`);
			expect(await response.text()).toContain('the application');
		}
	});

	test('needs an origin as the target', async () => {
		for (const target of ['app.test', 'ftp://app.test', 'https://app.test/path']) {
			await expect(startProxy({ ...createTestTools(), target })).rejects.toThrow('The target must be');
		}
	});
});

test('closing the proxy ends its connections', async () => {
	const { proxy, app } = await setUp({
		'/events': (_request, response) => {
			response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
		},
	});
	const response = await send(proxy, `${app}/events`);
	const closed = new Promise((resolve) => response.body.once('close', resolve));
	await proxy.close();
	await closed;
	await expect(fetch(proxy.url)).rejects.toThrow();
});
