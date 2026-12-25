import { Worker } from 'node:worker_threads';

interface Task<Job, Result> {
	job: Job;
	resolve(result: Result): void;
	reject(reason: Error): void;
}

/**
 * Runs jobs in worker threads, one at a time in each thread. The worker script gets a job as a message, and answers it
 * with one message. Idle threads don't keep the process alive.
 */
export class WorkerPool<Job, Result> {
	readonly #url: URL;
	readonly #size: number;
	readonly #workers = new Map<Worker, Task<Job, Result> | undefined>();
	readonly #queue: Task<Job, Result>[] = [];
	#closed = false;

	constructor(url: URL, size: number) {
		this.#url = url;
		this.#size = size;
	}

	/** Rejects when the thread crashes, or when the pool is closed. A new thread then takes the next job. */
	run(job: Job): Promise<Result> {
		return new Promise((resolve, reject) => {
			if (this.#closed) return reject(new Error('The worker pool is closed'));
			this.#queue.push({ job, resolve, reject });
			this.#runNextTask();
		});
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const task of this.#queue.splice(0)) task.reject(new Error('The worker pool is closed'));
		await Promise.all([...this.#workers.keys()].map((worker) => worker.terminate()));
	}

	#runNextTask(): void {
		if (this.#queue.length === 0) return;
		const worker = this.#idleWorker() ?? (this.#workers.size < this.#size ? this.#startWorker() : undefined);
		if (!worker) return;
		const task = this.#queue.shift()!;
		this.#workers.set(worker, task);
		worker.ref();
		worker.postMessage(task.job);
	}

	#idleWorker(): Worker | undefined {
		for (const [worker, task] of this.#workers) if (!task) return worker;
		return undefined;
	}

	#startWorker(): Worker {
		// Parsers are recursive, and native code can't recover from a stack overflow: it ends the process. With this
		// stack, `oxc-parser` can handle 50,000 levels of nesting, which is far more than browsers can.
		const worker = new Worker(this.#url, { resourceLimits: { stackSizeMb: 256 } });
		let crash: Error | undefined;
		worker.on('message', (result: Result) => {
			const task = this.#workers.get(worker);
			this.#workers.set(worker, undefined);
			worker.unref();
			task?.resolve(result);
			this.#runNextTask();
		});
		worker.on('error', (error) => {
			crash = error instanceof Error ? error : new Error(String(error));
		});
		worker.on('exit', (exitCode) => {
			const task = this.#workers.get(worker);
			this.#workers.delete(worker);
			task?.reject(crash ?? new Error(`The worker thread ended with exit code ${exitCode}`));
			this.#runNextTask();
		});
		this.#workers.set(worker, undefined);
		return worker;
	}
}
