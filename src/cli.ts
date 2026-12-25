#!/usr/bin/env node
import { constants } from 'node:os';
import { runCommandLine } from './cli/run.ts';
import { Interruption } from './cli/terminal.ts';

const abortController = new AbortController();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	// It's only handled once, so the next Ctrl+C ends the process right away. The exit code is what shells expect.
	process.once(name, () => abortController.abort(new Interruption(128 + constants.signals[name])));
}
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
	// The reader has seen enough, for example `head`.
	if (error.code === 'EPIPE') process.exit();
	throw error;
});

process.exitCode = await runCommandLine(process.argv.slice(2), {
	stdout: process.stdout,
	stderr: process.stderr,
	signal: abortController.signal,
});
