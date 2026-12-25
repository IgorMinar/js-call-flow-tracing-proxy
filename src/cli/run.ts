/** The command line, apart from what belongs to the process. */

import { TOOL_NAME, TOOL_VERSION } from '../tool.ts';
import { printableLines } from '../trace/names.ts';
import { formatCommandHelp, formatTable, parseArguments, UsageError } from './arguments.ts';
import { COMMANDS } from './commands.ts';
import { Interruption, type Terminal } from './terminal.ts';

const EXIT_CODES = [
	['0', 'The versions are equivalent, or the command did its work.'],
	['1', 'The versions diverge.'],
	['2', 'Something went wrong.'],
	['3', 'Inconclusive: for example, there are not enough recordings to compare.'],
	['130', 'Canceled with Ctrl+C.'],
	['129, 143', 'Canceled by the system, for example because the terminal was closed.'],
] as const;

/**
 * Runs a command and returns the exit code.
 *
 * ```ts
 * process.exitCode = await runCommandLine(['diff', 'recordings/a', 'recordings/b'], terminal);
 * ```
 */
export async function runCommandLine(args: readonly string[], terminal: Terminal): Promise<number> {
	const { stdout, stderr, signal } = terminal;
	const [name, ...rest] = args;
	const command = COMMANDS.find((candidate) => candidate.name === name);
	const options = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
	const isHelp = (arg: string | undefined): boolean => arg === '--help' || arg === '-h';

	if (isHelp(name)) {
		stdout.write(formatHelp());
		return 0;
	}
	if (name === '--version') {
		stdout.write(`${TOOL_VERSION}\n`);
		return 0;
	}
	if (!command) {
		const problem = name === undefined ? 'Which command?' : `There is no command ${JSON.stringify(name)}.`;
		stderr.write(`${problem}\n\n${formatHelp()}`);
		return 2;
	}
	if (options.some(isHelp)) {
		stdout.write(formatCommandHelp(TOOL_NAME, command));
		return 0;
	}

	try {
		return await command.run(parseArguments(command, rest), terminal);
	} catch (error) {
		if (signal.aborted && !command.endsWithSignal) {
			stderr.write('Canceled.\n');
			return signal.reason instanceof Interruption ? signal.reason.exitCode : 130;
		}
		stderr.write(`Error: ${printableLines(describeError(error))}\n`);
		if (error instanceof UsageError) stderr.write(`See ${TOOL_NAME} ${command.name} --help\n`);
		return 2;
	}
}

function formatHelp(): string {
	return `Records how a web application executes, and finds the place where two versions of it diverge.

Usage: ${TOOL_NAME} <command> [options]

Commands:
${formatTable(COMMANDS.map(({ name, parameters, summary }) => [[name, ...parameters].join(' '), summary])).join('\n')}

Options:
${formatTable([
	['--help', 'Show this help, or the help of a command.'],
	['--version', 'Show the version.'],
]).join('\n')}

Exit codes:
${formatTable(EXIT_CODES).join('\n')}

Example:
  ${TOOL_NAME} compare http://localhost:3000 http://localhost:4000
`;
}

function describeError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { message, cause, stack } = error;
	// An internal error, which someone has to find.
	if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) {
		return stack ?? message;
	}
	return cause === undefined ? message : `${message}\nCause: ${describeError(cause)}`;
}
