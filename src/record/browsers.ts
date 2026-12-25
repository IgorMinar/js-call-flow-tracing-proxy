/** Starts browsers with a temporary profile, so that a recording neither sees nor changes the user's own. */

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, firefox, webkit, type BrowserContext, type BrowserType, type LaunchOptions } from 'playwright-core';
import type { ProxyCredentials, ProxyHandle } from '../proxy/types.ts';

/** `chrome` is Google Chrome as installed on this computer. The others are Playwright's own builds. */
export type BrowserName = 'chromium' | 'firefox' | 'webkit' | 'chrome';

const BROWSER_TYPES: Record<BrowserName, { type: BrowserType; channel?: string }> = {
	chromium: { type: chromium },
	firefox: { type: firefox },
	webkit: { type: webkit },
	chrome: { type: chromium, channel: 'chrome' },
};

export const BROWSER_NAMES: readonly BrowserName[] = Object.keys(BROWSER_TYPES) as BrowserName[];

export interface RunningBrowser {
	/** A new, empty context. */
	context: BrowserContext;
	/** Name and version. */
	description: string;
	/** Rejects when the browser closes on its own, or when one of its pages crashes. Never resolves. */
	failure: Promise<never>;
	/** Can be called several times. */
	close: () => Promise<void>;
}

export interface BrowserOptions {
	name: BrowserName;
	/** Sends all requests through this proxy, and accepts its certificates. */
	proxy?: Pick<ProxyHandle, 'url' | 'caSpkiHash' | 'credentials'>;
}

/**
 * Starts a browser without a window.
 *
 * ```ts
 * const browser = await startBrowser({ name: 'firefox', proxy });
 * const page = await browser.context.newPage();
 * await browser.close();
 * ```
 */
export async function startBrowser({ name, proxy }: BrowserOptions): Promise<RunningBrowser> {
	const { type, channel } = BROWSER_TYPES[name];
	const isChromium = type === chromium;
	const home = name === 'firefox' ? await createFirefoxHome() : undefined;
	try {
		const browser = await launch(type, name, {
			...(channel && { channel }),
			...(home && { env: { ...process.env, ...home.env } }),
			// Chromium gets the credentials in another way, see `logIn()`.
			...(proxy && { proxy: { server: proxy.url, ...(!isChromium && proxy.credentials) } }),
			// These are for `RecordingOptions.signal`, so that nothing unfinished stays behind.
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
			// Only trusts this one certificate authority. With `ignoreHTTPSErrors`, Chromium behaves differently in places.
			...(proxy && isChromium && { args: [`--ignore-certificate-errors-spki-list=${proxy.caSpkiHash}`] }),
		});
		let closed: Promise<void> | undefined;
		const close = (): Promise<void> => (closed ??= browser.close().finally(() => home?.remove()));
		try {
			// The proxy checks the certificates of the servers.
			const context = await browser.newContext({ ignoreHTTPSErrors: proxy !== undefined && !isChromium });
			if (proxy?.credentials && isChromium) await logIn(context, proxy.url, proxy.credentials);
			const failure = new Promise<never>((_resolve, reject) => {
				browser.once('disconnected', () => {
					if (!closed) reject(new Error('The browser closed before the recording ended'));
				});
				context.on('page', (page) => {
					page.once('crash', () => reject(new Error(`The page crashed: ${page.url()}`)));
				});
			});
			// Not everyone has to wait for it.
			failure.catch(() => {});
			return { context, description: `${name} ${browser.version()}`, failure, close };
		} catch (error) {
			await close();
			throw error;
		}
	} catch (error) {
		await home?.remove();
		throw error;
	}
}

/**
 * Tells Chromium the password of the proxy, which it then remembers. Playwright could do that, too. But it would hold up
 * every request to wait for the proxy's question, and turn off the browser's cache for that.
 */
async function logIn(context: BrowserContext, proxyUrl: string, credentials: ProxyCredentials): Promise<void> {
	const page = await context.newPage();
	const session = await context.newCDPSession(page);
	session.on('Fetch.requestPaused', ({ requestId }) => {
		session.send('Fetch.continueRequest', { requestId }).catch(() => {});
	});
	session.on('Fetch.authRequired', ({ requestId }) => {
		const authChallengeResponse = { response: 'ProvideCredentials' as const, ...credentials };
		session.send('Fetch.continueWithAuth', { requestId, authChallengeResponse }).catch(() => {});
	});
	await session.send('Fetch.enable', { handleAuthRequests: true });
	// The proxy answers requests for its own address itself.
	await page.goto(proxyUrl);
	await page.close();
}

async function launch(type: BrowserType, name: BrowserName, options: LaunchOptions) {
	try {
		return await type.launch(options);
	} catch (error) {
		const [message = ''] = (error as Error).message.split('\n');
		if (!/Executable doesn't exist|is not found at/.test(message)) throw error;
		const advice =
			name === 'chrome' ? 'Install Google Chrome, or use another browser.' : `Install it with: ${installCommand(name)}`;
		// The other lines are Playwright's own advice, which only works in a project that has Playwright.
		throw new Error(`${name} isn't installed. ${advice}`, { cause: message });
	}
}

/**
 * Each version of Playwright needs its own build of a browser. `npx playwright-core` would get another version, unless
 * the package manager happens to put this one where npx finds it. So it's the path of the one that is used here.
 */
function installCommand(name: BrowserName): string {
	const manifest = createRequire(import.meta.url).resolve('playwright-core/package.json');
	const cli = path.relative('', path.join(path.dirname(manifest), 'cli.js'));
	return `node ${/\s/.test(cli) ? `"${cli}"` : cli} install ${name}`;
}

/**
 * On macOS, Firefox writes to the user's Library folder in spite of the temporary profile, and it doesn't start when it
 * can't. So it gets a home folder of its own.
 */
export async function createFirefoxHome(): Promise<
	{ env: Record<string, string>; remove(): Promise<void> } | undefined
> {
	if (process.platform !== 'darwin') return undefined;
	const home = await mkdtemp(path.join(tmpdir(), 'firefox-home-'));
	return {
		env: { HOME: home, CFFIXED_USER_HOME: home },
		async remove() {
			// macOS protects the folders that it creates in a home folder from being deleted.
			await promisify(execFile)('chmod', ['-RN', home]);
			await rm(home, { recursive: true, force: true, maxRetries: 5 });
		},
	};
}
