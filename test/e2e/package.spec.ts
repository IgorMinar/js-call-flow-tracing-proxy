/** Packs the project, and uses the package in an empty project, like somebody who only has the package. */

import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { startApp } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NAME = 'js-call-flow-tracing-proxy';
const TIMEOUT = 60_000;
/** What `pnpm pack` needs, without a build. */
const SOURCES = [
	'src',
	'package.json',
	'pnpm-workspace.yaml',
	'tsconfig.json',
	'tsdown.config.ts',
	'LICENSE',
	'README.md',
];

const run = promisify(execFile);

describe('The package in chromium', () => {
	const inFolder = useTemporaryFolder();
	const inProject = (...names: string[]): string => inFolder('project', ...names);
	const inPackage = (...names: string[]): string => inProject('node_modules', NAME, ...names);
	const link = async (name: string, modules: string): Promise<void> => {
		await mkdir(path.dirname(path.join(modules, name)), { recursive: true });
		await symlink(path.join(ROOT, 'node_modules', name), path.join(modules, name));
	};

	beforeAll(async () => {
		for (const name of SOURCES) await cp(path.join(ROOT, name), inFolder('checkout', name), { recursive: true });
		await symlink(path.join(ROOT, 'node_modules'), inFolder('checkout', 'node_modules'));
		await run('pnpm', ['pack', '--out', inFolder('package.tgz')], { cwd: inFolder('checkout') });

		await mkdir(inPackage(), { recursive: true });
		await run('tar', ['xzf', inFolder('package.tgz'), '--strip-components=1', '-C', inPackage()]);
		const { dependencies } = JSON.parse(await readFile(inPackage('package.json'), 'utf8')) as { dependencies: object };
		// It can't use anything that it doesn't declare.
		for (const name of Object.keys(dependencies)) await link(name, inPackage('node_modules'));
		await link('@types/node', inProject('node_modules'));
	}, TIMEOUT);

	it('has a build and its licenses, and runs nothing when it is installed', async () => {
		expect((await readdir(inPackage())).sort()).toEqual([
			'LICENSE',
			'README.md',
			'dist',
			'node_modules',
			'package.json',
		]);
		const { scripts } = JSON.parse(await readFile(inPackage('package.json'), 'utf8')) as { scripts: object };
		expect(Object.keys(scripts).filter((name) => /install|prepare|^(?:pre|post)?pack$/.test(name))).toEqual([]);
		const files = (await readdir(inPackage('dist'))).filter((name) => name.endsWith('.js'));
		const code = await Promise.all(files.map((name) => readFile(inPackage('dist', name), 'utf8')));
		// The parser that is a part of the runtime.
		expect(code.join('\n')).toContain('Copyright (c) 2019 and later, KFlash and others.');
	});

	it('compares two versions', { timeout: TIMEOUT }, async () => {
		const [a, b] = [await startApp('widgets'), await startApp('widgets')];
		try {
			const args = [inPackage('dist', 'cli.js'), 'compare', a.url, b.url, '--runs', '1'];
			const env = { ...process.env, TZ: 'Asia/Tokyo' };
			const start = Math.floor(Date.now() / 1000) * 1000;
			const { stdout } = await run(process.execPath, args, { cwd: inProject(), env });
			expect(stdout).toContain('\nverdict: equivalent\n');
			// People look for the time that their clock shows.
			const names = (await readdir(inProject('recordings'))).join(' ');
			const [, hour, minutes, seconds] = /\bcompare-(.*T\d+)-(\d+)-(\d+)\b/.exec(names)!;
			const time = Date.parse(`${hour}:${minutes}:${seconds}+09:00`);
			expect(time).toBeGreaterThanOrEqual(start);
			expect(time).toBeLessThanOrEqual(Date.now());
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it('has types for the example in the README', { timeout: TIMEOUT }, async () => {
		const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
		const [, example = ''] = /```ts\n(.*?)```/s.exec(readme) ?? [];
		expect(example).toContain(`from '${NAME}'`);
		await writeFile(inProject('example.mts'), example);
		const tsc = path.join(ROOT, 'node_modules', '.bin', 'tsc');
		const options = ['--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck', 'false', '--types', 'node'];
		for (const resolution of [
			['--module', 'nodenext'],
			['--module', 'esnext', '--moduleResolution', 'bundler'],
		]) {
			await run(tsc, [...options, '--target', 'es2024', ...resolution, 'example.mts'], { cwd: inProject() });
		}
	});

	it('can be used from a CommonJS module', async () => {
		await writeFile(inProject('main.cjs'), `console.log(typeof require('${NAME}').compareRecordings);`);
		expect((await run(process.execPath, ['main.cjs'], { cwd: inProject() })).stdout).toBe('function\n');
	});
});
