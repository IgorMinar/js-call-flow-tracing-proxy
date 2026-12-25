import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe } from 'vitest';
import { bundleRuntime } from '../bundle.ts';
import { startSite, type RecordedAgent, type Site, type SiteOptions } from './site.ts';

/**
 * Firefox on macOS only starts when it can write to the user's home folder, or to this one instead. The folder is
 * reused and stays, because macOS protects what it creates in there against deletion.
 */
const FIREFOX_HOME = path.join(tmpdir(), 'runtime-spec-firefox-home');

/**
 * Chromium waits up to 10 seconds for its own processes when it exits, which happens on a busy machine, even with an
 * empty page. That's also Vitest's default limit for hooks.
 */
const BROWSER_EXIT_TIMEOUT = 30_000;

/** A page that runs with the runtime. */
export interface OpenPage {
	page: Page;
	site: Site;
	/** Uncaught errors, and the errors that the browser wrote to the console. */
	problems: string[];
	/**
	 * Waits until the page sets `document.documentElement.dataset.done`, and returns what it recorded. The arguments of
	 * `page.evaluate()` would be part of the recording, so tests should use this instead.
	 */
	finish: () => Promise<RecordedAgent>;
}

/** Opens `/index.html` of a new site. */
export type Open = (options: Omit<SiteOptions, 'runtimeCode'>, startPath?: string) => Promise<OpenPage>;

/** Defines a group of tests that run with the bundled runtime in all three browsers. */
export function describeInBrowsers(title: string, define: (open: Open, browserName: string) => void): void {
	describe.each([
		['chromium', chromium],
		['firefox', firefox],
		['webkit', webkit],
	])(`${title} in %s`, (browserName, browserType) => {
		let runtimeCode: string;
		let browser: Browser;
		const opened: { page: Page; site: Site }[] = [];

		beforeAll(async () => {
			await mkdir(FIREFOX_HOME, { recursive: true });
			runtimeCode = await bundleRuntime();
			browser = await browserType.launch({ env: { ...process.env, CFFIXED_USER_HOME: FIREFOX_HOME } });
		});

		afterEach(async () => {
			for (const { page, site } of opened.splice(0)) {
				await page.close();
				await site.close();
			}
		});

		afterAll(async () => {
			await browser?.close();
		}, BROWSER_EXIT_TIMEOUT);

		const open: Open = async (options, startPath = '/index.html') => {
			const site = await startSite({ ...options, runtimeCode });
			const page = await browser.newPage();
			opened.push({ page, site });
			const problems: string[] = [];
			page.on('pageerror', (error) => problems.push(error.message));
			page.on('console', (message) => {
				if (message.type() === 'error') problems.push(message.text());
			});
			await page.goto(site.url + startPath);
			return {
				page,
				site,
				problems,
				async finish() {
					await page.locator('html[data-done]').waitFor({ state: 'attached', timeout: 10_000 });
					await site.until(() => site.agents.length > 0, 'the first connection');
					await site.agents[0]!.flush();
					return site.agents[0]!;
				},
			};
		};
		define(open, browserName);
	});
}

/** A page with one classic script. */
export function pageWith(script: string, body = ''): Record<string, string> {
	return { '/index.html': `<!doctype html><body>${body}<script>${script}</script></body>` };
}
