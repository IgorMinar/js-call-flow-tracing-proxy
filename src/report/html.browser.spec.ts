import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DiffReport, Finding } from '../diff/types.ts';
import { formatHtml, type HtmlReportOptions, type TreeLine } from './html.ts';
import { enrichReport } from './source-maps.ts';
import { divergedReport, equivalentReport, inconclusiveReport, SHOP, shopTrees } from './test-fixtures.ts';

const DESKTOP = { width: 1200, height: 900 };
const PHONE = { width: 390, height: 844 };
const recordings = [SHOP];

/**
 * Firefox on macOS only starts when it can write to the user's home folder, or to this one instead. The folder is
 * reused and stays, because macOS protects what it creates in there against deletion.
 */
const FIREFOX_HOME = path.join(tmpdir(), 'execution-report-firefox-home');

describe.each([
	['chromium', chromium],
	['firefox', firefox],
	['webkit', webkit],
])('the HTML report in %s', (_name, browserType) => {
	let folder: string;
	let browser: Browser;
	let page: Page | undefined;
	/** Errors, blocked content and requests. There must never be any. */
	let problems: string[];

	beforeAll(async () => {
		folder = await mkdtemp(path.join(tmpdir(), 'report-'));
		await mkdir(FIREFOX_HOME, { recursive: true });
		browser = await browserType.launch({ env: { ...process.env, CFFIXED_USER_HOME: FIREFOX_HOME } });
	});

	afterEach(async () => {
		await page?.close();
		page = undefined;
	});

	afterAll(async () => {
		await browser?.close();
		await rm(folder, { recursive: true, force: true });
	});

	async function open(
		report: DiffReport,
		options: HtmlReportOptions = { recordings, trees: shopTrees() },
		viewport: { width: number; height: number } = DESKTOP,
		colorScheme: 'light' | 'dark' = 'light',
	): Promise<Page> {
		const file = path.join(folder, 'report.html');
		await writeFile(file, formatHtml(enrichReport(report, recordings), options));
		const url = pathToFileURL(file).href;

		page = await browser.newPage({ viewport, colorScheme });
		problems = [];
		page.on('pageerror', (error) => problems.push(error.message));
		page.on('console', (message) => problems.push(message.text()));
		page.on('dialog', (dialog) => {
			problems.push(`dialog: ${dialog.message()}`);
			void dialog.dismiss();
		});
		page.on('request', (request) => {
			if (!request.url().startsWith(url)) problems.push(`request: ${request.url()}`);
		});
		await page.goto(url);
		return page;
	}

	const headings = (page: Page): Promise<string[]> => page.locator('h1, h2').allInnerTexts();

	it('shows the verdict first, and then the findings', async () => {
		const page = await open(divergedReport());
		expect(await page.title()).toBe(
			'A and B diverge in Cart#render: A calls renderInDocument, but B calls renderInShadow.',
		);
		expect(await headings(page)).toEqual([
			'A and B diverge in Cart#render: A calls renderInDocument, but B calls renderInShadow.',
			'A without-web-fragments',
			'B with-web-fragments',
			'First difference',
			'Calls around the first difference',
			'Other differences (10)',
			'Different order (2)',
			'Different number of repeats (2)',
			'Ignored (2)',
			"Code that wasn't compared",
			'Notes',
			'Source files',
		]);
		expect(await page.locator('#finding-1 .side p:first-of-type').allInnerTexts()).toEqual([
			'Calls renderInDocument src/cart.ts:33:1',
			'Calls renderInShadow src/cart.ts:37:1',
		]);
		expect(await page.locator('#finding-1 .source mark').allInnerTexts()).toEqual([
			'renderInShadow',
			'renderInDocument',
		]);
		expect(await page.locator('#finding-1 .path li').allInnerTexts()).toEqual([
			'the script /assets/app.js',
			'Cart#load src/cart.ts:12:8',
			'Cart#render src/cart.ts:22:2',
		]);
		expect(await page.locator('#repeats li').allInnerTexts()).toEqual([
			'pollStock calls updateStock 3 times in A, and 30 to 32 times in B',
			'The page calls onRefresh once in A, and 2 times in B',
		]);
		expect(problems).toEqual([]);
	});

	it('copies a finding as an issue, or shows the text if the browser has no clipboard', async () => {
		const page = await open(divergedReport());
		const setClipboard = (clipboard: string): Promise<unknown> =>
			page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: ${clipboard} })`);
		const issue = page.locator('#finding-1 .issue');
		await setClipboard('{ writeText: async (text) => { document.title = text.slice(0, 20); } }');
		await issue.getByRole('button').click();
		await issue.getByText('Copied as Markdown.').waitFor();
		expect(await page.title()).toBe('# In `Cart#render`,');
		await setClipboard('undefined');
		await issue.getByRole('button').click();
		expect(await issue.getByRole('textbox').inputValue()).toContain('\n## Environment\n');
		expect(problems).toEqual([]);
	});

	it('gives the place of a function only for the version that has it there', async () => {
		const page = await open(divergedReport());
		await page.locator('#finding-3 summary').click();
		await page.locator('#finding-3 .body').waitFor();
		expect(await page.locator('#finding-3 .side p:first-of-type').allInnerTexts()).toEqual([
			'Calls trackView src/analytics.ts:3:8',
			"Doesn't call trackView",
		]);
		expect(await page.locator('#finding-3 .side.b a').count()).toBe(0);
		expect(problems).toEqual([]);
	});

	it('says which version the code is from, and whether the other one has the same', async () => {
		const page = await open(divergedReport());
		expect(await page.locator('#finding-1 figcaption').innerText()).toMatch(/^A src\/cart\.ts/);
		expect(await page.locator('#finding-1').getByText("isn't the same").count()).toBe(0);
		await page.locator('#finding-4 summary').click();
		expect(await page.locator('#finding-4 figcaption').innerText()).toMatch(/^B shop\.example/);
		await page
			.locator('#finding-4')
			.getByText("The code of this function isn't the same in A: onReady shop.example/ (inline script):17:47")
			.waitFor();
		expect(problems).toEqual([]);
	});

	it('is short when nothing differs, and explains when there is no clear answer', async () => {
		let page = await open(equivalentReport(), {});
		expect(await headings(page)).toEqual([
			'A and B made the same calls.',
			'A without-web-fragments',
			'B with-web-fragments',
		]);
		await page.close();
		const unclear = inconclusiveReport();
		page = await open({ ...unclear, notes: [...unclear.notes, 'Something else.'] }, {});
		// The first reason is in the headline, and isn't repeated below it.
		expect(await page.locator('h1').innerText()).toContain('There is only one recording of A.');
		expect((await page.locator('body').innerText()).match(/only one recording of A/g)).toHaveLength(1);
		expect(await page.locator('header').innerText()).toContain('Something else.');
		expect(problems).toEqual([]);
	});

	it.each([
		['a desktop', DESKTOP, 'light'],
		['a phone', PHONE, 'dark'],
	] as const)('fits on the screen of %s, with readable colors', async (_screen, viewport, colorScheme) => {
		const page = await open(divergedReport(), undefined, viewport, colorScheme);
		for (const summary of await page.locator('summary').all()) await summary.click();
		for (const fontSize of ['100%', '130%']) {
			const overflow = await page.evaluate((size) => {
				document.documentElement.style.fontSize = size;
				return document.documentElement.scrollWidth - innerWidth;
			}, fontSize);
			expect(overflow, `with a font size of ${fontSize}`).toBeLessThanOrEqual(0);
		}
		expect(await page.evaluate(lowContrastTexts)).toEqual([]);
		expect(problems).toEqual([]);
	});

	it('shows hostile names and code as text', async () => {
		const hostile = `</script><img src=x onerror="alert(1)"><b>bold</b>&lt;`;
		const report = divergedReport();
		for (const finding of report.findings) finding.path.push({ type: 'root', label: hostile });
		report.notes = [hostile];
		report.a.label = hostile;
		report.unmatched.scriptsOnlyInA = [`javascript:alert(1)//${hostile}`, `https://shop.example/${hostile}`];
		report.reorderings[0]!.description = hostile;
		const page = await open(report);
		for (const summary of await page.locator('summary').all()) await summary.click();
		expect(await page.locator('img, b').count()).toBe(0);
		expect(await page.locator('#notes li').first().innerText()).toBe(hostile);
		expect(await page.locator('a[href^="javascript:" i]').count()).toBe(0);
		expect(problems).toEqual([]);
	});

	it('filters the differences', async () => {
		const page = await open(divergedReport());
		const numbers = (): Promise<string[]> => page.locator('.finding .index').allInnerTexts();
		expect(await numbers()).toEqual(['#2', '#3', '#4', '#5', '#6', '#7', '#8', '#9', '#10', '#11']);
		await page.getByLabel('Show', { exact: true }).selectOption('Additional calls in B (1)');
		expect(await numbers()).toEqual(['#4']);
		expect(await page.locator('p[role=status]').innerText()).toBe('Showing 1 of 10.');
		await page.getByLabel('Show', { exact: true }).selectOption('All (10)');
		await page.getByLabel('Hide code that runs several times').check();
		await page.getByLabel('Hide probable results of others').check();
		expect(await numbers()).toEqual(['#2', '#4', '#5', '#6', '#8', '#9', '#11']);
		await page.getByLabel('Function or file').fill('renderInShadow'.toUpperCase());
		expect(await numbers()).toEqual(['#5']);
		expect(problems).toEqual([]);
	});

	it('opens differences and source code with the keyboard', async () => {
		const page = await open(divergedReport());
		await page.locator('.finding summary').nth(1).focus();
		await page.keyboard.press('Enter');
		const link = page.locator('.finding .body .place').first();
		expect(await link.innerText()).toBe('src/cart.ts:22:2');
		await link.focus();
		await page.keyboard.press('Enter');
		const mark = page.locator('#files mark:focus');
		expect(await mark.innerText()).toBe('render');
		expect(await page.locator('#files .marked .number').innerText()).toBe('22');
		expect(problems).toEqual([]);
	});

	it('opens a difference that a filter hides when a link leads to it', async () => {
		const page = await open(divergedReport());
		await page.getByLabel('Function or file').fill('nothing like this');
		await page.evaluate(() => void (location.hash = '#finding-4'));
		await page.locator('#finding-4 .body').waitFor();
		expect(await page.locator('#finding-4').getAttribute('open')).toBe('');
		expect(problems).toEqual([]);
	});

	it('names the error that a difference led to, and links to it', async () => {
		const report = divergedReport();
		const outcome = report.findings.find(({ kind }) => kind === 'outcome')!;
		report.findings = [report.findings[0]!, { ...outcome, error: 'TypeError: <b>x</b> is null', consequenceOf: 0 }];
		const page = await open(report);
		await page.getByText('It probably leads to an error, #2: TypeError: <b>x</b> is null').waitFor();
		await page.getByRole('link', { name: '#2', exact: true }).click();
		await page.locator('#finding-2').getByText('The error is TypeError: <b>x</b> is null').waitFor();
		expect(problems).toEqual([]);
	});

	it('opens the execution trees at the difference', async () => {
		const page = await open(divergedReport());
		await page.getByText('Show the calls of both versions').click();
		const tree = page.getByRole('region', { name: 'Calls in A' });
		expect(await tree.locator('.row.different').textContent()).toMatch(
			/^renderInDocument src\/cart\.ts:33:1 the versions differ here$/,
		);
		expect(await tree.locator('.row').count()).toBe(8);
		await tree.getByRole('button', { name: 'Calls in Cart#total' }).click();
		expect(await tree.locator('.row').nth(5).innerText()).toBe('Cart#total > arrow fn 1 src/cart.ts:19:28 12 times');
		expect(problems).toEqual([]);
	});

	it('stays fast with many differences and large trees', async () => {
		const report = divergedReport();
		report.findings = Array.from({ length: 5000 }, (): Finding => report.findings[3]!);
		const large = (): TreeLine[] => {
			const lines: TreeLine[] = [{ depth: 0, step: { type: 'root', label: 'main' } }];
			for (let index = 0; index < 100_000; index++) {
				const isLast = index === 60_000;
				lines.push({ depth: 1 + (index % 3), step: { type: 'root', label: `call ${index}` }, differs: isLast });
			}
			return lines;
		};
		const page = await open(report, { recordings, trees: { a: large(), b: large() } });
		expect(await page.locator('.finding').count()).toBe(50);
		await page.getByText('Show the calls of both versions').click();
		await page.locator('.side.b .row.different').waitFor();
		expect(await page.locator('.tree .row').count()).toBeLessThan(500);

		await page.evaluate(() => void (location.hash = '#finding-4000'));
		await page.locator('#finding-4000 .body').waitFor();
		expect(problems).toEqual([]);
	});
});

/** Runs in the page. Finds texts whose contrast with their background is below the 4.5 that WCAG asks for. */
function lowContrastTexts(): string[] {
	const luminance = (color: string): number => {
		const [red, green, blue] = color
			.match(/[\d.]+/g)!
			.slice(0, 3)
			.map((part) => {
				const value = Number(part) / 255;
				return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
			});
		return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
	};
	const backgroundOf = (element: Element | null): string => {
		for (let current = element; current; current = current.parentElement) {
			const { backgroundColor } = getComputedStyle(current);
			if (!/^rgba\(.*, 0\)$/.test(backgroundColor)) return backgroundColor;
		}
		return 'rgb(255, 255, 255)';
	};
	const problems = new Set<string>();
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const element = walker.currentNode.parentElement!;
		if (!walker.currentNode.nodeValue!.trim() || element.closest('script, option')) continue;
		const [x, y] = [getComputedStyle(element).color, backgroundOf(element)].map(luminance) as [number, number];
		const contrast = (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
		if (contrast < 4.5) problems.add(`${element.className || element.tagName}: ${contrast.toFixed(2)}`);
	}
	return [...problems];
}
