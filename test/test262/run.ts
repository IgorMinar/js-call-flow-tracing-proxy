/**
 * Runs the language tests of test262, the conformance test suite of ECMAScript, with and without instrumentation. The
 * instrumentation must not change the result of any test, including the ones that Node.js fails.
 *
 * ```sh
 * node test/test262/run.ts                            # everything, several minutes
 * node test/test262/run.ts --shard=1/4                # a quarter of the tests
 * node test/test262/run.ts --values language/statements/for-await-of
 * ```
 */
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { test262Checkout } from './checkout.ts';
import type { TestResult } from './run-test.ts';

const FILES_PER_BATCH = 25;

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		/** Which part of the tests to run, for example `2/4`. */
		shard: { type: 'string', default: '1/1' },
		/** Instrument with the `values` option. */
		values: { type: 'boolean', default: false },
		workers: { type: 'string', default: String(Math.min(4, availableParallelism())) },
	},
});
const directories = positionals.length > 0 ? positionals : ['language', 'annexB'];

const checkout = test262Checkout();
const [shard, shards] = options.shard.split('/').map(Number) as [number, number];
const files = directories
	.flatMap((directory) => testFiles(path.join(checkout, 'test', directory)))
	.filter((_, index) => index % shards === shard - 1);
const results = await runInWorkers(files);
process.exitCode = report(results) ? 0 : 1;

function testFiles(directory: string): string[] {
	return readdirSync(directory, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.js') && !file.includes('_FIXTURE'))
		.sort()
		.map((file) => path.join(directory, file));
}

async function runInWorkers(files: string[]): Promise<TestResult[]> {
	const batches: string[][] = [];
	for (let i = 0; i < files.length; i += FILES_PER_BATCH) batches.push(files.slice(i, i + FILES_PER_BATCH));
	const results: TestResult[] = [];
	const runWorker = () =>
		new Promise<void>((resolve, reject) => {
			const worker = new Worker(new URL('./worker.ts', import.meta.url), {
				execArgv: ['--experimental-vm-modules', '--no-warnings'],
				workerData: { checkout, values: options.values },
			});
			const runNextBatch = () => {
				const batch = batches.pop();
				if (batch) worker.postMessage(batch);
				else void worker.terminate();
			};
			worker.on('message', (batchResults: TestResult[] | Error) => {
				if (batchResults instanceof Error) return reject(batchResults);
				results.push(...batchResults);
				runNextBatch();
			});
			worker.on('error', reject);
			worker.on('exit', () => resolve());
			runNextBatch();
		});
	await Promise.all(Array.from({ length: Number(options.workers) }, runWorker));
	return results;
}

/** Prints a summary, and returns whether the instrumentation is correct. */
function report(results: TestResult[]): boolean {
	const passing = results.filter(({ original }) => original === 'ok');
	const changed = results.filter(({ original, instrumented }) => original !== instrumented);
	const problematic = results.filter(({ problems }) => problems.length > 0);
	console.log(`Files: ${files.length}`);
	console.log(`Runs: ${results.length}, of which ${passing.length} pass without instrumentation`);
	console.log(`Functions: ${results.reduce((sum, { functions }) => sum + functions, 0)}`);
	console.log(`Runs that need \`using\`: ${results.filter(({ usesUsing }) => usesUsing).length}`);
	console.log(`Passing runs that no parser accepts: ${passing.filter(({ skipped }) => skipped).length}`);
	console.log(`Runs with a different result: ${changed.length}`);
	for (const { test, original, instrumented } of changed.slice(0, 20)) {
		console.log(`  ${test}\n    original:     ${original}\n    instrumented: ${instrumented}`);
	}
	console.log(`Runs with another problem: ${problematic.length}`);
	for (const { test, problems } of problematic.slice(0, 20)) console.log(`  ${test}: ${problems.join(', ')}`);
	return results.length > 0 && changed.length === 0 && problematic.length === 0;
}
