import { parentPort, workerData } from 'node:worker_threads';
import { runTest, type TestResult } from './run-test.ts';

/** Tests that reject promises on purpose must not end the thread. */
process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => {});

const { checkout, values } = workerData as { checkout: string; values: boolean };

parentPort!.on('message', (files: string[]) => void runTests(files));

async function runTests(files: string[]): Promise<void> {
	const results: TestResult[] = [];
	try {
		for (const file of files) results.push(...(await runTest(checkout, file, values)));
		parentPort!.postMessage(results);
	} catch (error) {
		parentPort!.postMessage(error);
	}
}
