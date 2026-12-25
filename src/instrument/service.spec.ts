import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptKind } from '../trace/types.ts';
import { hashText } from './hash.ts';
import { createInstrumentService, type RecordingInstrumentService } from './service.ts';
import { instrumentSource } from './test-helpers.ts';

const URL_A = 'https://example.com/a.js';

describe('createInstrumentService', () => {
	let service: RecordingInstrumentService;
	afterEach(() => service.close());
	const run = (source: string, kind: ScriptKind = 'script', url = URL_A) => service.instrument({ source, kind, url });

	it('instruments scripts in a worker thread', async () => {
		service = createInstrumentService();
		const source = 'function f() { return 1 }';
		const { code, baseId, functions, skipped } = await run(source);
		expect(skipped).toBeUndefined();
		expect({ code, functions }).toEqual({
			code: instrumentSource(source, 'script', { baseId }).code,
			functions: instrumentSource(source).functions,
		});
	});

	it('records return values with the `values` option', async () => {
		service = createInstrumentService({ values: true });
		expect((await run('() => 1')).code).toContain('__ftP(__ft,1,__ftP)');
	});

	it('gives each script its own ids, and the same script always the same code', async () => {
		service = createInstrumentService({ threads: 2 });
		const sources = ['a=>b=>c=>d', '', '() => 1', 'x', 'class A { a = f(); b = f() }'];
		const [first, again] = await Promise.all([
			Promise.all(sources.map((source) => run(source))),
			Promise.all(sources.map((source) => run(source, 'script', 'https://example.com/copy.js'))),
		]);
		expect(again).toEqual(first);
		const ids = first.flatMap(({ baseId, functions }) => functions.map(({ index }) => baseId + index));
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('gives the same text different ids for different kinds', async () => {
		service = createInstrumentService();
		const script = await run('f()', 'script');
		const module = await run('f()', 'module');
		expect(module.baseId).not.toBe(script.baseId);
	});

	it('lists every script once, in the order of the requests', async () => {
		service = createInstrumentService();
		const inline = { line: 3, column: 5 };
		void run('first()');
		void service.instrument({ source: 'second()', kind: 'handler', url: URL_A, inline });
		void run('first()', 'script', 'https://example.com/copy.js');
		void run('}{');
		expect(await service.scripts()).toEqual([
			{ id: 0, baseId: 0, hash: hashText('first()'), kind: 'script', url: URL_A, functions: [expect.anything()] },
			{
				id: 1,
				baseId: expect.any(Number),
				hash: hashText('second()'),
				kind: 'handler',
				url: URL_A,
				inline,
				functions: [expect.anything()],
			},
			{
				id: 2,
				baseId: expect.any(Number),
				hash: hashText('}{'),
				kind: 'script',
				url: URL_A,
				functions: [],
				skipped: expect.stringContaining('Syntax error: '),
			},
		]);
		expect(service.readSource(hashText('second()'))).toBe('second()');
		expect(service.readSource('unknown')).toBeUndefined();
	});

	it('tries the other type when a script is a module, or the other way around', async () => {
		service = createInstrumentService();
		const module = await run('export const a = 1', 'script');
		expect(module.skipped).toBeUndefined();
		expect(module.code).toMatch(/^const __ft=/);
		expect(await run('export const a = 1', 'module')).toEqual(module);
		const script = await run('<!-- comment\nf()', 'module');
		expect(script.code).toContain('\n__ftS(');
		expect((await service.scripts()).map(({ kind }) => kind)).toEqual(['module', 'script']);
	});

	it('returns the original when it cannot instrument a script, and says why', async () => {
		service = createInstrumentService();
		for (const [source, reason] of [
			['}{', /^Syntax error: /],
			['__ftS(0);f()', 'The script already contains trace calls'],
		] as const) {
			const result = await run(source);
			expect(result).toMatchObject({ code: source, functions: [], skipped: expect.stringMatching(reason) });
			// The other kind has the same problem, and isn't another script.
			expect(await run(source, 'module')).toEqual(result);
		}
		expect(await service.scripts()).toHaveLength(2);
	});

	it('handles nesting that would crash the parser in a normal thread', async () => {
		service = createInstrumentService();
		const depth = 10_000;
		const { functions, skipped } = await run(`x=${'function(){return '.repeat(depth)}1${'}'.repeat(depth)}`);
		expect(skipped).toBeUndefined();
		expect(functions).toHaveLength(depth + 1);
	});

	it('tries again without the native parser when a thread crashes', async () => {
		service = createInstrumentService({
			workerUrl: workerUrl(`
				if (!job.onlyMeriyah) process.exit(1);
				parentPort.postMessage({ code: 'instrumented ' + job.source, functions: [] });
			`),
		});
		expect(await run('f()')).toEqual({ code: 'instrumented f()', baseId: 0, functions: [] });
	});

	it('returns the original when all threads crash', async () => {
		service = createInstrumentService({ workerUrl: workerUrl('throw new Error("out of memory")') });
		expect(await run('f()', 'eval')).toEqual({
			code: 'f()',
			baseId: 0,
			functions: [],
			skipped: 'The instrumentation failed: out of memory',
		});
	});

	it('works in a bundle, and without the native parser', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'instrument-'));
		try {
			const bundle = await rolldown({
				input: {
					service: fileURLToPath(new URL('./service.ts', import.meta.url)),
					// The name that the service expects.
					'instrument-worker': fileURLToPath(new URL('./worker.ts', import.meta.url)),
				},
				platform: 'node',
				// Can't be found from the temporary folder.
				external: ['oxc-parser'],
			});
			await bundle.write({ dir: directory });
			const module = await import(pathToFileURL(path.join(directory, 'service.js')).href);
			service = (module.createInstrumentService as typeof createInstrumentService)();
			const { code, skipped } = await run('f()');
			expect(skipped).toBeUndefined();
			expect(code).toBe(instrumentSource('f()').code);
		} finally {
			await rm(directory, { recursive: true });
		}
	});

	it('answers requests after it was closed', async () => {
		service = createInstrumentService();
		const pending = run('f()');
		await service.close();
		expect((await pending).code).toBe('f()');
		expect((await run('g()')).skipped).toBe('The instrumentation failed: The worker pool is closed');
	});
});

/** A worker that handles each `job` with the given code. */
function workerUrl(code: string): URL {
	const script = `
		import { parentPort } from 'node:worker_threads';
		parentPort.on('message', (job) => { ${code} });
	`;
	return new URL(`data:text/javascript,${encodeURIComponent(script)}`);
}
