import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DiffReport, Finding, PathStep } from '../diff/types.ts';
import type { Recording } from '../trace/types.ts';
import { formatHtml, type HtmlReportOptions, type TreeLine } from './html.ts';
import { enrichReport } from './source-maps.ts';
import {
	APP_URL,
	divergedReport,
	equivalentReport,
	functionRef,
	inconclusiveReport,
	SHOP,
	shopTrees,
} from './test-fixtures.ts';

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
		await writeFile(file, formatHtml(enrichReport(report, options.recordings ?? recordings), options));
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
			'A and B executions start to diverge in Cart#render: A calls renderInDocument, but B calls renderInShadow.',
		);
		expect(await headings(page)).toEqual([
			'Callamity execution comparison report',
			'A shop.example',
			'B shop.example',
			'Summary Different',
			'Differences (11)',
			'Calls around #1',
			'Different order (2)',
			'Different number of repeats (2)',
			'Ignored (2)',
			"Code that wasn't compared",
			'Notes',
			'Source files',
		]);
		expect(await page.locator('header').innerText()).toMatch(
			/^Callamity execution comparison report\n+.* 2026 at .* \u00B7 version \d/,
		);
		expect(await page.locator('.headline').innerText()).toBe(await page.title());
		expect(await page.locator('#finding-1 .change').allInnerTexts()).toEqual([
			expect.stringMatching(/^\u2212\s*A {2}calls renderInDocument$/),
			expect.stringMatching(/^\+\s*B {2}calls renderInShadow$/),
		]);
		expect(await page.locator('#finding-1 .delta').allInnerTexts()).toEqual(['renderInDocument', 'renderInShadow']);
		expect(await page.locator('#finding-1 .source mark').allInnerTexts()).toEqual([
			'renderInShadow',
			'renderInDocument',
		]);
		expect(await stackOf(page, 1)).toEqual([
			'Cart#render | cart.ts:22',
			'Cart#load | cart.ts:12',
			'the script /assets/app.js',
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
		await page.locator('#finding-3 > summary').click();
		await page.locator('#finding-3 .body').waitFor();
		expect(await page.locator('#finding-3 .change').allInnerTexts()).toEqual([
			expect.stringContaining('A  calls trackView'),
			expect.stringContaining("B  doesn't call trackView"),
		]);
		expect(await page.locator('#finding-3 .change.a a').getAttribute('data-tip')).toMatch(/^src\/analytics\.ts:3:8\n/);
		expect(await page.locator('#finding-3 .change.b a').count()).toBe(0);
		expect(problems).toEqual([]);
	});

	it('says which version the code is from, and whether the other one has the same', async () => {
		const page = await open(divergedReport());
		expect(await page.locator('#finding-1 .origin').innerText()).toMatch(/^cart\.ts:\d+:\d+ in A$/);
		expect(await page.locator('#finding-1').getByText("isn't the same").count()).toBe(0);
		await page.locator('#finding-4 > summary').click();
		expect(await page.locator('#finding-4 .origin').innerText()).toMatch(/^shop\.example.* in B$/);
		await page.locator('#finding-4').getByText("The code of this function isn't the same in A: onReady").waitFor();
		expect(problems).toEqual([]);
	});

	it('is short when nothing differs, and explains when there is no clear answer', async () => {
		let page = await open(equivalentReport(), {});
		expect(await headings(page)).toEqual([
			'Callamity execution comparison report',
			'A shop.example',
			'B shop.example',
			'Summary No difference',
		]);
		expect(await page.locator('.headline').innerText()).toBe('A and B made the same calls.');
		expect(await page.getByRole('navigation').count()).toBe(0);
		await page.close();
		const unclear = inconclusiveReport();
		page = await open({ ...unclear, notes: [...unclear.notes, 'Something else.'] }, {});
		// The first reason is in the headline, and isn't repeated below it.
		expect(await page.locator('.headline').innerText()).toContain('There is only one recording of A.');
		expect((await page.locator('body').innerText()).match(/only one recording of A/g)).toHaveLength(1);
		expect(await page.locator('#summary').innerText()).toContain('Something else.');
		expect(problems).toEqual([]);
	});

	it.each([
		['a desktop', DESKTOP, 'light'],
		['a phone', PHONE, 'dark'],
	] as const)('fits on the screen of %s, with readable colors', async (_screen, viewport, colorScheme) => {
		const page = await open(divergedReport(), undefined, viewport, colorScheme);
		await openAll(page);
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
		await openAll(page);
		expect(await page.locator('img, b').count()).toBe(0);
		expect(await page.locator('#notes li').first().innerText()).toBe(hostile);
		expect(await page.locator('a[href^="javascript:" i]').count()).toBe(0);
		expect(problems).toEqual([]);
	});

	it('highlights how often each version does something', async () => {
		const page = await open(divergedReport());
		const finding = page.locator('.finding', { hasText: '4 times' });
		expect(await finding.locator('summary .delta').allInnerTexts()).toEqual(['4 times', '12 to 13 times']);
		await finding.locator('> summary').click();
		await finding.locator('.body').waitFor();
		expect(await finding.locator('.change .delta').allInnerTexts()).toEqual(['4 times', '12 to 13 times']);
		expect(problems).toEqual([]);
	});

	it('calls the versions by the labels that the user chose', async () => {
		const report = divergedReport();
		report.a.label = 'native';
		report.b.label = 'web fragment (wf)';
		const page = await open(report, { recordings, trees: shopTrees(), title: 'Shop <v2>' });
		expect((await headings(page)).slice(0, 3)).toEqual(['Shop <v2>', 'native', 'web fragment (wf)']);
		expect(await page.title()).toMatch(/^Shop <v2>: native and web fragment executions start to diverge/);
		expect(await page.locator('header').innerText()).toMatch(/^Shop <v2>\n+Callamity execution comparison report\n/);
		expect(await page.locator('header .version.b').allInnerTexts()).toEqual(['web fragment', '(wf)']);
		expect(await page.locator('.headline').innerText()).toBe(
			'native and web fragment executions start to diverge in Cart#render: native calls renderInDocument, but web fragment calls renderInShadow.',
		);
		// The text of both lines starts at the same place.
		expect(await page.locator('#finding-1 .change').allTextContents()).toEqual([
			'\u2212native  calls renderInDocument',
			'+wf      calls renderInShadow',
		]);
		const [left, right] = await page
			.locator('#finding-1 .delta')
			.evaluateAll((all) => all.map((element) => element.getBoundingClientRect().left));
		expect(left).toBeCloseTo(right!, 0);
		await openAll(page);
		expect(await page.locator('main').innerText()).not.toMatch(/\b(?:in|of|only) [AB]\b/);
		expect(await page.getByLabel('Show', { exact: true }).textContent()).toContain('Additional calls in native (');
		expect(problems).toEqual([]);
	});

	it('shows the values of each version, and the steps of a loop that differ', async () => {
		const report = divergedReport();
		const { fn } = report.findings[0]!.in as PathStep & { type: 'call' };
		const value = { in: fn, location: fn.location, startsHere: false };
		const other = { ...fn, name: 'other', location: { ...fn.location, column: 5 } };
		report.findings[0]!.values = [
			{ ...value, expression: 'event.target', a: ['#document'], b: ['<p>', '<b>'], startsHere: true },
			{
				...value,
				expression: 't.parentNode',
				a: ['X'],
				b: ['Y'],
				steps: [
					{ from: 2, to: 8, a: 'X', b: 'Y' },
					{ from: 9, to: 9, b: 'null' },
				],
				hasMoreSteps: true,
			},
			{ ...value, in: other, expression: 'arguments[0]', a: ['"click"'], b: ['"error"'], shared: 'a' },
			{
				...value,
				in: other,
				expression: 'arguments[1]',
				a: ['1'],
				b: ['2', '3'],
				shared: 'b',
				moreValues: { a: 0, b: 7 },
			},
		];
		const page = await open(report);
		const text = await page.locator('#finding-1 .body').innerText();
		expect(text).toContain('These are from all calls of the function that the expression is in');
		expect(text.match(/^Inside .*$/gm)).toEqual(['Inside Cart#render:', 'Inside other:']);
		const [values, steps, shared, several] = await page.locator('#finding-1 .value').all();
		expect((await values!.innerText()).split(/\s*\n\s*/)).toEqual([
			'event.target starts here What it is computed from is the same.',
			'\u2212',
			'A  #document',
			'+',
			'B  several values:',
			'<p>',
			'<b>',
		]);
		expect((await shared!.innerText()).split(/\s*\n\s*/)).toEqual([
			'arguments[0]',
			'\u2212',
			'A  "click" also in B',
			'+',
			'B  "error"',
		]);
		expect(await several!.innerText()).toMatch(/several values, also in A:\s+2\s+3\s+7 more$/);
		expect(await steps!.innerText()).toMatch(/There can be more steps that differ\.$/);
		const rows = await steps!.locator('tr').allInnerTexts();
		expect(rows.map((row) => row.split(/\s*\t\s*/))).toEqual([
			['Loop', 'A', 'B'],
			['Step 1', 'the same in both'],
			['Steps 2 to 8', 'X', 'Y'],
			['Step 9', 'not reached', 'null'],
		]);
		expect(await page.evaluate(lowContrastTexts)).toEqual([]);
		expect(problems).toEqual([]);
	});

	it('shows the path as a call stack, with async boundaries and without the calls inside of libraries', async () => {
		const report = divergedReport();
		const [finding] = report.findings;
		const own = report.findings.flatMap(({ path }) => path).find((step) => step.type === 'call')!;
		// The same shop, but its analytics are a library.
		const shop: Recording = {
			...SHOP,
			readSourceMap: (hash) =>
				SHOP.readSourceMap(hash)?.replace('../src/analytics.ts', '../node_modules/stats/index.ts'),
		};
		const library: PathStep = { type: 'call', fn: functionRef(SHOP, APP_URL, 'function n()') };
		const calls = (count: number): PathStep[] => Array<PathStep>(count).fill(library);
		finding!.path = [
			...calls(9),
			own,
			{ type: 'async', cause: 'await' },
			...calls(5),
			{ type: 'left-out', count: 1000 },
			{ type: 'async', cause: 'timeout' },
			...calls(2),
			own,
			{ type: 'root', label: 'click event on button#buy' },
		];
		const page = await open(report, { recordings: [shop] });
		const body = page.locator('#finding-1');
		await body.getByText('Call stack (1,021 steps)').click();
		const row = 'sendQueue | index.ts:8';
		expect(await stackOf(page, 1)).toEqual([
			// The one more is shown, because a button would take the same space.
			...Array<string>(9).fill(row),
			'Cart#render | cart.ts:22',
			'async: await in Cart#render',
			'Show 5 library calls',
			'(1,000 steps left out)',
			'async: setTimeout callback',
			row,
			row,
			'Cart#render | cart.ts:22',
			'click event on button#buy',
		]);
		expect(await body.locator('[aria-current]').innerText()).toContain('sendQueue');
		expect(await page.evaluate(lowContrastTexts)).toEqual([]);

		await body.getByRole('button', { name: 'Show 5 library calls' }).click();
		expect((await stackOf(page, 1)).slice(11, 16)).toEqual(Array(5).fill(row));
		expect(await page.evaluate('document.activeElement.textContent')).toContain('sendQueue');
		expect(problems).toEqual([]);
	});

	it('starts the stack with the function that schedules a callback, and finds findings by their async steps', async () => {
		const report = divergedReport();
		const [first] = report.findings;
		first!.path = [{ type: 'async', cause: 'timeout' }, ...first!.path];
		const page = await open(report);
		expect((await stackOf(page, 1))[0]).toBe('Cart#render | cart.ts:22');
		expect(await page.locator('#finding-1 .stack [aria-current]').count()).toBe(1);
		await page.getByLabel('Function or file').fill('readystatechange listener');
		expect(await page.locator('.finding .index').allInnerTexts()).toEqual(['#4', '#11']);
		expect(problems).toEqual([]);
	});

	it('lists scripts in the order in which they ran', async () => {
		const page = await open(divergedReport());
		const order = page.locator('#order details').last();
		await order.locator('summary').click();
		expect(await order.innerText()).toContain('In the order in which they ran:');
		const rows = await order.locator('.side.a li').allInnerTexts();
		expect(rows.map((row) => row.replace(/.*\//, ''))).toEqual(['app.js', 'widget.js?key=1']);
	});

	it('shortens the stack of a recursion', async () => {
		const report = divergedReport();
		const [finding] = report.findings;
		finding!.path = Array.from({ length: 100 }, () => finding!.path[0]!);
		const page = await open(report);
		await page.getByText('Call stack (100 steps)').click();
		const rows = await stackOf(page, 1);
		expect(rows).toHaveLength(25);
		expect(rows[20]).toBe('Show 76 more calls');
		expect(problems).toEqual([]);
	});

	it('says why only one version makes a call', async () => {
		const report = divergedReport();
		const { fn } = report.findings[0]!.in as PathStep & { type: 'call' };
		const { original: _, ...location } = fn.location;
		const at = { expression: 'this.isOpen', location };
		report.findings[0]!.reason = { ...at, kind: 'condition', a: ['true'], b: ['false'] };
		const replaced = report.findings.findIndex(({ kind }) => kind === 'missing');
		report.findings[replaced]!.reason = {
			...at,
			expression: 'history.push',
			kind: 'callee',
			missingIn: 'b',
			instead: fn,
			alternatives: [fn],
		};
		const page = await open(report);
		await openAll(page);
		expect(await page.locator('#finding-1 .body > p').first().innerText()).toMatch(
			/^Decided by this\.isOpen \(.+:\d+:\d+\): true in A, false in B\.$/,
		);
		const second = page.locator(`#finding-${replaced + 1} .body`);
		expect(await second.locator('.change.b').innerText()).toMatch(/calls Cart#render instead$/);
		expect(await second.innerText()).toMatch(
			/\nBoth versions get to the call of history\.push \(.+\), but in B, it runs another function: Cart#render \(.+\)\.\n/,
		);
		expect(await page.evaluate(lowContrastTexts)).toEqual([]);
		expect(problems).toEqual([]);
	});

	it('shows the place of a function in a tooltip, for the mouse and the keyboard', async () => {
		const page = await open(divergedReport(), undefined, PHONE);
		const tooltip = page.getByRole('tooltip');
		const link = page.locator('#finding-1 .change.a a');
		await link.hover();
		expect(await tooltip.innerText()).toMatch(/^src\/cart\.ts:33:1\nServed as \/assets\/app\.js:1:\d+$/);
		const { x, width } = (await tooltip.boundingBox())!;
		expect(x).toBeGreaterThanOrEqual(0);
		expect(x + width).toBeLessThanOrEqual(PHONE.width);
		await page.keyboard.press('Escape');
		expect(await tooltip.count()).toBe(0);
		await page.locator('#finding-1 .change.b a').focus();
		expect(await tooltip.innerText()).toContain('src/cart.ts:37:1');
		expect(await page.locator('[aria-describedby=tooltip]').innerText()).toBe('renderInShadow');
		expect(problems).toEqual([]);
	});

	it('groups the differences by how likely they are bugs', async () => {
		const report = divergedReport();
		report.findings[9]!.doubt = 'timing';
		const page = await open(report);
		expect(await page.locator('.group').allInnerTexts()).toEqual([
			expect.stringMatching(/^Likely bugs \(9\)\n+Nothing suggests/),
			expect.stringMatching(/^Likely not bugs \(1\)\n+There is another explanation/),
			expect.stringMatching(/^Likely side effects \(1\)\n+Another difference/),
		]);
		expect(problems).toEqual([]);
	});

	it('filters the differences', async () => {
		const page = await open(divergedReport());
		const numbers = (): Promise<string[]> => page.locator('.finding .index').allInnerTexts();
		expect(await numbers()).toEqual(['#1', '#2', '#4', '#5', '#6', '#7', '#8', '#9', '#10', '#11', '#3']);
		await page.getByLabel('Show', { exact: true }).selectOption('Additional calls in B (1)');
		expect(await numbers()).toEqual(['#4']);
		expect(await page.locator('p[role=status]').innerText()).toBe('Showing 1 of 11.');
		await page.getByLabel('Show', { exact: true }).selectOption('All (11)');
		await page.getByLabel('Hide code that runs several times').check();
		await page.getByLabel('Hide likely side effects').check();
		expect(await numbers()).toEqual(['#1', '#2', '#4', '#5', '#6', '#8', '#9', '#11']);
		await page.getByLabel('Function or file').fill('renderInShadow'.toUpperCase());
		expect(await numbers()).toEqual(['#1', '#5']);
		expect(problems).toEqual([]);
	});

	it('marks in the table of contents what is on the screen', async () => {
		const page = await open(divergedReport());
		const contents = page.getByRole('navigation', { name: 'Contents' });
		const marked = contents.locator('[aria-current=location]');
		expect(await marked.innerText()).toBe('Summary');
		await contents.getByRole('link', { name: '#4 ' }).click();
		await page.locator('#finding-4 .body').waitFor();
		await contents.locator('[aria-current]', { hasText: '#4' }).waitFor();
		await page.evaluate(() => document.querySelector('#finding-1')!.scrollIntoView());
		await contents.locator('[aria-current]', { hasText: '#1 ' }).waitFor();
		expect(await marked.count()).toBe(1);
		await page.evaluate(() => scrollTo(0, 0));
		await contents.locator('[aria-current]', { hasText: 'Summary' }).waitFor();
		// It stays on the screen, next to the report.
		const [nav, main] = [await contents.boundingBox(), await page.locator('main').boundingBox()];
		expect(nav!.x + nav!.width).toBeLessThanOrEqual(main!.x);
		expect(nav!.width).toBeLessThan(200);
		expect(problems).toEqual([]);
	});

	it('has a table of contents that opens on a phone', async () => {
		const page = await open(divergedReport(), undefined, PHONE);
		const contents = page.getByRole('navigation', { name: 'Contents' });
		const link = contents.getByRole('link', { name: '#3 ' });
		const toggle = contents.getByRole('button', { name: 'Contents' });
		expect(await link.isVisible()).toBe(false);
		await toggle.click();
		await page.keyboard.press('Escape');
		expect(await link.isVisible()).toBe(false);
		await toggle.click();
		await link.click();
		await page.locator('#finding-3 .body').waitFor();
		expect(await link.isVisible()).toBe(false);
		await contents.locator('.current', { hasText: '#3 trackView' }).waitFor();
		// The bar doesn't cover it.
		const [bar, finding] = [await contents.boundingBox(), await page.locator('#finding-3').boundingBox()];
		expect(finding!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height);
		expect(problems).toEqual([]);
	});

	it('opens differences and source code with the keyboard', async () => {
		const page = await open(divergedReport());
		await page.locator('#finding-3 > summary').focus();
		await page.keyboard.press('Enter');
		const link = page.locator('#finding-3 .body .place').first();
		expect(await link.innerText()).toBe('Cart#render');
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
		await page.locator('#finding-1').getByRole('link', { name: '#2', exact: true }).click();
		await page.locator('#finding-2').getByText('The error is TypeError: <b>x</b> is null').waitFor();
		expect(problems).toEqual([]);
	});

	it('opens the execution trees at the difference', async () => {
		const page = await open(divergedReport());
		await page.getByText('Show the calls of both versions').click();
		const tree = page.getByRole('region', { name: 'Calls in A' });
		expect(await tree.locator('.row.different').textContent()).toMatch(/^renderInDocument the versions differ here$/);
		expect(await tree.locator('.row').count()).toBe(8);
		await tree.getByRole('button', { name: 'Calls in Cart#total' }).click();
		expect(await tree.locator('.row').nth(5).innerText()).toBe('Cart#total > arrow fn 1 12 times');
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

/** Opens everything that is closed at first, also what is in it. */
/** The rows of a call stack, as `function | place`. */
function stackOf(page: Page, finding: number): Promise<string[]> {
	return page
		.locator(`#finding-${finding} .stack li`)
		.evaluateAll((rows) =>
			rows.map((row) => Array.from(row.children, (part) => part.textContent).join(' | ') || row.textContent),
		);
}

async function openAll(page: Page): Promise<void> {
	while ((await page.locator('details:not([open])').count()) > 0) {
		await page.evaluate(() => {
			for (const details of document.querySelectorAll('details')) details.open = true;
		});
	}
}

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
