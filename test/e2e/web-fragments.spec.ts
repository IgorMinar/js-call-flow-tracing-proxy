/**
 * Compares applications with and without Web Fragments, which runs them in another realm, and changes the DOM APIs around
 * them. They should make the same calls. If they don't, the first finding has to show why.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	compareRecordings,
	readRecording,
	record,
	webFragments,
	type BrowserName,
	type Recording,
} from '../../src/index.ts';
import type { Scenario } from '../../src/record/scenario.ts';
import { startApp, type AppServer } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';
import { startShell } from './web-fragments-app.ts';

const BROWSERS: BrowserName[] = ['chromium', 'firefox', 'webkit'];
const TIMEOUT = 120_000;
const RUNS = 5;

const openMenu: Scenario = async (page) => {
	await page.getByRole('button', { name: 'Reset' }).click();
	await page.getByRole('button', { name: 'Open the menu' }).click();
};
const waitForReact: Scenario = async (page) => {
	await page.getByText('ready 399 true').waitFor();
};

/**
 * In version 0.8.2, `requestAnimationFrame()` does nothing in Firefox, because it doesn't run animation frames in hidden
 * iframes. https://github.com/web-fragments/web-fragments/commit/23a2cf25c532f617b42fa037d28f92bc363bafea fixed it.
 * Remove this when the fix is released.
 */
const hasFrameBug = !process.env['WEB_FRAGMENTS_DIR'];

/** The ways to show an application. `alone` is without Web Fragments. */
type Mode = 'alone' | 'pierced' | 'loaded later';

describe.each(BROWSERS)('With Web Fragments in %s', (browser) => {
	const inFolder = useTemporaryFolder();

	describe.each([
		{ name: 'react', scenario: waitForReact },
		{ name: 'widgets', scenario: openMenu },
	] as const)('the application $name', ({ name, scenario }) => {
		let app: AppServer;
		let alone: Recording[];

		async function recordIn(mode: Mode): Promise<Recording[]> {
			const shell = mode === 'alone' ? app : await startShell(app, { piercing: mode === 'pierced' });
			const out = inFolder(name, mode.replaceAll(' ', '-'));
			try {
				return (await record({ url: shell.url, browser, scenario, runs: RUNS, label: mode, out })).map(readRecording);
			} finally {
				if (shell !== app) await shell.close();
			}
		}

		beforeAll(async () => {
			app = await startApp(name);
			alone = await recordIn('alone');
		}, TIMEOUT);
		afterAll(async () => {
			alone = [];
			await app.close();
		});

		it.each(['pierced', 'loaded later'] as const)(
			'behaves the same when it is %s',
			{ timeout: TIMEOUT },
			async (mode) => {
				const report = compareRecordings(alone, await recordIn(mode), { transparent: webFragments() });
				if (hasFrameBug && browser === 'firefox' && name === 'widgets') {
					const [first, ...others] = report.findings;
					expect(first).toMatchObject({
						kind: 'not-fired',
						a: { name: 'step', location: { url: `${app.url}app.js` } },
					});
					expect(first?.in).toMatchObject({ fn: { name: 'animate > arrow fn 1' } });
					// Without the animation, the application is never finished.
					expect(others).toMatchObject([{ kind: 'missing', a: { name: 'finished' }, consequenceOf: 0 }]);
					return;
				}
				expect(report.findings).toEqual([]);
				expect(report.verdict).toBe('equivalent');
			},
		);
	});
});
