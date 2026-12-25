/** The options that all commands share which record something. */

import { BROWSER_NAMES } from '../record/browsers.ts';
import type { RecordingOptions, RecordingProgress } from '../record/record.ts';
import { loadScenario } from '../record/scenario.ts';
import type { OptionDefinition, ParsedArguments } from './arguments.ts';
import type { Terminal } from './terminal.ts';
import { matchesUrl } from './url-pattern.ts';

/** What is recorded, and how. */
export const CONTENT_OPTIONS: readonly OptionDefinition[] = [
	{
		name: 'exclude',
		value: '<pattern>',
		isRepeatable: true,
		description:
			"Don't record scripts whose URL contains this text, in which * stands for anything. They run unchanged. Repeatable.",
	},
	{
		name: 'values',
		description:
			'Also record the type or a hash of each return value. A comparison leaves out those of code that runs again and again. Someone could guess short values from their hashes.',
	},
	{
		name: 'real-clock',
		description:
			"Don't change the clock. By default, it stands still while a function runs, so that recordings repeat.",
	},
	{
		name: 'vary-latency',
		description:
			'Delay each response to fetch() and XMLHttpRequest by up to 300 ms, at random. For versions whose servers are not equally fast.',
	},
];

export const BROWSER_OPTIONS: readonly OptionDefinition[] = [
	{
		name: 'browser',
		value: '<name>',
		description: `${BROWSER_NAMES.join(', ')}. chrome is the installed Google Chrome, the others come from Playwright. Default: chromium`,
	},
	{
		name: 'scenario',
		value: '<file>',
		description:
			'A module with a default export that uses the loaded application: async (page) => { … }. It gets a Playwright page. Without it, the recording ends when the application is quiet.',
	},
];

export function readContentOptions(args: ParsedArguments): RecordingOptions {
	return {
		values: args.has('values'),
		virtualClock: !args.has('real-clock'),
		varyLatency: args.has('vary-latency'),
		...(args.has('exclude') && { exclude: matchesUrl(args.getAll('exclude')) }),
	};
}

export async function readBrowserOptions(args: ParsedArguments, terminal: Terminal): Promise<RecordingOptions> {
	const browser = args.getChoice('browser', BROWSER_NAMES);
	const scenario = args.get('scenario');
	return {
		...readContentOptions(args),
		...(browser && { browser }),
		...(scenario !== undefined && { scenario: await loadScenario(scenario) }),
		signal: terminal.signal,
		onProgress: ({ url, run, runs }: RecordingProgress) =>
			void terminal.stderr.write(`Recording ${run} of ${runs}: ${url}\n`),
	};
}
