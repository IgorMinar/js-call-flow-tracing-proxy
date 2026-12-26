/** Comparing recordings and reporting the result, for `compare` and `diff`. */

import { accessSync, constants, existsSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compareThoroughly, compareWithTrees, type TransparentRule } from '../diff/compare.ts';
import { markTiming } from '../diff/doubt.ts';
import { PRESETS, PRESET_VALUES } from '../diff/presets.ts';
import type { Verdict } from '../diff/types.ts';
import { formatHtml } from '../report/html.ts';
import { formatIssues } from '../report/issue.ts';
import { formatJson } from '../report/json.ts';
import { enrichReport } from '../report/source-maps.ts';
import { formatText } from '../report/text.ts';
import { explain, focusOf } from '../report/explain.ts';
import type { Observations } from '../record/record.ts';
import { parseLabel } from '../trace/default-label.ts';
import { readRecording } from '../trace/recording.ts';
import type { Recording } from '../trace/types.ts';
import { UsageError, type OptionDefinition, type ParsedArguments } from './arguments.ts';
import type { Terminal } from './terminal.ts';
import { matchesUrl } from './url-pattern.ts';

export const LABEL_OPTIONS: readonly OptionDefinition[] = [
	{
		name: 'label-a',
		value: '<name>',
		description:
			'What reports call the first version, such as before. It can have a shortcut for places with little room: "web fragment (wf)". Default: A',
	},
	{ name: 'label-b', value: '<name>', description: 'The same for the second version. Default: B' },
];

export function readLabels(args: ParsedArguments): Labels {
	const labels = { a: args.get('label-a'), b: args.get('label-b') };
	if (labels.a !== undefined && labels.b !== undefined && parseLabel(labels.a).name === parseLabel(labels.b).name) {
		throw new UsageError('Choose different names for --label-a and --label-b');
	}
	for (const [name, label] of Object.entries(labels)) {
		if (label?.trim() === '') throw new UsageError(`--label-${name} needs a name`);
	}
	return labels;
}

export const REPORT_OPTIONS: readonly OptionDefinition[] = [
	{ name: 'text', description: 'Print the report as text. This is the default.' },
	{ name: 'json', description: 'Print the complete report as JSON.' },
	{ name: 'html', value: '<file>', description: 'Also write the report to an HTML file that works offline.' },
	{
		name: 'title',
		value: '<text>',
		description: 'The main heading of the HTML report, such as the name of the application.',
	},
	{
		name: 'issues',
		value: '<file>',
		description:
			'Also write a bug report in Markdown for each likely bug to a file, to paste into issues. It has code and URLs of the application.',
	},
	{ name: 'max-findings', value: '<n>', description: 'How many differences the text shows, or all. Default: 10' },
	{
		name: 'transparent',
		value: '<pattern>',
		isRepeatable: true,
		description:
			'Hide code whose URL, or whose path in a source map, contains this text, in which * stands for anything. What it calls counts as called by its caller. For example node_modules/react. Repeatable.',
	},
	{
		name: 'preset',
		value: '<name>',
		isRepeatable: true,
		description: `Hide the code of a framework that only one version uses. Available: ${Object.keys(PRESETS).join(', ')}`,
	},
];

export const VERDICT_EXIT_CODES: Record<Verdict, number> = { equivalent: 0, diverged: 1, inconclusive: 3 };

/** Undefined for a version that keeps the label of its recordings. */
interface Labels {
	a?: string | undefined;
	b?: string | undefined;
}

export interface ReportOptions {
	format: 'text' | 'json';
	htmlFile: string | undefined;
	title: string | undefined;
	issuesFile: string | undefined;
	maxFindings: number | undefined;
	transparent: TransparentRule | undefined;
	/** Undoes what the framework of a preset changes about values. */
	toOriginalValue: (value: string) => string;
	labels?: Labels;
}

/** Fails for wrong options, so read them before spending minutes on recordings. */
export function readReportOptions(args: ParsedArguments): ReportOptions {
	if (args.has('text') && args.has('json')) throw new UsageError('Choose either --text or --json');
	const isUnlimited = args.get('max-findings') === 'all';
	const htmlFile = args.get('html');
	const issuesFile = args.get('issues');
	const title = args.get('title');
	if (title !== undefined && htmlFile === undefined) throw new UsageError('--title needs --html');
	if (title?.trim() === '') throw new UsageError('--title needs a text');
	for (const file of [htmlFile, issuesFile]) {
		if (file !== undefined) checkWritable(file);
	}
	return {
		format: args.has('json') ? 'json' : 'text',
		htmlFile,
		title,
		issuesFile,
		maxFindings: isUnlimited ? Infinity : args.getNumber('max-findings', { min: 1 }),
		transparent: readTransparentRule(args),
		toOriginalValue: (value) =>
			args.getAll('preset').reduce((original, name) => PRESET_VALUES[name]?.(original) ?? original, value),
	};
}

function checkWritable(file: string): void {
	const exists = existsSync(file);
	if (exists && statSync(file).isDirectory()) throw new UsageError(`Can't write the report to ${file}. It is a folder`);
	const folder = path.dirname(path.resolve(file));
	if (!existsSync(folder)) throw new UsageError(`Can't write the report to ${file}. The folder doesn't exist`);
	try {
		accessSync(exists ? file : folder, constants.W_OK);
	} catch (error) {
		throw new Error(`Can't write the report to ${file}`, { cause: error });
	}
}

function readTransparentRule(args: ParsedArguments): TransparentRule | undefined {
	const rules: TransparentRule[] = args.getAll('preset').map((name) => {
		const create = Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;
		if (create) return create();
		throw new UsageError(`There is no preset ${JSON.stringify(name)}. Available: ${Object.keys(PRESETS).join(', ')}`);
	});
	if (args.has('transparent')) {
		const isTransparent = matchesUrl(args.getAll('transparent'));
		rules.push(({ url }, _, { authoredPath }) => isTransparent(url) || isTransparent(authoredPath() ?? ''));
	}
	if (rules.length === 0) return undefined;
	return (script, fn, code) => rules.some((rule) => rule(script, fn, code));
}

function readAll(folders: readonly string[], label: string | undefined): Recording[] {
	return folders.map((folder) => {
		const recording = readRecording(folder);
		if (label !== undefined) recording.info.label = label;
		return recording;
	});
}

/** Looks for the differences that are gone in recordings with a user who waits before each step. */
type ComparePaused = (folders: { a: string[]; b: string[] }) => void;

/**
 * Compares the recordings in these folders, prints the report, and returns the exit code.
 *
 * @param observe Runs the versions again, and returns the values in the functions with these text hashes.
 */
export async function report(
	a: readonly string[],
	b: readonly string[],
	options: ReportOptions,
	terminal: Terminal,
	observe?: (focus: string[], comparePaused: ComparePaused) => Promise<Observations>,
): Promise<number> {
	const { format, htmlFile, title, issuesFile, maxFindings, transparent, labels } = options;
	const [recordingsA, recordingsB] = [readAll(a, labels?.a), readAll(b, labels?.b)];
	const recordings = [...recordingsA, ...recordingsB];
	const comparison = { ...(transparent && { transparent }) };
	const { report: result, trees } = compareWithTrees(recordingsA, recordingsB, comparison);
	const focus = observe ? focusOf(result, recordingsA, recordingsB) : [];
	if (observe && focus.length > 0) {
		const comparePaused: ComparePaused = (folders) => {
			const paused = compareThoroughly(folders.a.map(readRecording), folders.b.map(readRecording), comparison);
			markTiming(result, paused);
		};
		const hashes = focus.flatMap(({ functions }) => functions.map(({ textHash }) => textHash));
		const observations = await observe(hashes, comparePaused);
		explain(result, focus, observations, recordings, options.toOriginalValue);
	}
	enrichReport(result, recordings);

	terminal.stdout.write(
		format === 'json'
			? formatJson(result)
			: formatText(result, { recordings, ...(maxFindings !== undefined && { maxFindings }) }),
	);
	if (htmlFile !== undefined) {
		// It contains source code of the application, so other users of this computer can't read it.
		writeFileSync(htmlFile, formatHtml(result, { recordings, trees, ...(title !== undefined && { title }) }), {
			mode: 0o600,
		});
	}
	if (issuesFile !== undefined) writeFileSync(issuesFile, formatIssues(result, recordings), { mode: 0o600 });
	return VERDICT_EXIT_CODES[result.verdict];
}
