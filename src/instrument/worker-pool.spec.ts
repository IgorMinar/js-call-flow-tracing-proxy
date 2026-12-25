import { afterEach, describe, expect, it } from 'vitest';
import { WorkerPool } from './worker-pool.ts';

interface Job {
	action: 'double' | 'throw' | 'exit' | 'hang';
	value?: number;
}

/** Answers with the doubled value and the thread's id, or fails in different ways. */
const WORKER = new URL(
	`data:text/javascript,${encodeURIComponent(`
	import { parentPort, threadId } from 'node:worker_threads';
	parentPort.on('message', async ({ action, value }) => {
		if (action === 'throw') throw new Error('failed on purpose');
		if (action === 'exit') process.exit(7);
		if (action === 'double') parentPort.postMessage([value * 2, threadId]);
	});
`)}`,
);

describe('WorkerPool', () => {
	let pool: WorkerPool<Job, [value: number, thread: number]>;
	afterEach(() => pool.close());

	it('runs more jobs than it has threads', async () => {
		pool = new WorkerPool(WORKER, 2);
		const results = await Promise.all(Array.from({ length: 20 }, (_, value) => pool.run({ action: 'double', value })));
		expect(results.map(([value]) => value)).toEqual(Array.from({ length: 20 }, (_, value) => value * 2));
		expect(new Set(results.map(([, thread]) => thread)).size).toBe(2);
	});

	it('uses the same thread again', async () => {
		pool = new WorkerPool(WORKER, 4);
		const [, first] = await pool.run({ action: 'double', value: 1 });
		const [, second] = await pool.run({ action: 'double', value: 1 });
		expect(second).toBe(first);
	});

	it('only fails the job that ended a thread', async () => {
		pool = new WorkerPool(WORKER, 1);
		const results = await Promise.allSettled([
			pool.run({ action: 'throw' }),
			pool.run({ action: 'double', value: 1 }),
			pool.run({ action: 'exit' }),
			pool.run({ action: 'double', value: 2 }),
		]);
		expect(results).toMatchObject([
			{ status: 'rejected', reason: { message: 'failed on purpose' } },
			{ status: 'fulfilled', value: [2, expect.any(Number)] },
			{ status: 'rejected', reason: { message: 'The worker thread ended with exit code 7' } },
			{ status: 'fulfilled', value: [4, expect.any(Number)] },
		]);
	});

	it('rejects all jobs when it is closed', async () => {
		pool = new WorkerPool(WORKER, 1);
		const running = pool.run({ action: 'hang' });
		const waiting = pool.run({ action: 'double', value: 1 });
		const results = Promise.allSettled([running, waiting]);
		await pool.close();
		expect((await results).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
		await expect(pool.run({ action: 'double', value: 1 })).rejects.toThrow('The worker pool is closed');
	});
});
