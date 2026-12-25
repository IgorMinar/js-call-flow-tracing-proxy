import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeScenarioError, loadScenario, QuietDetector } from './scenario.ts';

describe('loadScenario()', () => {
	let folder: string;
	beforeEach(() => {
		folder = mkdtempSync(path.join(tmpdir(), 'scenario-'));
	});
	afterEach(() => {
		rmSync(folder, { recursive: true, force: true });
	});

	it('loads JavaScript and TypeScript', async () => {
		writeFileSync(path.join(folder, 'a.mjs'), 'export default async (page) => page.click("a")');
		writeFileSync(path.join(folder, 'b.mts'), 'export default (page: { url(): string }): string => page.url()');
		for (const file of ['a.mjs', 'b.mts']) expect(await loadScenario(path.join(folder, file))).toBeTypeOf('function');
	});

	it('explains what is missing', async () => {
		const file = path.join(folder, 'a.mjs');
		await expect(loadScenario(file)).rejects.toThrow(`The scenario ${file} doesn't exist`);
		writeFileSync(file, 'export const run = () => {}');
		await expect(loadScenario(file)).rejects.toThrow('needs a function as its default export');
		const broken = path.join(folder, 'broken.mjs');
		writeFileSync(broken, 'export default (');
		await expect(loadScenario(broken)).rejects.toMatchObject({
			message: `Can't load the scenario ${broken}`,
			cause: expect.any(Error),
		});
	});
});

describe('describeScenarioError()', () => {
	it('says what Playwright waited for, and where', () => {
		const error = new Error(
			"page.click: Timeout 30000ms exceeded.\nCall log:\n\u001B[2m  - waiting for locator('#open')\u001B[22m\n  - and more\n",
		);
		error.stack = `${error.message}
    at Page.click (/app/node_modules/playwright-core/lib/client/page.js:1:2)
    at default (file:///app/tests/check%20out.ts:3:14)
    at recordInBrowser (/app/node_modules/this-tool/dist/record.js:4:5)`;
		expect(describeScenarioError(error)).toBe(
			"page.click: Timeout 30000ms exceeded: waiting for locator('#open') (check out.ts:3:14)",
		);
	});

	it('works for everything that can be thrown', () => {
		const error = new Error('It should be 2,\n  but it is 3.');
		error.stack = '';
		expect(describeScenarioError(error)).toBe('It should be 2, but it is 3');
		expect(describeScenarioError('nothing')).toBe('It threw nothing');
	});
});

describe('QuietDetector', () => {
	let openSince: number[];
	let lastEnd: number;
	let lastActivity: number;
	let quiet: QuietDetector;

	beforeEach(() => {
		vi.useFakeTimers();
		lastActivity = lastEnd = performance.now();
		openSince = [];
		const network = {
			get openSince() {
				return openSince;
			},
			get lastEnd() {
				return lastEnd;
			},
		};
		quiet = new QuietDetector(network, () => performance.now() - lastActivity);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Returns how long it waited, in ms, and whether the application was quiet then. */
	async function wait(): Promise<{ time: number; isQuiet: boolean }> {
		const start = performance.now();
		const result = quiet.wait().then((isQuiet) => ({ time: performance.now() - start, isQuiet }));
		await vi.advanceTimersByTimeAsync(20_000);
		return result;
	}

	it('waits until nothing happened for half a second', async () => {
		setTimeout(() => (lastActivity = performance.now()), 300);
		expect(await wait()).toEqual({ time: 800, isQuiet: true });
	});

	it('waits for requests, and for what the application does with the response', async () => {
		openSince = [performance.now()];
		setTimeout(() => {
			openSince = [];
			lastEnd = performance.now();
		}, 2000);
		setTimeout(() => (lastActivity = performance.now()), 2100);
		expect(await wait()).toEqual({ time: 2600, isQuiet: true });
	});

	it('does not wait for requests that stay open', async () => {
		openSince = [performance.now()];
		expect(await wait()).toEqual({ time: 5000, isQuiet: true });
	});

	it('gives up on an application that is never quiet', async () => {
		const interval = setInterval(() => (lastActivity = performance.now()), 100);
		expect(await wait()).toEqual({ time: 10_000, isQuiet: false });
		clearInterval(interval);
	});
});
