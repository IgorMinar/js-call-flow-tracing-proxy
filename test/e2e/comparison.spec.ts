/**
 * Compares versions of an application whose work overlaps in another way in every recording, because the server answers
 * after a random time.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareRecordings } from '../../src/diff/compare.ts';
import type { BrowserName } from '../../src/record/browsers.ts';
import { record } from '../../src/record/record.ts';
import type { Scenario } from '../../src/record/scenario.ts';
import { buildCausalTree } from '../../src/trace/causal.ts';
import { printCausalTree } from '../../src/trace/print.ts';
import { readRecording } from '../../src/trace/recording.ts';
import type { Recording } from '../../src/trace/types.ts';
import { startApp, type Bug } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';

const BROWSERS: BrowserName[] = ['chromium', 'firefox', 'webkit'];
const TIMEOUT = 90_000;

const openMenu: Scenario = async (page) => {
	await page.getByRole('button', { name: 'Open the menu' }).click();
};

/** What an injected bug is, and where the first finding should point. A step is a function with the line of its call. */
interface Expectation {
	title: string;
	bug: Bug;
	finding: { kind: string; in: string; after?: string; a?: string; b?: string };
	/** How many other findings follow from it. */
	consequences?: number;
}

const BUGS: Expectation[] = [
	{
		title: 'a call that is missing',
		bug: { edit: { file: 'app.js', from: '\t\tthis.finish();\n', to: '' } },
		finding: { kind: 'missing', in: 'Widget#start', after: 'Widget#start > arrow fn 1', a: 'Widget#finish' },
	},
	{
		title: 'an additional call for one of several messages',
		bug: {
			edit: {
				file: 'app.js',
				from: 'messageReceived(data);',
				to: 'messageReceived(data); if (data === 2) showSize(data);',
			},
		},
		finding: { kind: 'extra', in: 'port1.onmessage', after: 'messageReceived', b: 'showSize' },
	},
	{
		title: 'a call of the wrong function after an await',
		bug: { edit: { file: 'app.js', from: 'showPage(page);\n}', to: 'showResult(page);\n}' } },
		finding: { kind: 'replaced', in: 'showPages', after: 'loadPages', a: 'showPage', b: 'showResult' },
	},
	{
		title: 'a request that fails, with the same code',
		bug: { failingRequest: '/api/item?id=2&widget=b' },
		finding: {
			kind: 'outcome',
			in: 'Widget#loadDetails',
			after: 'getJson',
			b: 'Widget#loadDetails',
		},
		// The catch block shows the error instead of the details.
		consequences: 1,
	},
	{
		title: 'a timer that is canceled',
		bug: {
			edit: {
				file: 'app.js',
				from: "document.addEventListener('keydown', () => clearTimeout(timer));",
				to: 'clearTimeout(timer);',
			},
		},
		finding: { kind: 'not-fired', in: 'scheduleHint', a: 'showHint' },
	},
	{
		title: 'a missing call in a worker',
		bug: { edit: { file: 'worker.js', from: 'postMessage(sort(data));', to: 'postMessage(data);' } },
		finding: { kind: 'missing', in: 'onmessage', a: 'sort' },
	},
	{
		title: 'a missing call after a click',
		bug: { edit: { file: 'app.js', from: '\t\tthis.draw();\n', to: '' } },
		finding: { kind: 'missing', in: 'load', after: 'getJson', a: 'draw' },
	},
];

describe.each(BROWSERS)('Recordings in %s', (browser) => {
	const inFolder = useTemporaryFolder();

	async function recordApp(label: string, runs: number, bug: Bug = {}): Promise<Recording[]> {
		const app = await startApp('widgets', bug);
		try {
			const folders = await record({ url: app.url, browser, label, runs, scenario: openMenu, out: inFolder(label) });
			return folders.map(readRecording);
		} finally {
			await app.close();
		}
	}

	describe('of the same version', () => {
		it('have the same causal tree every time', { timeout: TIMEOUT }, async () => {
			// Otherwise, the network decides which widget creates the labels.
			const withoutRace = { edit: { file: 'app.js', from: 'label(this.name)', to: 'this.name' } };
			const recordings = await recordApp('without-race', 5, withoutRace);
			const trees = recordings.map((recording) => [...printCausalTree(buildCausalTree(recording))].join('\n'));
			expect(trees[0]).toContain('Widget#showDetails (app.js)');
			expect([...new Set(trees)]).toEqual([trees[0]]);
			for (const { info } of recordings) expect(info.incomplete).toBe(false);
		});
	});

	describe('of different versions', () => {
		let original: Recording[];
		beforeAll(async () => {
			original = await recordApp('original', 5);
		}, TIMEOUT);
		afterAll(() => {
			original = [];
		});

		it('are equivalent if nothing changed', { timeout: TIMEOUT }, async () => {
			const report = compareRecordings(original, await recordApp('unchanged', 5));
			expect(report.findings).toEqual([]);
			expect(report.verdict).toBe('equivalent');
		});

		it.each(BUGS)('show $title first', { timeout: TIMEOUT }, async (expectation) => {
			const { title, bug, finding: expected, consequences = 0 } = expectation;
			const report = compareRecordings(original, await recordApp(title.replaceAll(/\W+/g, '-'), 3, bug));
			expect(report.verdict).toBe('diverged');
			const { kind, in: place, after, a, b } = report.findings[0]!;
			expect({
				kind,
				in: place.type === 'call' ? place.fn.name : place,
				after: after?.name,
				a: a?.name,
				b: b?.name,
			}).toEqual({ after: undefined, a: undefined, b: undefined, ...expected });
			expect(report.findings.map(({ consequenceOf }) => consequenceOf)).toEqual([
				undefined,
				...Array.from({ length: consequences }, () => 0),
			]);
		});
	});
});
