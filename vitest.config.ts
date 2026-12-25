import { defineConfig, type ViteUserConfig } from 'vitest/config';

const BROWSER_SPECS = 'src/**/*.browser.spec.ts';
const testTimeout = 30_000;
/** When other programs need all processors, Chromium takes up to 12 seconds to close, and hooks only have 10 by default. */
const hookTimeout = testTimeout;
/** CI runs the tests of each browser in a job of its own, and finds them by their titles. */
const setupFiles = ['test/browser-in-title.ts'];

const config: ViteUserConfig = defineConfig({
	test: {
		projects: [
			{ test: { name: 'unit', include: ['src/**/*.spec.ts'], exclude: [BROWSER_SPECS], testTimeout } },
			/** The parts that run in the page, in all browsers. */
			{ test: { name: 'browser', include: [BROWSER_SPECS], setupFiles, testTimeout, hookTimeout } },
			/** The whole tool, in all browsers. */
			{ test: { name: 'e2e', include: ['test/e2e/**/*.spec.ts'], setupFiles, testTimeout, hookTimeout } },
		],
	},
});

export default config;
