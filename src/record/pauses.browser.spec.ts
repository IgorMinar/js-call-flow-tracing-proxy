import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { withPauses } from './pauses.ts';

it('waits before each step, and between moving the mouse and clicking, in chromium', async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.setContent(`<button>Go</button><input><iframe srcdoc="<button>Inside</button>"></iframe>`);
		await page.evaluate(`
			globalThis.steps = [];
			globalThis.note = (step) => steps.push(step);
			document.querySelector('button').onmouseover = () => note('over');
			document.querySelector('button').onclick = () => note('click');
			document.querySelector('input').oninput = () => note('input');
		`);
		const pause = (): Promise<unknown> => page.evaluate(`note('pause')`);
		await withPauses(async (page) => {
			await page.getByRole('button').click();
			await page.fill('input', 'x');
			await page.frameLocator('iframe').getByRole('button').click();
			await page.evaluate(`document.body.append(Object.assign(document.createElement('iframe'), { id: 'new' }))`);
			await expect(page.frameLocator('#new').locator('a').click({ timeout: 100 })).rejects.toThrow('Timeout 100ms');
		}, pause)(page);
		expect(await page.evaluate('steps')).toEqual(
			'pause over pause click pause input pause pause pause pause'.split(' '),
		);
	} finally {
		await browser.close();
	}
});
