// cspell:ignore ACAA ADAA

import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { TOOL_NAME, TOOL_VERSION } from '../tool.ts';
import { writeRecording } from '../trace/recording.ts';
import { writeTraceWith } from '../trace/testing/written-recording.ts';
import type { Recording } from '../trace/types.ts';
import { runCommandLine } from './run.ts';
import { Interruption } from './terminal.ts';

let folder: string;
beforeEach(() => {
	folder = mkdtempSync(path.join(tmpdir(), 'cli-'));
});
afterEach(() => {
	rmSync(folder, { recursive: true, force: true });
});

interface Result {
	exitCode: number;
	stdout: string;
	stderr: string;
}

async function run(...args: string[]): Promise<Result> {
	const [stdout, stderr] = [new PassThrough(), new PassThrough()];
	const output = Promise.all([text(stdout), text(stderr)]);
	const exitCode = await runCommandLine(args, { stdout, stderr, signal: new AbortController().signal });
	stdout.end();
	stderr.end();
	const [out, error] = await output;
	return { exitCode, stdout: out, stderr: error };
}

/** The top level of `app.js` calls these functions. */
function createRecording(...calls: string[]): Recording {
	const scripts = [{ functions: ['load', 'show', 'hide'] }];
	const lines = calls.flatMap((name) => [`>${name}`, '<']);
	return writeTraceWith({ scripts }, 'T script 0 0 1 0', '>app.js', ...lines, '<', '.');
}

/** Writes the same recording several times, and returns the folder. */
function writeRecordings(name: string, recording: Recording, count: number = 3): string {
	for (let run = 1; run <= count; run++) writeRecording(path.join(folder, name, String(run)), recording);
	return path.join(folder, name);
}

describe('labels', () => {
	it('names the versions in the report', async () => {
		const [a, b] = [writeRecordings('a', createRecording('show')), writeRecordings('b', createRecording('hide'))];
		const labels = ['--label-a', 'native', '--label-b', 'as a web fragment'];
		const { stdout } = await run('diff', a, b, ...labels);
		expect(stdout).toContain('"native" calls `show`, but "as a web fragment" calls `hide`');
		expect(JSON.parse((await run('diff', a, b, ...labels, '--json')).stdout)).toMatchObject({
			a: { label: 'native' },
			b: { label: 'as a web fragment' },
		});
	});

	it.each([
		['the same name twice', ['--label-a', 'x', '--label-b', 'x (y)'], 'different names'],
		['an empty name', ['--label-b', ' '], '--label-b needs a name'],
		['a title without an HTML report', ['--title', 'Shop'], '--title needs --html'],
	])('fails for %s', async (_, labels, message) => {
		const { exitCode, stderr } = await run('diff', folder, folder, ...labels);
		expect(exitCode).toBe(2);
		expect(stderr).toContain(message);
	});
});

describe('help', () => {
	it('lists the commands and the exit codes', async () => {
		const { exitCode, stdout } = await run('--help');
		expect(exitCode).toBe(0);
		for (const name of ['compare', 'record', 'diff', 'show', 'proxy']) expect(stdout).toContain(`\n  ${name} `);
		expect(stdout).toMatch(/\n  3 +Inconclusive/);
		expect((await run('-h')).stdout).toBe(stdout);
	});

	it.each(['compare', 'record', 'diff', 'show', 'proxy'])('describes %s in lines that fit', async (command) => {
		const { exitCode, stdout } = await run(command, '--help');
		expect(exitCode).toBe(0);
		expect(stdout).toContain(`Usage: ${TOOL_NAME} ${command} `);
		const options = stdout.slice(0, stdout.indexOf('Examples:'));
		expect(options.split('\n').filter((line) => line.length > 100)).toEqual([]);
	});

	it.each([['--help'], ['diff', '--help']])('fits into a narrow terminal: %s %s', async (...args) => {
		const stdout = Object.assign(new PassThrough(), { columns: 60 });
		const terminal = { stdout, stderr: new PassThrough(), signal: new AbortController().signal };
		expect(await runCommandLine(args, terminal)).toBe(0);
		const lines = (stdout.setEncoding('utf8').read() as string).split('\n');
		// Commands stay in one line, so that they can be copied.
		expect(lines.filter((line) => line.length > 60 && !line.includes(TOOL_NAME))).toEqual([]);
	});

	it('goes to stderr after a mistake', async () => {
		expect(await run()).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining('Which command?') });
		// Without the whole help, which would push the mistake off the screen.
		expect(await run('play')).toEqual({
			exitCode: 2,
			stdout: '',
			stderr: `Error: There is no command "play". It's one of: compare, record, diff, show, proxy\nSee ${TOOL_NAME} --help\n`,
		});
	});

	it('shows the version', async () => {
		expect(await run('--version')).toEqual({ exitCode: 0, stdout: `${TOOL_VERSION}\n`, stderr: '' });
	});
});

describe('diff', () => {
	it('exits with the verdict', async () => {
		const a = writeRecordings('a', createRecording('load', 'show'));
		const same = writeRecordings('same', createRecording('load', 'show'));
		const other = writeRecordings('other', createRecording('load', 'hide'));
		const single = writeRecordings('single', createRecording('load', 'hide'), 1);

		expect(await run('diff', a, same)).toMatchObject({
			exitCode: 0,
			stdout: expect.stringContaining('\nverdict: equivalent\n'),
			stderr: '',
		});
		const diverged = await run('diff', a, other);
		expect(diverged.exitCode).toBe(1);
		expect(diverged.stdout).toContain('\nverdict: diverged\n');
		expect(diverged.stdout).toContain('\n#1 replaced, start here\n');
		expect(await run('diff', a, single)).toMatchObject({
			exitCode: 3,
			stdout: expect.stringContaining('\nverdict: inconclusive\n'),
		});
	});

	it('says in which file something is wrong, without control characters', async () => {
		const a = writeRecordings('a', createRecording('load'));
		const file = path.join(a, '2', 'trace.txt');
		writeFileSync(file, 'trace 1\n@0\n\u009B31m\n');
		expect(await run('diff', a, a)).toEqual({
			exitCode: 2,
			stdout: '',
			stderr: `Error: Can't read ${file}\nCause: Invalid line 3 in the trace: "\uFFFD31m"\n`,
		});
	});

	it('checks the file for the report before it does anything', async () => {
		const a = writeRecordings('a', createRecording('load'));
		const missing = path.join(folder, 'missing', 'report.html');
		expect(await run('diff', a, a, '--html', missing)).toMatchObject({
			exitCode: 2,
			stdout: '',
			stderr: expect.stringContaining(`Can't write the report to ${missing}. The folder doesn't exist\n`),
		});
		expect((await run('diff', a, a, '--html', folder)).stderr).toContain('It is a folder');
		// Nothing is recorded, either.
		const out = path.join(folder, 'recordings');
		await run('compare', 'http://localhost:1', 'http://localhost:1', '--html', missing, '--out', out);
		expect(existsSync(out)).toBe(false);
	});

	it('prints JSON, and writes HTML', async () => {
		const a = writeRecordings('a', createRecording('load', 'show'));
		const b = writeRecordings('b', createRecording('load'));
		const html = path.join(folder, 'report.html');
		const { exitCode, stdout } = await run('diff', a, b, '--json', '--html', html);
		expect(exitCode).toBe(1);
		expect(JSON.parse(stdout)).toMatchObject({ version: 1, verdict: 'diverged', findings: [{ kind: 'missing' }] });
		expect(readFileSync(html, 'utf8')).toMatch(/^<!doctype html>/i);
		if (process.platform !== 'win32') expect(statSync(html).mode & 0o777).toBe(0o600);
	});

	it('hides what is transparent', async () => {
		const a = writeRecordings('a', createRecording('load', 'show'));
		const b = writeRecordings('b', createRecording('load'));
		expect((await run('diff', a, b, '--transparent', '/other.js')).exitCode).toBe(1);
		// Nothing is left to compare.
		expect((await run('diff', a, b, '--transparent', '/app.js')).exitCode).toBe(3);
		expect((await run('diff', a, b, '--preset', 'web-fragments')).exitCode).toBe(1);
	});

	it('hides code by its path in a source map', async () => {
		// In the bundle, `load` is in line 2, `show` in line 3 and `hide` in line 4.
		const sources = ['../src/load.js', '../node_modules/library/show.js'];
		const map = JSON.stringify({ version: 3, sources, names: [], mappings: ';AAAA;ACAA;ADAA' });
		const withMap = (...calls: string[]): Recording => ({ ...createRecording(...calls), readSourceMap: () => map });
		const a = writeRecordings('a', withMap('load', 'show'));
		const b = writeRecordings('b', withMap('load'));
		expect((await run('diff', a, b)).exitCode).toBe(1);
		expect((await run('diff', a, b, '--transparent', 'src/')).exitCode).toBe(1);
		expect((await run('diff', a, b, '--transparent', 'node_modules/library')).exitCode).toBe(0);
	});

	it('limits the findings of the text', async () => {
		const a = writeRecordings('a', createRecording('load', 'show', 'hide'));
		const b = writeRecordings('b', createRecording('show'));
		const limited = await run('diff', a, b, '--max-findings', '1');
		expect(limited.stdout).toContain('left out: 1 finding.');
		expect((await run('diff', a, b, '--max-findings', 'all')).stdout).not.toContain('left out');
	});
});

describe('show', () => {
	it('prints both kinds of trees', async () => {
		const recordings = writeRecordings('a', createRecording('load', 'show'));
		const execution = await run('show', path.join(recordings, '1'));
		expect(execution.exitCode).toBe(0);
		expect(execution.stdout).toContain('\n    turn script\n');
		const causal = await run('show', path.join(recordings, '1'), '--tree', 'causal');
		expect(causal.stdout).toBe('script app.js\n load (app.js)\n show (app.js)\n');
	});

	it('asks which one to show if there are several', async () => {
		const recordings = writeRecordings('a', createRecording('load'));
		const { exitCode, stderr } = await run('show', recordings);
		expect(exitCode).toBe(2);
		expect(stderr).toContain(`Choose one, for example ${path.join(recordings, '1')}`);
	});
});

describe('mistakes', () => {
	it.each([
		[['diff', 'a'], 'diff needs <folderB>'],
		[['diff', 'a', 'b', '--text', '--json'], 'Choose either --text or --json'],
		[['diff', 'a', 'b', '--preset', 'toString'], 'There is no preset "toString". Available: web-fragments'],
		[['compare', 'x', 'y', '--runs', '0'], '--runs needs a whole number of at least 1'],
		[['compare', 'x', 'y', '--max-findings', 'none'], '--max-findings needs a whole number of at least 1'],
		[['compare', 'localhost:3000', 'y'], '"localhost:3000" isn\'t an address that starts with http:// or https://'],
		[['record', 'http://localhost', '--browser', 'opera'], '--browser can\'t be "opera"'],
		[['record', 'http://localhost', '--scenario', 'missing.js'], "The scenario missing.js doesn't exist"],
		[['proxy', 'localhost'], '"localhost" isn\'t an address that starts with http:// or https://'],
	])('are explained: %j', async (args, message) => {
		const { exitCode, stdout, stderr } = await run(...args);
		expect(exitCode).toBe(2);
		expect(stdout).toBe('');
		expect(stderr).toContain(`Error: ${message}`);
	});

	it.each([
		['localhost:3000', 'http://localhost:4000'],
		['http://localhost:3000', 'localhost:4000'],
	])('in an address are found before anything is recorded: %s %s', async (a, b) => {
		const out = path.join(folder, 'recordings');
		const { exitCode, stderr } = await run('compare', a, b, '--out', out);
		expect(exitCode).toBe(2);
		expect(stderr).toMatch(/^Error: "localhost:\d+" isn't an address/);
		expect(existsSync(out)).toBe(false);
	});

	it('are explained with the folder that is wrong', async () => {
		const missing = path.join(folder, 'missing');
		expect(await run('diff', missing, missing)).toEqual({
			exitCode: 2,
			stdout: '',
			stderr: `Error: The folder ${missing} doesn't exist\n`,
		});
		expect(await run('show', folder)).toMatchObject({ stderr: `Error: There are no recordings in ${folder}\n` });
		const file = path.join(folder, 'report.html');
		writeFileSync(file, '');
		expect(await run('show', file)).toMatchObject({ exitCode: 2, stderr: `Error: ${file} isn't a folder\n` });
	});
});

it.each([130, 143, 129])('exits with %i when the system or the user cancels it', async (code) => {
	const stderr = new PassThrough();
	const terminal = { stdout: new PassThrough(), stderr, signal: AbortSignal.abort(new Interruption(code)) };
	const out = path.join(folder, 'recordings');
	expect(await runCommandLine(['record', 'http://localhost:1', '--out', out], terminal)).toBe(code);
	expect(stderr.setEncoding('utf8').read()).toContain('Canceled.\n');
	expect(existsSync(out)).toBe(false);
});

it('says why the proxy recorded nothing when the user ends it', async () => {
	const [stdout, stderr] = [new PassThrough(), new PassThrough()];
	const controller = new AbortController();
	const out = path.join(folder, 'recordings');
	const output = text(stderr);
	const exitCode = runCommandLine(['proxy', '--out', out], { stdout, stderr, signal: controller.signal });
	await once(stderr, 'data');
	controller.abort(new Interruption(130));
	expect(await exitCode).toBe(2);
	stderr.end();
	expect(await output).toMatch(/\nError: Nothing was recorded, because no page was opened through the proxy\n$/);
});

it.each(['127.0.0.1', '::1'])('says that another program has the port of the proxy on %s', async (address) => {
	const other = createServer().listen(0, address);
	onTestFinished(() => void other.close());
	await once(other, 'listening');
	const { port } = other.address() as AddressInfo;
	expect(await run('proxy', 'http://localhost:1', '--port', String(port), '--out', folder)).toEqual({
		exitCode: 2,
		stdout: '',
		stderr: `Error: Another program already uses port ${port}\nCause: listen EADDRINUSE: address already in use ${address}:${port}\n`,
	});
});

it('has the name of the command in package.json', () => {
	const { bin } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { bin: object };
	expect(bin).toEqual({ [TOOL_NAME]: './dist/cli.js' });
});
