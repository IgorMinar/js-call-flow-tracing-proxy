/** Bug reports in Markdown, ready to paste into an issue. */
import type { DiffReport, Finding, FunctionRef, ModeSummary, PathStep } from '../diff/types.ts';
import type { Recording } from '../trace/types.ts';
import { parseLabel } from '../trace/default-label.ts';
import { TOOL_TITLE, TOOL_VERSION } from '../tool.ts';
import { formatPlace, printable, ReportView } from './report-view.ts';
import {
	count,
	describeCause,
	describeReason,
	describeTooLate,
	describeValues,
	leftOut,
	headline,
	isCode,
	isPlace,
	isVersion,
	type Phrase,
	sides,
} from './wording.ts';

const LONGEST_PATH = 8;

/** One bug report for each difference that is probably a bug, separated by lines. */
export function formatIssues(report: DiffReport, recordings: readonly Recording[]): string {
	const view = new ReportView(report, recordings);
	const issues = report.findings.filter(isLikelyBug).map((finding) => formatIssue(report, view, finding));
	return issues.length > 0
		? issues.join('\n---\n\n')
		: `${sentence(view, headline(report))}\n\nThere is no likely bug.\n`;
}

function isLikelyBug({ doubt, consequenceOf }: Finding): boolean {
	return doubt === undefined && consequenceOf === undefined;
}

/** What someone needs who has never seen the application or this tool. The names of A and B are explained in it. */
export function formatIssue(report: DiffReport, view: ReportView, finding: Finding): string {
	const { a, b } = sides(finding);
	const versions = { a: text(view.versions.a), b: text(view.versions.b) };
	const values = finding.values?.map((value) => view.valueDifference(value)) ?? [];
	const test = view.draftedTest(finding);
	const reason = describeReason(finding, (fn) => view.place(fn));
	const tooLate = describeTooLate(finding);
	const excerpt = view.findingExcerpt(finding, { before: 3, after: 6, width: 160 });
	const path = view.withoutRepeatedScript(finding.path).slice(0, LONGEST_PATH);
	const lines = [
		`# ${sentence(view, view.describe(finding))}`,
		'',
		'The same application ran in two versions, and they did something different at this place:',
		'',
		`- **${versions.a}**${mode(report.a, view.versions.a)} ${sentence(view, a, false)}.`,
		`- **${versions.b}**${mode(report.b, view.versions.b)} ${sentence(view, b, false)}.`,
	];
	if (reason) lines.push('', `${sentence(view, reason)}.`);
	if (tooLate) lines.push('', `${sentence(view, tooLate)}.`);
	if (finding.error !== undefined) lines.push('', `The error is ${inlineCode(printable(finding.error, 1000))}.`);
	if (values.length > 0) {
		lines.push(
			'',
			'## Values that differ',
			'',
			describeValues(finding.values ?? []),
			'',
			`| Expression | ${versions.a} | ${versions.b} |`,
			'| --- | --- | --- |',
		);
		const list = (values: string[], more = 0): string =>
			[...values.map(cell), ...(more > 0 ? [`${more} more`] : [])].join('<br>');
		for (const {
			expression,
			place,
			in: fn,
			a,
			b,
			moreValues: more,
			shared,
			steps,
			hasMoreSteps,
			startsHere,
		} of values) {
			const note = startsHere ? '<br>starts here: what it is computed from is the same' : '';
			const start = `| ${cell(expression)} in ${sentence(view, [fn], false).replaceAll('|', String.raw`\|`)}<br>${cell(place)}${note}`;
			const also = (side: 'a' | 'b'): string =>
				side === shared ? `<br>also in ${versions[side === 'a' ? 'b' : 'a']}` : '';
			if (!steps) lines.push(`${start} | ${list(a, more?.a)}${also('a')} | ${list(b, more?.b)}${also('b')} |`);
			for (const [index, { from, to, a, b }] of (steps ?? []).entries()) {
				const step = from === to ? `loop step ${from}` : `loop steps ${from} to ${to}`;
				const [valueA, valueB] = [a, b].map((value) => (value === undefined ? 'not reached' : cell(value)));
				lines.push(`${index === 0 ? `${start}<br>` : '| '}${step} | ${valueA} | ${valueB} |`);
			}
			if (hasMoreSteps) lines.push('| there can be more steps that differ | | |');
		}
	}
	if (test) {
		lines.push(
			'',
			'## Start of a test',
			'',
			'For [testharness.js](https://web-platform-tests.org/writing-tests/testharness.html). It was derived from the recordings and never ran, and can need more of the page.',
			'',
			...codeBlock(test, 'js'),
		);
	}
	if (excerpt) {
		const { source, lines: code } = excerpt;
		const width = String(code.at(-1)?.line ?? '').length;
		lines.push(
			'',
			'## Source code',
			'',
			`${inlineCode(source.file)}, in ${versions[source.side]}:`,
			'',
			...codeBlock(
				code.map(({ line, parts }) =>
					`${parts.length > 1 ? '>' : ' '} ${String(line).padStart(width)} | ${parts.join('')}`.trimEnd(),
				),
			),
		);
	}
	if (path.length > 0) {
		lines.push('', '## Call stack', '', 'Innermost first:', '');
		lines.push(...path.map((step) => `1. ${stepText(view, step)}`));
	}
	const recordings = `${count(report.a.recordings, 'recording')} of ${versions.a} and ${report.b.recordings} of ${versions.b}`;
	lines.push('', '## Environment', '');
	const browsers = [...new Set([report.a.browser, report.b.browser])].flatMap((name) => name ?? []);
	if (browsers.length > 0) lines.push(`- Browser: ${browsers.map((name) => inlineCode(printable(name))).join(', ')}`);
	lines.push(
		`- ${versions.a}: ${inlineCode(printable(report.a.url))}`,
		`- ${versions.b}: ${inlineCode(printable(report.b.url))}`,
		`- Found with ${TOOL_TITLE} ${TOOL_VERSION}, in ${recordings}`,
	);
	return `${lines.join('\n')}\n`;
}

/** The label, unless the version is already called that. */
function mode({ label }: ModeSummary, name: string): string {
	return name === `"${printable(parseLabel(label).name)}"` ? '' : ` (${inlineCode(printable(label))})`;
}

function stepText(view: ReportView, step: PathStep): string {
	if (step.type === 'call') return functionText(view, step.fn, true);
	if (step.type === 'left-out') return leftOut(step.count);
	return step.type === 'async' ? `*async: ${text(printable(describeCause(step.cause)))}*` : text(printable(step.label));
}

function functionText(view: ReportView, fn: FunctionRef, withPlace: boolean): string {
	const name = view.name(fn);
	const place = inlineCode(formatPlace(view.place(fn)));
	if (name === undefined) return `the function at ${place}`;
	if (view.isTopLevel(fn)) return text(name);
	return withPlace ? `${inlineCode(name)} (${place})` : inlineCode(name);
}

function sentence(view: ReportView, phrase: Phrase, isStart: boolean = true): string {
	const result = phrase
		.map((part) => {
			if (typeof part === 'string') return text(printable(part, 1000));
			if (isVersion(part)) return text(view.versions[part.version]);
			if (isCode(part)) return inlineCode(printable(part.code));
			return isPlace(part) ? inlineCode(formatPlace(part)) : functionText(view, part, false);
		})
		.join('');
	return isStart ? result.charAt(0).toUpperCase() + result.slice(1) : result;
}

/** Names and URLs come from the application, so they must not become links, mentions or references to other issues. */
function text(value: string): string {
	return value.replaceAll(/`[^`]*`|[\\`*_~<>[\]|]|[@#]/g, (match) => {
		if (match.length > 1) return match;
		return match === '@' || match === '#' ? `${match}<!-- -->` : `\\${match}`;
	});
}

function inlineCode(value: string): string {
	const fence = fenceFor(value, 1);
	const space = /^`|`$/.test(value) ? ' ' : '';
	return `${fence}${space}${value}${space}${fence}`;
}

/** In a table, a `|` ends the cell, even in code. */
function cell(value: string): string {
	return inlineCode(value).replaceAll('|', '\\|');
}

function codeBlock(lines: readonly string[], language: string = ''): string[] {
	const fence = fenceFor(lines.join('\n'), 3);
	return [fence + language, ...lines, fence];
}

/** More backticks in a row than there are in the code, so that nothing in it can end it. */
function fenceFor(value: string, shortest: number): string {
	const longest = Math.max(0, ...Array.from(value.matchAll(/`+/g), ([run]) => run.length));
	return '`'.repeat(Math.max(shortest, longest + 1));
}
