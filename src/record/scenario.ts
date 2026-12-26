/** What happens in the browser during a recording. */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { Page } from 'playwright-core';
import type { NetworkActivity } from '../proxy/types.ts';

/**
 * Uses the application. The page has already loaded it, and is quiet. When the promise resolves, the recording goes on
 * until the page is quiet again.
 *
 * ```ts
 * const buySomething: Scenario = async (page) => {
 * 	await page.getByRole('button', { name: 'Add to cart' }).click();
 * };
 * ```
 */
export type Scenario = (page: Page) => Promise<void> | void;

/** The application is quiet when nothing happened for this long. */
const QUIET_TIME = 500;
/** Some applications are never quiet, for example because of an animation. */
const MAX_WAIT = 10_000;
/** A request that takes longer is probably meant to stay open, such as long polling. */
const MAX_REQUEST_TIME = 5000;
const POLL_INTERVAL = 50;

/** Loads a scenario from a JavaScript or TypeScript module, which has it as its default export. */
export async function loadScenario(file: string): Promise<Scenario> {
	const resolved = path.resolve(file);
	if (!existsSync(resolved)) throw new Error(`The scenario ${file} doesn't exist`);
	const module = (await import(pathToFileURL(resolved).href).catch((error: unknown) => {
		throw new Error(`Can't load the scenario ${file}`, { cause: error });
	})) as { default?: unknown };
	if (typeof module.default !== 'function') {
		throw new Error(
			`The scenario ${file} needs a function as its default export: export default async (page) => { … }`,
		);
	}
	return module.default as Scenario;
}

/**
 * Says in one line why a scenario failed, and in which line of it. For example `page.click: Timeout 30000ms exceeded:
 * waiting for locator('#open') (checkout.ts:3:14)`.
 */
export function describeScenarioError(error: unknown): string {
	if (!(error instanceof Error)) return `It threw ${String(error)}`;
	const [message = '', log = ''] = stripVTControlCharacters(error.message).split(/\n\s*Call log:\s*/);
	// The first step says what Playwright was looking for, and the others how often it did that.
	const [step = ''] = log.split('\n');
	const summary = message
		.trim()
		.replace(/\.$/, '')
		.replaceAll(/\s*\n\s*/g, ' ');
	return [summary, step.replace(/^\s*-\s*/, '').trim()].filter(Boolean).join(': ') + placeOf(error);
}

/** The place in the user's own code. Playwright's comes before it in the stack, and this tool's after it. */
function placeOf({ stack = '' }: Error): string {
	for (const [, file = '', position = ''] of stack.matchAll(
		/^\s+at .*?\(?(file:\/\/[^\s()]+|\/[^()]+?):(\d+:\d+)\)?$/gm,
	)) {
		if (file.includes('/node_modules/')) continue;
		return ` (${path.basename(file.startsWith('file:') ? fileURLToPath(file) : file)}:${position})`;
	}
	return '';
}

/** Waits until an application has nothing more to do. */
export class QuietDetector {
	readonly #network: NetworkActivity;
	readonly #getIdleTime: () => number;

	/**
	 * It asks the proxy about requests instead of the browser. For Chromium, a request isn't finished as long as the
	 * application doesn't read the response, which it may never do.
	 *
	 * @param getIdleTime Returns how long ago the last function ran, in ms.
	 */
	constructor(network: NetworkActivity, getIdleTime: () => number) {
		this.#network = network;
		this.#getIdleTime = getIdleTime;
	}

	/** Returns false if the application was still busy at the end, which is after ten seconds by default. */
	async wait(maxWait: number = MAX_WAIT): Promise<boolean> {
		const start = performance.now();
		while (performance.now() - start < maxWait) {
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
			const now = performance.now();
			const isWaiting = [...this.#network.openSince].some((startTime) => now - startTime < MAX_REQUEST_TIME);
			const quietSince = Math.max(start, this.#network.lastEnd, now - this.#getIdleTime());
			if (!isWaiting && now - quietSince >= QUIET_TIME) return true;
		}
		return false;
	}
}
