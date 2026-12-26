import { describe, expect, it } from 'vitest';
import type { CallReason, DiffReport, Finding, FunctionRef } from '../diff/types.ts';
import { formatIssues } from './issue.ts';
import { enrichReport } from './source-maps.ts';
import { divergedReport, equivalentReport, SHOP } from './test-fixtures.ts';

const recordings = [SHOP];

function issuesFor(...changes: Partial<Finding>[]): string {
	const report = enrichReport(divergedReport(), recordings);
	const [first] = report.findings;
	return formatIssues({ ...report, findings: changes.map((change) => ({ ...first!, ...change })) }, recordings);
}

describe('formatIssues()', () => {
	it('has everything that someone needs who does not know the application', () => {
		const location = { script: 'x', url: 'https://shop.example/x.js', line: 3, column: 4 };
		const issue = issuesFor({
			values: [
				{
					expression: 'a || b',
					in: { name: 'f', location },
					location,
					a: ['<p>'],
					b: ['null'],
					startsHere: true,
					test: 'test(() => {});',
				},
				{ expression: 'c', in: { name: 'f', location }, location, a: ['1'], b: ['2'], shared: 'b', startsHere: false },
			],
		});
		expect(issue).toMatch(/^# In `Cart#render`, A calls `renderInDocument`, but B calls `renderInShadow`\n/);
		expect(issue).toContain('\n- **A** (`shop.example`) calls `renderInDocument`.\n');
		expect(issue).toContain('\n| `a \\|\\| b` in `f`<br>`/x.js:3:4`<br>starts here');
		expect(issue).toContain('\n| `c` in `f`<br>`/x.js:3:4` | `1` | `2`<br>also in A |\n');
		expect(issue).toContain(' | `<p>` | `null` |\n');
		expect(issue).toContain('\n```js\ntest(() => {});\n```\n');
		expect(issue).toContain('\n## Source code\n\n`src/cart.ts`, in A:\n\n```\n');
		expect(issue).toContain('\n1. `Cart#render` (`src/cart.ts:22:2`)\n');
		expect(issue).toContain('\n## Environment\n');
	});

	it('has the call stack with its async boundaries', () => {
		const location = { script: 'x', url: 'https://shop.example/x.js', line: 3, column: 4 };
		const step = { type: 'call', fn: { name: 'f', location } } as const;
		const issue = issuesFor({
			path: [
				step,
				{ type: 'async', cause: 'on:click' },
				{ type: 'left-out', count: 2 },
				{ type: 'root', label: 'the page' },
			],
		});
		expect(issue).toContain(
			'\n## Call stack\n\nInnermost first:\n\n1. `f` (`/x.js:3:4`)\n1. *async: click listener*\n1. (2 steps left out)\n1. the page\n',
		);
	});

	it('says why only one version makes the call', () => {
		const location = { script: 'x', url: 'https://shop.example/x.js', line: 3, column: 4 };
		const issue = issuesFor({
			reason: { kind: 'condition', expression: 'a &&\n b', location, a: ['true'], b: ['<p>'] },
		});
		expect(issue).toContain('\nDecided by `a && b` (`/x.js:3:4`): `true` in A, `<p>` in B.\n');
	});

	it('says what runs instead of a function that was replaced', () => {
		const location = { script: 'x', url: 'https://shop.example/x.js', line: 3, column: 4 };
		const reason = { kind: 'callee', expression: 'shop.push', location, missingIn: 'b' } as const;
		const report = enrichReport(divergedReport(), recordings);
		const { consequenceOf: _, ...missing } = report.findings.find(({ kind }) => kind === 'missing')!;
		type Alternatives = (CallReason & { kind: 'callee' })['alternatives'];
		const issueWith = (alternatives: Alternatives, instead?: FunctionRef): string => {
			const finding: Finding = { ...missing, reason: { ...reason, alternatives, ...(instead && { instead }) } };
			return formatIssues({ ...report, findings: [finding] }, recordings);
		};
		const track = { name: 'track', location };
		const native = { from: 'browser', name: 'push', ofAnotherFrame: true } as const;
		expect(issueWith([track], track)).toContain('- **B** (`shop.example`) calls `track` instead.\n');
		expect(issueWith([missing.a!], missing.a)).toContain('- **B** (`shop.example`) calls another `trackView`.\n');
		expect(issueWith([native, track])).toContain(
			"- **B** (`shop.example`) calls the browser's `push` of another frame or `track` instead.\n",
		);
	});

	it('explains a listener that came too late, with a test', () => {
		const issue = issuesFor({ kind: 'not-fired', tooLate: { in: 'b', event: 'load' } });
		expect(issue).toContain('\nIn B, `load` had already happened when the listener was added.\n');
		expect(issue).toContain("\twindow.addEventListener('load', t.step_func_done());\n");
		expect(issuesFor({ kind: 'not-fired', tooLate: { in: 'a', event: 'DOMContentLoaded' } })).toContain(
			"\tdocument.addEventListener('DOMContentLoaded',",
		);
	});

	it('leaves out what is likely not a bug, and side effects', () => {
		const count = (text: string): number => text.match(/^# /gm)?.length ?? 0;
		expect(count(issuesFor({}, {}, { doubt: 'timing' }, { doubt: 'extra-code' }, { consequenceOf: 0 }))).toBe(2);
		expect(issuesFor({ doubt: 'timing' })).toContain('There is no likely bug.');
		expect(formatIssues(equivalentReport(), [])).toBe('A and B made the same calls.\n\nThere is no likely bug.\n');
	});

	it('keeps text of the application from becoming Markdown', () => {
		const label = 'x`\n# y @someone';
		const location = { script: 'x', url: 'https://shop.example/x.js', line: 1, column: 1 };
		const report: DiffReport = {
			...divergedReport(),
			a: { ...divergedReport().a, label },
			findings: [
				{
					...divergedReport().findings[0]!,
					in: { type: 'root', label: 'event <img src=x> of @someone, see #1 [x](y)' },
					a: { name: '```f', location },
					error: 'fixes `#1` ``@you``',
					path: [],
				},
			],
		};
		const issue = formatIssues(report, []);
		expect(issue).toContain('event \\<img src=x\\> of @<!-- -->someone, see #<!-- -->1 \\[x\\](y)');
		expect(issue).toContain('\n- **"x\\`\\\\u{a}#<!-- --> y @<!-- -->someone"** calls ');
		expect(issue).toContain('```` ```f ````');
		expect(issue).toContain('``` fixes `#1` ``@you`` ```');
	});
});
