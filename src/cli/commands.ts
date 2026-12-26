import { statSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_RUNS, defaultFolder, observeBoth, record, recordBoth, recordProxy } from '../record/record.ts';
import { buildCausalTree } from '../trace/causal.ts';
import { buildExecutionTrees } from '../trace/execution.ts';
import { printCausalTree, printExecutionTree } from '../trace/print.ts';
import { printableLines } from '../trace/names.ts';
import { findRecordings, readRecording } from '../trace/recording.ts';
import { UsageError, type CommandDefinition, type ParsedArguments } from './arguments.ts';
import { connectionInstructions } from './connection-instructions.ts';
import { formatLocalTime } from './local-time.ts';
import { BROWSER_OPTIONS, CONTENT_OPTIONS, readBrowserOptions, readContentOptions } from './recording-options.ts';
import { LABEL_OPTIONS, readLabels, readReportOptions, report, REPORT_OPTIONS } from './report-options.ts';
import { writeLines, type Terminal } from './terminal.ts';

export interface Command extends CommandDefinition {
	/** Ctrl+C is how the user ends it, so an error after that isn't a cancellation. */
	endsWithSignal?: boolean;
	/** Returns the exit code. */
	run: (args: ParsedArguments, terminal: Terminal) => Promise<number>;
}

/** Enough to tell which values change from run to run. */
const EXPLAIN_RUNS = 3;

const compareCommand: Command = {
	name: 'compare',
	parameters: ['<urlA>', '<urlB>'],
	summary: 'Record an application in two versions, and report where their executions diverge.',
	details:
		'Records both versions several times and takes turns, because one recording of each would not tell a real difference from a coincidence. A and B should do the same work, for example with and without a framework, or before and after a change.',
	options: [
		...LABEL_OPTIONS,
		{ name: 'runs', value: '<n>', description: `How often to record each version. Default: ${DEFAULT_RUNS}` },
		...BROWSER_OPTIONS,
		{ name: 'out', value: '<folder>', description: 'Where the recordings go. Default: recordings/compare-<time>' },
		{
			name: 'explain',
			description:
				'When the versions diverge, run both again, and show the values that differ in the functions around the first differences. With a scenario, the user waits before each step this time, which shows the differences that are only a race. The report then contains real values of the application, such as texts and URLs.',
		},
		...CONTENT_OPTIONS,
		...REPORT_OPTIONS,
	],
	examples: [
		'compare http://localhost:3000 http://localhost:4000',
		'compare http://localhost:3000 http://localhost:4000 --scenario checkout.mjs --html report.html',
		'compare http://localhost:3000 http://localhost:4000 --label-a native --label-b "web fragment (wf)"',
	],
	async run(args, terminal) {
		const [a = '', b = ''] = args.positionals;
		const reportOptions = readReportOptions(args);
		const runs = args.getNumber('runs', { min: 1 });
		const out = args.get('out') ?? defaultFolder(`compare-${formatLocalTime(new Date())}`);
		const options = await readBrowserOptions(args, terminal);
		const both = { ...options, a, b, labels: readLabels(args), out, ...(runs !== undefined && { runs }) };
		const folders = await recordBoth(both);
		terminal.stderr.write(`The recordings are in ${path.join(out, 'a')} and ${path.join(out, 'b')}\n`);
		if (!args.has('explain')) return report(folders.a, folders.b, reportOptions, terminal);
		const explainRuns = Math.min(runs ?? DEFAULT_RUNS, EXPLAIN_RUNS);
		return report(folders.a, folders.b, reportOptions, terminal, (focus, comparePaused) => {
			terminal.stderr.write('The versions diverge. Running them again to compare the values there\n');
			// Without a scenario, there is no user who could wait.
			return observeBoth({ ...both, runs: explainRuns }, focus, options.scenario && comparePaused);
		});
	},
};

const recordCommand: Command = {
	name: 'record',
	parameters: ['<url>'],
	summary: 'Record how an application executes.',
	details:
		'Opens the URL in a browser with a temporary profile, and prints the folder of each recording. To compare versions with diff, record each one at least 3 times, or better 5 times.',
	options: [
		{ name: 'label', value: '<name>', description: 'Names the version in reports. Default: host and path of the URL' },
		{ name: 'runs', value: '<n>', description: 'How often to record. Default: 1' },
		...BROWSER_OPTIONS,
		{
			name: 'out',
			value: '<folder>',
			description: 'Where the recordings go, each in a folder with the next free number. Default: recordings/<label>',
		},
		...CONTENT_OPTIONS,
	],
	examples: ['record http://localhost:3000 --label before --runs 5', 'record https://example.com --browser firefox'],
	async run(args, terminal) {
		const [url = ''] = args.positionals;
		const label = args.get('label');
		const runs = args.getNumber('runs', { min: 1 });
		const out = args.get('out');
		const folders = await record({
			...(await readBrowserOptions(args, terminal)),
			url,
			...(label !== undefined && { label }),
			...(runs !== undefined && { runs }),
			...(out !== undefined && { out }),
		});
		await writeLines(terminal.stdout, folders);
		return printProblems(folders, terminal) ? 2 : 0;
	},
};

const diffCommand: Command = {
	name: 'diff',
	parameters: ['<folderA>', '<folderB>'],
	summary: 'Compare recordings that already exist.',
	details: 'Each folder is one recording, or has several recordings of the same version in it.',
	options: [...LABEL_OPTIONS, ...REPORT_OPTIONS],
	examples: ['diff recordings/before recordings/after', 'diff recordings/before recordings/after --json > report.json'],
	async run(args, terminal) {
		const [a = '', b = ''] = args.positionals;
		const options = readReportOptions(args);
		const labels = readLabels(args);
		return report(listRecordings(a), listRecordings(b), { ...options, labels }, terminal);
	},
};

const showCommand: Command = {
	name: 'show',
	parameters: ['<recording>'],
	summary: 'Print a recording as a tree of function calls.',
	options: [
		{
			name: 'tree',
			value: '<kind>',
			description:
				'execution: what ran, in this order, by task and microtask. causal: callbacks at the place that asked for them, without anything that depends on timing. Default: execution',
		},
	],
	examples: ['show recordings/before/1', 'show recordings/before/1 --tree causal'],
	async run(args, terminal) {
		const [folder = ''] = args.positionals;
		const tree = args.getChoice('tree', ['execution', 'causal']);
		const [first, ...others] = listRecordings(folder);
		if (others.length > 0) throw new UsageError(`${folder} has several recordings. Choose one, for example ${first}`);
		const recording = readRecording(first!);
		if (tree === 'causal') {
			await writeLines(terminal.stdout, printCausalTree(buildCausalTree(recording)));
			return 0;
		}
		for (const root of buildExecutionTrees(recording)) {
			await writeLines(terminal.stdout, printExecutionTree(root, recording.scripts));
		}
		return 0;
	},
};

const proxyCommand: Command = {
	name: 'proxy',
	parameters: ['[target]'],
	summary: 'Record a browser that you use yourself, until you press Ctrl+C.',
	details:
		'Without a target, it is a proxy for a Chrome with a temporary profile, and records every site. With the address of an application as the target, the application is also available at an address of the proxy, which you can open in any browser.',
	options: [
		{ name: 'port', value: '<n>', description: 'The port on this computer. Default: a free one' },
		{ name: 'label', value: '<name>', description: 'Names the version in reports. Default: proxy' },
		{ name: 'out', value: '<folder>', description: 'Where the recording goes. Default: recordings/<label>' },
		...CONTENT_OPTIONS,
	],
	examples: ['proxy', 'proxy http://localhost:3000 --port 3001'],
	endsWithSignal: true,
	async run(args, terminal) {
		const [target] = args.positionals;
		const port = args.getNumber('port', { min: 1, max: 65_535 });
		const label = args.get('label');
		const out = args.get('out');
		const folder = await recordProxy({
			...readContentOptions(args),
			...(target !== undefined && { target }),
			...(port !== undefined && { port }),
			...(label !== undefined && { label }),
			...(out !== undefined && { out }),
			signal: terminal.signal,
			onListening: (proxy) => void terminal.stderr.write(connectionInstructions(proxy, target)),
		});
		await writeLines(terminal.stdout, [folder]);
		return 0;
	},
};

/** Prints what makes the recordings less faithful. Returns true if the scenario failed in all of them. */
function printProblems(folders: readonly string[], { stderr }: Terminal): boolean {
	const infos = folders.map((folder) => readRecording(folder).info);
	const warnings = new Set(infos.flatMap((info) => info.warnings));
	for (const warning of warnings) stderr.write(`Warning: ${printableLines(warning)}\n`);
	const errors = infos.flatMap(({ scenarioError }) => scenarioError ?? []);
	if (errors.length === 0) return false;
	stderr.write(
		`Error: The scenario failed in ${errors.length} of ${infos.length} recordings. ${printableLines(errors[0]!)}\n`,
	);
	return errors.length === infos.length;
}

function listRecordings(folder: string): string[] {
	const stats = statSync(folder, { throwIfNoEntry: false });
	if (!stats) throw new Error(`The folder ${folder} doesn't exist`);
	if (!stats.isDirectory()) throw new Error(`${folder} isn't a folder`);
	const recordings = findRecordings(folder);
	if (recordings.length === 0) throw new Error(`There are no recordings in ${folder}`);
	return recordings;
}

export const COMMANDS: readonly Command[] = [compareCommand, recordCommand, diffCommand, showCommand, proxyCommand];
