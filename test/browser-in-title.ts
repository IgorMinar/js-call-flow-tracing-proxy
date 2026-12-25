import { beforeEach } from 'vitest';

/** Without a browser in its title, no job in CI would run the test, and nobody would notice. */
beforeEach(({ task }) => {
	if (!/\bin (chromium|firefox|webkit)\b/.test(task.fullTestName)) {
		throw new Error('The title of this test has to say which browser it needs, for example "in firefox".');
	}
});
