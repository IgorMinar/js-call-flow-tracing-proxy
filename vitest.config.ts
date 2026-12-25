import { defineConfig, type ViteUserConfig } from 'vitest/config';

const BROWSER_SPECS = 'src/**/*.browser.spec.ts';
const testTimeout = 30_000;
/** CI runs the tests of each browser in a job of its own, and finds them by their titles. */
const setupFiles = ['test/browser-in-title.ts'];

const config: ViteUserConfig = defineConfig({
	test: {
		projects: [
			{ test: { name: 'unit', include: ['src/**/*.spec.ts'], exclude: [BROWSER_SPECS], testTimeout } },
			/** The parts that run in the page, in all browsers. */
			{ test: { name: 'browser', include: [BROWSER_SPECS], setupFiles, testTimeout } },
			/** The whole tool, in all browsers. */
			{ test: { name: 'e2e', include: ['test/e2e/**/*.spec.ts'], setupFiles, testTimeout } },
		],
	},
});

export default config;
