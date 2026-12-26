/** Runs the built command line, like a user does. */

import { exec, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { startOrigin } from '../../src/proxy/testing/origin.ts';
import { startBrowser, type BrowserName } from '../../src/record/browsers.ts';
import { record } from '../../src/record/record.ts';
import { readRecording } from '../../src/trace/recording.ts';
import { serveFiles, startApp, type AppServer } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const TIMEOUT = 60_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanUp of cleanups.splice(0).reverse()) await cleanUp();
});

interface Result {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

interface RunningCommand {
	process: ChildProcess;
	/** Resolves with the output that matches. */
	waitForStderr: (pattern: RegExp) => Promise<RegExpExecArray>;
	result: Promise<Result>;
}

interface ProcessOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

function start(...args: string[]): RunningCommand;
function start(options: ProcessOptions, ...args: string[]): RunningCommand;
function start(first: string | ProcessOptions, ...rest: string[]): RunningCommand {
	const [options, args] = typeof first === 'string' ? [{}, [first, ...rest]] : [first, rest];
	const process = spawn(globalThis.process.execPath, [CLI, ...args], {
		...options,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	cleanups.push(() => process.kill('SIGKILL'));
	let written = '';
	process.stderr.setEncoding('utf8').on('data', (chunk: string) => (written += chunk));
	const result = Promise.all([text(process.stdout), once(process, 'close')]).then(([stdout]) => ({
		exitCode: process.exitCode,
		stdout,
		stderr: written,
	}));
	return {
		process,
		result,
		async waitForStderr(pattern) {
			for (;;) {
				const match = pattern.exec(written);
				if (match) return match;
				if (process.exitCode !== null) throw new Error(`The command ended: ${written}`);
				await Promise.race([once(process.stderr, 'data'), once(process, 'close')]);
			}
		},
	};
}

const run = async (command: string, ...args: string[]): Promise<Result> => start(command, ...args).result;

async function startWidgets(...args: Parameters<typeof startApp> extends [unknown, ...infer Rest] ? Rest : never) {
	const app: AppServer = await startApp('widgets', ...args);
	cleanups.push(() => app.close());
	return app;
}

describe('The command line in chromium', () => {
	const inFolder = useTemporaryFolder();

	it('compares two versions, and writes a report that works offline', { timeout: TIMEOUT }, async () => {
		const scenario = inFolder('scenario.ts');
		await writeFile(
			scenario,
			`import type { Page } from 'playwright-core';
			export default async (page: Page): Promise<void> => page.click('#open');`,
		);
		const a = await startWidgets();
		const b = await startWidgets({ edit: { file: 'app.js', from: '\t\tthis.draw();\n', to: '' } });
		const [html, out] = [inFolder('report.html'), inFolder('compared')];
		const options = ['--runs', '3', '--scenario', scenario, '--html', html, '--out', out];
		const { exitCode, stdout, stderr } = await run('compare', a.url, b.url, ...options);

		expect(stderr).toContain(`Recording 1 of 3: ${a.url}\n`);
		expect(stdout).toContain('\nverdict: diverged\n');
		expect(stdout).toContain('\n  what: In `load`, only A calls `draw`\n');
		expect(stdout).toContain('> 185 | \t\tthis.draw();');
		expect(exitCode).toBe(1);
		expect(await readdir(out)).toEqual(['a', 'b']);
		expect(await readdir(inFolder('compared', 'b'))).toEqual(['1', '2', '3']);

		const { context, close } = await startBrowser({ name: 'chromium' });
		cleanups.push(close);
		const page = await context.newPage();
		await page.goto(pathToFileURL(html).href);
		await page.getByText('only A calls draw').first().waitFor();
	});

	it(
		'explains a difference with the values behind it, and keeps no recording with them',
		{ timeout: TIMEOUT },
		async () => {
			const code = `function find(selector) { return document.querySelector(selector); }
function start() { if (find('#new')) greet(); }
function greet() {}
start();`;
			const [a, b] = await Promise.all(
				['new', 'old'].map((id) =>
					startOrigin({ '/': { body: `<!doctype html><p id="${id}"></p><script>${code}</script>` } }),
				),
			);
			cleanups.push(
				() => a!.close(),
				() => b!.close(),
			);
			const [html, out] = [inFolder('explained.html'), inFolder('explained')];
			const urls = [a, b].map((origin) => `http://localhost:${origin!.port}/`);
			const options = ['--explain', '--runs', '3', '--html', html, '--out', out];
			const { exitCode, stdout, stderr } = await run('compare', ...urls, ...options);

			expect(stderr).toContain('Running them again to compare the values there\n');
			expect(stdout).toContain(
				`    \`document.querySelector(selector)\` (${new URL(urls[0]!).host}/ (inline script):1:73), in \`find\`\n      a: <p#new>\n      b: null\n`,
			);
			expect(stdout).toContain(
				'    | \tassert_equals(document.querySelector("#new"), document.getElementById("new"));\n',
			);
			expect(exitCode).toBe(1);
			expect(await readdir(out)).toEqual(['a', 'b']);

			const { context, close } = await startBrowser({ name: 'chromium' });
			cleanups.push(close);
			const page = await context.newPage();
			await page.goto(pathToFileURL(html).href);
			await page.locator('.value .change.a', { hasText: '<p#new>' }).first().waitFor();
		},
	);

	it('says which condition decided about a call, or that another function runs', { timeout: TIMEOUT }, async () => {
		const files = {
			'/history.js': { body: 'const shop = { push(url) { this.url = url; } };' },
			'/wrapper.js': { body: 'const { push } = shop; shop.push = (url) => { shop.wrapped = url; };' },
			'/app.js': {
				body: `function open(dialog) { if (!dialog?.hidden) show(); }
function show() {}
function visit(url) { shop.push(url); }
open(document.querySelector('p'));
visit(location.pathname);`,
			},
		};
		const page = (attribute: string, script: string): string =>
			`<!doctype html><p ${attribute}></p><script src="/history.js"></script>${script}<script src="/app.js"></script>`;
		const [a, b] = await Promise.all([
			startOrigin({ '/': { body: page('', '') }, ...files }),
			startOrigin({ '/': { body: page('hidden', '<script src="/wrapper.js"></script>') }, ...files }),
		]);
		cleanups.push(
			() => a!.close(),
			() => b!.close(),
		);
		const urls = [a, b].map((origin) => `http://localhost:${origin!.port}/`);
		const options = ['--explain', '--runs', '3', '--transparent', '/wrapper.js', '--out', inFolder('reasons')];
		const { stdout } = await run('compare', ...urls, ...options);
		expect(stdout).toContain('\n  reason: decided by `dialog?.hidden` (/app.js:1:30): `false` in A, `true` in B\n');
		expect(stdout).toContain(
			'\n  reason: both versions get to the call of `shop.push` (/app.js:3:23), but in B, it runs another function: `shop.push` (/wrapper.js:1:36)\n',
		);
		expect(stdout).toContain(
			"\n  next: Find out why `shop.push` is another function in B. There, it's `shop.push` (/wrapper.js:1:36).\n",
		);
	});

	it('compares the steps of a loop, and uses the names from the user', { timeout: TIMEOUT }, async () => {
		const code = `
function visit(node) {}
function up(node) {
	while (node) {
		visit(node);
		node = node.parentNode;
	}
}
up(document.querySelector('p'));`;
		const [a, b] = await Promise.all(
			['<main><p></p></main>', '<main><section><p></p></section></main>'].map((content) =>
				startOrigin({ '/': { body: `<!doctype html>${content}<script>${code}</script>` } }),
			),
		);
		cleanups.push(
			() => a!.close(),
			() => b!.close(),
		);
		const out = inFolder('steps');
		const urls = [a, b].map((origin) => `http://localhost:${origin!.port}/`);
		const labels = ['--label-a', 'before', '--label-b', 'with a section'];
		const { stdout } = await run('compare', ...urls, '--explain', '--out', out, ...labels);
		expect(stdout).toContain('  counts: 5 times in "before", 6 times in "with a section"\n');
		expect(stdout).toContain(
			[
				'      a, step 1: <main>',
				'      b, step 1: <section>',
				'      a, step 2: <body>',
				'      b, step 2: <main>',
			].join('\n'),
		);
		expect(stdout).toContain('      a, step 6: (not reached)\n      b, step 6: null\n');

		const renamed = await run('diff', `${out}/a`, `${out}/b`, '--label-b', 'after');
		expect(renamed.stdout).toContain('  counts: 5 times in "before", 6 times in "after"\n');
	});

	it('tells likely bugs from races, and writes an issue for each', { timeout: TIMEOUT }, async () => {
		// In B, a fast click comes before what the mouse starts is done. And B loads its script too late.
		const page = (
			script: string,
			delay: number,
		): string => `<!doctype html><body data-delay="${delay}"><button>Open</button><script>
			const button = document.querySelector('button');
			const { delay } = document.body.dataset;
			let isReady = delay === '0';
			function warm() { setTimeout(function ready() { isReady = true; }, delay); }
			function open() { if (isReady) show(); else wait(); }
			function show() {}
			function wait() {}
			button.addEventListener('mouseover', warm);
			button.addEventListener('click', open);
		</script>${script}`;
		const app = { '/app.js': { body: 'function start() {} addEventListener("load", start);' } };
		const late = `<script>addEventListener('load', () => setTimeout(() => {
			document.body.append(Object.assign(document.createElement('script'), { src: '/app.js' }));
		}))</script>`;
		const [a, b] = await Promise.all([
			startOrigin({ '/': { body: page('<script src="/app.js"></script>', 0) }, ...app }),
			startOrigin({ '/': { body: page(late, 200) }, ...app }),
		]);
		cleanups.push(
			() => a!.close(),
			() => b!.close(),
		);
		const scenario = inFolder('click.mjs');
		await writeFile(scenario, `export default (page) => page.click('button');`);
		const issues = inFolder('issues.md');
		const urls = [a, b].map((origin) => `http://localhost:${origin!.port}/`);
		const options = [
			'--scenario',
			scenario,
			'--explain',
			'--runs',
			'3',
			'--issues',
			issues,
			'--out',
			inFolder('races'),
		];
		const { stdout, exitCode } = await run('compare', ...urls, ...options);

		expect(exitCode).toBe(1);
		expect(stdout).toContain('\n  too late: in B, `load` had already happened when the listener was added\n');
		expect(stdout).toMatch(/what: In `open`, .*\n(?: {2}.*\n)*? {2}doubt: it doesn't happen when the user waits/);
		const written = await readFile(issues, 'utf8');
		expect(written).toContain(', A and B both schedule `start`, but it runs only in A\n');
		expect(written).not.toContain('`open`');
	});

	it('records, compares and shows in separate steps', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const [before, after] = [inFolder('before'), inFolder('after')];
		const recorded = await run('record', app.url, '--runs', '3', '--out', before, '--exclude', '/labels.js');
		expect(recorded.exitCode).toBe(0);
		expect(recorded.stdout.trim().split('\n')).toEqual(['1', '2', '3'].map((name) => `${before}/${name}`));
		await run('record', app.url, '--runs', '3', '--out', after, '--exclude', '/labels.js', '--label', 'after');
		// More recordings can be added later.
		expect((await run('record', app.url, '--out', after)).stdout).toBe(`${after}/4\n`);

		const { exitCode, stdout } = await run('diff', before, after, '--json');
		expect(JSON.parse(stdout)).toMatchObject({ verdict: 'equivalent', a: { label: new URL(app.url).host } });
		expect(exitCode).toBe(0);

		const shown = await run('show', `${before}/1`, '--tree', 'causal');
		expect(shown.stdout).toContain(' animate (app.js)\n');
		expect(shown.stdout).not.toContain('labels.js');
	});

	it('records HTTPS applications with a strict policy, and keeps their source maps', { timeout: TIMEOUT }, async () => {
		const map = JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' });
		const origin = await startOrigin({
			'/': {
				headers: {
					'content-security-policy': "default-src 'none'; script-src 'self'; require-trusted-types-for 'script'",
				},
				body: '<!doctype html><script src="/app.js"></script>',
			},
			'/app.js': { headers: { sourcemap: '/app.js.map' }, body: 'function start() {} start();' },
			'/app.js.map': { type: 'application/json', body: map },
		});
		cleanups.push(() => origin.close());
		const out = inFolder('https');
		const { exitCode, stderr } = await run('record', `https://localhost:${origin.securePort}/`, '--out', out);
		expect(exitCode).toBe(0);
		expect(stderr).not.toContain('Error');
		const recording = readRecording(`${out}/1`);
		const { info, scripts } = recording;
		expect(info.incomplete).toBe(false);
		expect(scripts).toMatchObject([{ url: `https://localhost:${origin.securePort}/app.js`, functions: [{}, {}] }]);
		expect(recording.readSourceMap(scripts[0]!.hash)).toBe(map);
	});

	it('can delay responses at random', { timeout: TIMEOUT }, async () => {
		// The chance that ten delays of up to 300 ms are all shorter than 30 ms is 1 in 10 billion.
		const code = `
			const load = async () => {
				const start = performance.now();
				await (await fetch('/data')).text();
				return performance.now() - start;
			};
			function wasDelayed() {}
			Promise.all(Array.from({ length: 10 }, load)).then((times) => Math.max(...times) > 30 && wasDelayed());`;
		const origin = await startOrigin({
			'/': { body: '<!doctype html><script src="/app.js"></script>' },
			'/app.js': { body: code },
			'/data': { type: 'application/json', body: '{}' },
		});
		cleanups.push(() => origin.close());
		const out = inFolder('delayed');
		await run('record', `http://127.0.0.1:${origin.port}/`, '--out', out, '--real-clock', '--vary-latency');
		expect((await run('show', `${out}/1`)).stdout).toContain('wasDelayed (app.js:');
		expect(readRecording(`${out}/1`).info.options).toEqual({ virtualClock: false, values: false, varyLatency: true });
	});

	it('explains why an application cannot be recorded', { timeout: TIMEOUT }, async () => {
		const app = await startApp('widgets');
		await app.close();
		const out = inFolder('failed');
		const { exitCode, stdout, stderr } = await run('record', app.url, '--out', out);
		expect(exitCode).toBe(2);
		expect(stdout).toBe('');
		expect(stderr).toContain(`Error: The tracing proxy can't load ${app.url}.`);
		expect(await readdir(out)).toEqual([]);
	});

	it('says how to install the browser that it needs', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: inFolder('browsers') };
		const { exitCode, stderr } = await start({ env }, 'record', app.url, '--out', inFolder('uninstalled')).result;
		expect(exitCode).toBe(2);
		const [, command = ''] = /^Error: chromium isn't installed\. Install it with: (.*)$/m.exec(stderr) ?? [];
		const [, missing] = /Executable doesn't exist at (.*?-\d+)\//.exec(stderr) ?? [];
		const { stdout } = await promisify(exec)(`${command} --dry-run`, { env });
		expect(stdout).toContain(`Install location:    ${missing}\n`);
		// Playwright's own advice doesn't work here.
		expect(stderr).not.toContain('playwright install');
	});

	it('refuses versions of Node.js that it does not work with, before it loads anything else', async () => {
		const code = `
			import { registerHooks } from 'node:module';
			Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '18.20.8' } });
			registerHooks({
				resolve(specifier, context, next) {
					// Some of them end the process in such a version.
					if (!/^(node|file|\\.{0,2}\\/|data):?/.test(specifier)) throw new Error('loaded ' + specifier);
					return next(specifier, context);
				},
			});`;
		const env = { ...process.env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(code)}` };
		const { exitCode, stderr } = await start({ env }, '--help').result;
		expect(stderr).toMatch(/^Error: \S+ needs Node\.js \^22.*, and this is 18\.20\.8\n$/);
		expect(exitCode).toBe(2);
	});

	it('stops on Ctrl+C, and leaves nothing unfinished', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const out = inFolder('canceled');
		const command = start('record', app.url, '--runs', '9', '--out', out);
		await command.waitForStderr(/2 of 9/);
		command.process.kill('SIGINT');
		const { exitCode, stderr } = await command.result;
		expect(stderr).toContain('Canceled.\n');
		expect(exitCode).toBe(130);
		expect(await readdir(out)).toEqual(['1']);
	});

	it('compares what an application did until the scenario failed', { timeout: TIMEOUT }, async () => {
		const scenario = inFolder('failing.ts');
		await writeFile(
			scenario,
			`import type { Page } from 'playwright-core';
			export default async (page: Page): Promise<void> => {
				await page.waitForSelector('.panel, #open', { timeout: 500 });
				await page.click('#open', { timeout: 500 });
			};`,
		);
		const a = await startWidgets();
		const b = await startWidgets({ edit: { file: 'index.html', from: 'id="open"', to: 'id="opened" class="panel"' } });
		const options = ['--runs', '3', '--scenario', scenario];
		const compared = await run('compare', a.url, b.url, ...options, '--out', inFolder('half'));
		expect(compared.stdout).toMatch(
			/The scenario failed in none of A, and in 3 of 3 recordings of B: page\.click: Timeout 500ms exceeded: waiting for locator\('#open'\) \(failing\.ts:4:16\)/,
		);
		expect(compared.exitCode).not.toBe(0);

		const both = await run('compare', b.url, b.url, ...options, '--out', inFolder('none'));
		expect(both).toMatchObject({ exitCode: 2, stdout: '' });
		expect(both.stderr).toContain('Error: The scenario fails in both versions. page.click: Timeout');

		const recorded = await run('record', b.url, '--scenario', scenario, '--out', inFolder('only'));
		expect(recorded).toMatchObject({ exitCode: 2, stdout: `${inFolder('only', '1')}\n` });
		expect(recorded.stderr).toContain('Error: The scenario failed in 1 of 1 recordings. page.click: Timeout');
	});

	it('says that a script is missing, which can be why the scenario fails', { timeout: TIMEOUT }, async () => {
		const scenario = inFolder('impatient.mjs');
		await writeFile(scenario, `export default (page) => page.click('#menu', { timeout: 100 });`);
		const serve = async (files: Record<string, string>): Promise<AppServer> => {
			const app = await serveFiles({ '/': '<!doctype html><script src="/app.js"></script>', ...files });
			cleanups.push(() => app.close());
			return app;
		};
		const broken = await serve({});
		const working = await serve({ '/app.js': `document.write('<button id="menu">')` });
		const warning = `${broken.url}app.js has the status 404 Not Found`;

		const both = await run('compare', broken.url, broken.url, '--scenario', scenario, '--out', inFolder('both'));
		expect(both.stderr).toMatch(/Error: The scenario fails in both versions\. page\.click: Timeout [^\n]*\n/);
		expect(both.stderr.split('\n').filter((line) => line.startsWith('Warning: '))).toEqual([`Warning: ${warning}`]);

		const args = [working.url, broken.url, '--runs', '1', '--scenario', scenario];
		const one = await run('compare', ...args, '--out', inFolder('one'));
		expect(one.stdout.split(warning)).toHaveLength(2);
	});

	it('says which version cannot be recorded', { timeout: TIMEOUT }, async () => {
		const [a, b] = [await startWidgets(), await startApp('widgets')];
		await b.close();
		const { exitCode, stderr } = await run('compare', a.url, b.url, '--out', inFolder('broken'));
		expect(exitCode).toBe(2);
		expect(stderr).toContain(`Error: Can't record B, ${b.url}\nCause: The tracing proxy can't load ${b.url}.`);
	});

	it('keeps passwords and tokens out of names and addresses', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const url = `${app.url.replace('//', '//user:secret@')}?token=secret`;
		const process = start({ cwd: inFolder() }, 'record', url);
		const { exitCode, stdout, stderr } = await process.result;
		expect(exitCode).toBe(0);
		expect(stdout).toMatch(/^recordings\/localhost-\d+-query-[\da-f]{4}\/1\n$/);
		expect(stdout + stderr).not.toContain('user:secret');
		const { info } = readRecording(inFolder(stdout.trim()));
		expect(info).toMatchObject({
			url: `${app.url}?token=secret`,
			label: expect.stringMatching(/^localhost:\d+ \(query [\da-f]{4}\)$/),
		});
		// A default folder is usually in a repository.
		expect(await readFile(inFolder('recordings', '.gitignore'), 'utf8')).toBe('*\n');
	});

	it('records a browser that uses it as a proxy', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const command = start('proxy', '--out', inFolder('forward'));
		const [flags] = await command.waitForStderr(/--proxy-server=.*(?=\n)/);
		const browser = await chromium.launch({ args: flags.replaceAll('"', '').split(' ') });
		cleanups.push(() => browser.close());
		const page = await browser.newPage();
		await page.goto(app.url);
		await page.locator('section[data-done]').first().waitFor({ state: 'attached' });
		command.process.kill('SIGINT');
		const { exitCode, stdout } = await command.result;
		expect(exitCode).toBe(0);
		const { info, scripts } = readRecording(stdout.trim());
		expect(info).toMatchObject({ label: 'proxy', url: app.url, incomplete: false });
		expect(scripts.map(({ url }) => url)).toContain(`${app.url}app.js`);
	});
});

describe.each<BrowserName>(['chromium', 'firefox', 'webkit'])('The proxy command in %s', (browser) => {
	const inFolder = useTemporaryFolder();

	it('records an application at its own address', { timeout: TIMEOUT }, async () => {
		const app = await startWidgets();
		const command = start('proxy', app.url, '--out', inFolder('reverse'));
		const [address] = await command.waitForStderr(/http:\/\/localhost:\d+\/(?=\n)/);
		// It doesn't know anything about the proxy.
		const { context, close } = await startBrowser({ name: browser });
		cleanups.push(close);
		const page = await context.newPage();
		await page.goto(address);
		await page.locator('section[data-done]').first().waitFor({ state: 'attached' });
		command.process.kill('SIGINT');
		const { exitCode, stdout } = await command.result;
		expect(exitCode).toBe(0);
		const { info, scripts } = readRecording(stdout.trim());
		expect(info).toMatchObject({ url: app.url, incomplete: false });
		expect(scripts.map(({ url }) => url)).toContain(`${app.url}app.js`);
	});
});

describe.each<BrowserName>(['chromium', 'firefox', 'webkit'])('Recording in %s', (browser) => {
	const inFolder = useTemporaryFolder();

	// An animation, so that the recording waits for as long as it can.
	const busyPage = '<!doctype html><script>function animate() { requestAnimationFrame(animate); } animate();</script>';

	it.each([
		['SIGINT', 130],
		['SIGTERM', 143],
	] as const)('leaves nothing after %s while it waits', { timeout: TIMEOUT }, async (signal, expected) => {
		const { promise: isLoaded, resolve: onLoad } = Promise.withResolvers<void>();
		const app = await serveFiles({ '/': busyPage }, onLoad);
		cleanups.push(() => app.close());
		const out = inFolder(signal);
		const command = start('record', app.url, '--browser', browser, '--out', out);
		await isLoaded;
		await setTimeout(1000);
		command.process.kill(signal);
		const { exitCode, stdout } = await command.result;
		expect({ exitCode, stdout }).toEqual({ exitCode: expected, stdout: '' });
		expect(await readdir(out)).toEqual([]);
	});

	it('fails when the browser closes too early', { timeout: TIMEOUT }, async () => {
		const app = await serveFiles({ '/': busyPage });
		cleanups.push(() => app.close());
		const out = inFolder('closed');
		const scenario = async (page: Page): Promise<void> => {
			void page.context().browser()?.close();
			await new Promise(() => {});
		};
		await expect(record({ url: app.url, browser, scenario, out })).rejects.toThrow('The browser closed before');
		expect(await readdir(out)).toEqual([]);
	});

	it('does not wait for a response that the application never reads', { timeout: TIMEOUT }, async () => {
		let lastRequest = 0;
		const files = {
			'/': "<!doctype html><script>const start = () => fetch('/data.txt'); start();</script>",
			'/data.txt': 'x'.repeat(1000),
		};
		const app = await serveFiles(files, () => (lastRequest = performance.now()));
		cleanups.push(() => app.close());
		let waited = Infinity;
		const scenario = async (): Promise<void> => void (waited = performance.now() - lastRequest);
		const [folder] = await record({ url: app.url, browser, scenario, out: inFolder('unread') });
		const { info } = readRecording(folder!);
		expect(info).toMatchObject({ incomplete: false, warnings: expect.not.arrayContaining(['busy']) });
		// After 5 seconds, it would stop waiting for any request.
		expect(waited).toBeLessThan(4500);
	});
});
