// cspell:ignore voil

/** Compares what applications see in real browsers with and without the proxy. */
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startProxy } from './proxy.ts';
import { ENGINES, launchBrowser, startTunnel, type EngineName, type TestBrowser } from './testing/browsers.ts';
import { startOrigin, type Origin, type Website } from './testing/origin.ts';
import { createPages, createReversePage } from './testing/pages.ts';
import { createTestTools, testUpstream, type TestTools } from './testing/tools.ts';
import type { ProxyHandle } from './types.ts';

declare global {
	interface Window {
		reports: string[] | undefined;
		times: number[];
	}
}

// Generous, because the machine can be busy. It only matters when something fails.
const TIMEOUT = 20_000;
const reportsOf = async (page: Page): Promise<string[]> => {
	// The page can be between two documents.
	const reports = await page.evaluate(() => window.reports).catch(() => undefined);
	return (reports ?? []).toSorted();
};

/** `window script https://app.test:1234/a.js` → `window script /a.js` */
const withoutOrigin = (message: string | Uint8Array): string => String(message).replace(/https?:\/\/[^/]+/, '');

describe.each(Object.keys(ENGINES) as EngineName[])('in %s', (engine) => {
	// The website depends on the port of its server, so it's filled in later.
	const website: Website = {};
	let origin: Origin;
	let tunnel: Awaited<ReturnType<typeof startTunnel>>;
	let tools: TestTools;
	let proxy: ProxyHandle;
	let browser: TestBrowser;
	let app = '';

	beforeAll(async () => {
		origin = await startOrigin(website);
		tunnel = await startTunnel();
		tools = createTestTools();
		proxy = await startProxy(tools, testUpstream);
		browser = await launchBrowser(engine, [origin.caSpkiHash, proxy.caSpkiHash]);
		app = `https://app.test:${origin.securePort}`;
	}, 60_000);

	afterAll(async () => {
		await browser?.close();
		await proxy?.close();
		await tunnel?.close();
		await origin?.close();
	}, 60_000);

	/** Opens a page with a new, empty profile. */
	async function open<T>(server: string, use: (page: Page) => Promise<T>): Promise<T> {
		tools.messages.length = 0;
		tools.warnings.length = 0;
		const context = await browser.browser.newContext({ proxy: { server }, ignoreHTTPSErrors: engine !== 'chromium' });
		try {
			return await use(await context.newPage());
		} finally {
			await context.close();
		}
	}

	function serve(newWebsite: Website): void {
		for (const path of Object.keys(website)) delete website[path];
		Object.assign(website, newWebsite);
	}

	const names = createPages({ app: '', cdn: '' }).map(({ name }) => name);
	test.each(names)('%s', async (name) => {
		const pages = createPages({ app, cdn: app.replace('app', 'cdn') });
		const testPage = pages.find((page) => page.name === name)!;
		serve(testPage.website);

		const load = async (page: Page, message: string): Promise<void> => {
			for (let i = 0; i < (testPage.reload ? 2 : 1); i++) {
				await page.goto(app + testPage.path);
				await expect.poll(() => reportsOf(page), { timeout: TIMEOUT, message }).toEqual(testPage.expected.toSorted());
			}
		};
		await open(tunnel.url, (page) => load(page, 'without the proxy'));
		await open(proxy.url, async (page) => {
			await load(page, 'with the proxy');
			const missing = (): string[] => {
				const ran = tools.messages.map(withoutOrigin);
				return testPage.instrumented.filter((script) => !ran.includes(script));
			};
			await expect.poll(missing, { timeout: TIMEOUT }).toEqual([]);
			// Nothing else may happen afterwards.
			expect(await reportsOf(page)).toEqual(testPage.expected.toSorted());
		});
	});

	test('documents stream', async () => {
		const steps = 4;
		let continueWith: (step: number) => void = () => {};
		serve({
			'/': (_request, response) => {
				response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				response.write('<!doctype html><title>Stream</title><script>window.reports = []</script>');
				continueWith = (step) => {
					// The browser only asks for the next step when it has run this one.
					response.write(`<script>reports.push('${step}'); fetch('/ran?${step}')</script>`);
					if (step === steps) response.end();
				};
				continueWith(1);
			},
			'/ran': (request, response) => {
				response.end();
				const step = Number(request.url?.split('?')[1]);
				if (step < steps) continueWith(step + 1);
			},
		});
		await open(proxy.url, async (page) => {
			await page.goto(app, { waitUntil: 'commit' });
			await expect.poll(() => reportsOf(page), { timeout: TIMEOUT }).toEqual(['1', '2', '3', '4']);
		});
	});

	test('malformed documents become the same elements', async () => {
		const documents = [
			'\n text <b>x</b>',
			' <!-- c --> <!doctype html> </>\n</p><head class="x"><title>x</title>',
			'<!doctype html></br><p>x',
			'<!doctype html>\n<p>a<p><a href="x',
			'<!-- a comment <p>without an end',
			'<!doctype html',
			'<my-voil\xc3\xa0 onclick="a()" id=x>',
			'<p onclick="a(\'\xe9\xc2\x80\')">\xe9</p><iframe srcdoc="<p>\xe9"></iframe>',
			'<meta charset=euc-kr><p onclick="a(\'\x8c\x63\')">\x8c\x63</p><iframe srcdoc="<p>\xc7\xd1"></iframe>',
		];
		serve(
			Object.fromEntries(
				documents.map((text, i) => [`/${i}`, { type: 'text/html', body: Buffer.from(text, 'latin1') }]),
			),
		);
		const read = (server: string): Promise<string[]> =>
			open(server, async (page) => {
				const results: string[] = [];
				for (const path of documents.keys()) {
					await page.goto(`${app}/${path}`);
					results.push(
						await page.evaluate(() => {
							const frame = document.querySelector('iframe');
							const inner = frame?.contentDocument?.documentElement.outerHTML;
							frame?.remove();
							return [document.compatMode, document.documentElement.outerHTML, inner].join(' ');
						}),
					);
				}
				return results;
			});
		const original = await read(tunnel.url);
		const isAdded = /(<script nonce[^]*?<\/script>)| __ft=""|;?__ftE\([^)]*\);/g;
		expect((await read(proxy.url)).map((result) => result.replace(isAdded, ''))).toEqual(original);
	});

	test("a service worker can't answer the requests of the tool", async () => {
		serve({
			'/': { body: '<script>navigator.serviceWorker.register("/sw.js")</script>' },
			'/sw.js': {
				body: `addEventListener('install', () => skipWaiting());
					addEventListener('activate', (event) => event.waitUntil(clients.claim()));
					addEventListener('fetch', (event) => event.respondWith(new Response('from the worker')));`,
			},
		});
		await open(proxy.url, async (page) => {
			await page.goto(app);
			await page.waitForFunction(() => navigator.serviceWorker.controller);
			const texts = await page.evaluate(async () => {
				const { reservedPath } = window as unknown as { reservedPath: string };
				const urls = ['/anything', `${reservedPath}/runtime.js`];
				return Promise.all(urls.map(async (url) => (await fetch(url)).text()));
			});
			expect(texts).toEqual(['from the worker', expect.stringContaining('__ftConfig')]);
		});
	});

	test('reverse mode needs no settings', async () => {
		const testPage = createReversePage();
		serve(testPage.website);
		const reverseTools = createTestTools();
		const target = `http://localhost:${origin.port}`;
		const reverseProxy = await startProxy({ ...reverseTools, target });
		const context = await browser.browser.newContext();
		try {
			const visits = [
				// Browsers refuse the cookie for app.test, because the application isn't at its own address.
				[target, 'plain=1'],
				[`http://localhost:${reverseProxy.port}`, 'domain=1; plain=1'],
			] as const;
			const ran = (): string[] => reverseTools.messages.map(withoutOrigin);
			for (const [server, cookies] of visits) {
				const page = await context.newPage();
				await page.goto(server + testPage.path);
				await expect
					.poll(() => reportsOf(page), { timeout: TIMEOUT })
					.toEqual([...testPage.expected, `cookies: ${cookies}`].toSorted());
				if (server !== target) {
					// A worker that reports to the page can still have to tell it to the proxy.
					await expect.poll(ran, { timeout: TIMEOUT }).toEqual(expect.arrayContaining(testPage.instrumented));
				}
				await page.close();
				await context.clearCookies();
			}
			expect(reverseTools.warnings).toEqual([]);
		} finally {
			await context.close();
			await reverseProxy.close();
		}
	});
});
