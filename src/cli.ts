#!/usr/bin/env node
import { constants } from 'node:os';
import { isInRange } from './cli/node-version.ts';
import { Interruption } from './cli/terminal.ts';
import { SUPPORTED_NODE, TOOL_NAME } from './tool.ts';

if (!isInRange(process.versions.node, SUPPORTED_NODE)) {
	process.stderr.write(`Error: ${TOOL_NAME} needs Node.js ${SUPPORTED_NODE}, and this is ${process.versions.node}\n`);
	process.exit(2);
}
// Not before the check, because a dependency can end the process itself when it doesn't support this version.
const { runCommandLine } = await import('./cli/run.ts');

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
