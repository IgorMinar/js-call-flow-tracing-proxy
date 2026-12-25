/**
 * Test helper: random applications that run on a simulated event loop and emit the same events as the real runtime.
 *
 * The program depends on one seed and the schedule on another: latencies, the number of polls and animation frames, and
 * function ids. So two runs of a program with different schedules are, by construction, runs of the same application,
 * and a comparison must not find a difference.
 */

import type { FunctionRecord, Recording, ScriptRecord, TraceEvent } from '../types.ts';

export type Random = () => number;

/** A small random number generator with a seed (mulberry32). */
export function createRandom(seed: number): Random {
	let state = seed >>> 0 || 1;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000;
	};
}

/** A random number that only depends on its arguments. */
function hashNumbers(a: number, b: number): number {
	let hash = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x165667b1, 0xc2b2ae35);
	hash = Math.imul(hash ^ (hash >>> 13), 0x27d4eb2f);
	return (hash ^ (hash >>> 16)) >>> 0;
}

type Operation =
	| { type: 'call'; target: number }
	| { type: 'loop'; target: number; count: number }
	/** Which of the two is called only depends on the place in the program. */
	| { type: 'branch'; target: number; other: number }
	/** Which of the two is called depends on whether the injected fault has happened. */
	| { type: 'fault-branch'; target: number; other: number }
	| { type: 'timeout'; target: number; delay: number }
	| { type: 'then'; target: number }
	| { type: 'fetch'; target: number }
	/** A timer that sets itself again, a number of times that depends on the schedule. */
	| { type: 'poll'; target: number }
	| { type: 'animation'; target: number }
	/** `count` requests. The last response calls `target`, so where that happens is a race. */
	| { type: 'join'; id: number; count: number; target: number; onResponse: number }
	/** Initializes something on first use, so where that happens is a race too. */
	| { type: 'lazy'; id: number; target: number }
	| { type: 'await'; target: number }
	/** `for (…) { await …; target(); }`, a number of times that depends on the schedule. */
	| { type: 'await-loop'; target: number }
	| { type: 'try'; target: number };

interface SimulatedFunction {
	/** Position in `Program.scripts`. */
	script: number;
	/** Position in the script's functions. */
	index: number;
	body: Operation[];
	/** The function record of the callback of each operation, or -1. */
	callbacks: number[];
}

export interface Program {
	functions: SimulatedFunction[];
	/** The functions that the top levels of the application's scripts call, one for each script. */
	roots: number[];
	/** First the scripts of the functions, then one for each root, and then the framework. `baseId` isn't set yet. */
	scripts: ScriptRecord[];
}

export interface ProgramOptions {
	functions?: number;
	scripts?: number;
	roots?: number;
	/** Whether the application has code whose behavior depends on the order of responses. */
	races?: boolean;
	/** Limits the number of calls below one function. */
	maxWeight?: number;
	/** Add async functions, and `try` blocks. */
	asyncFunctions?: boolean;
}

const LEAF_FUNCTIONS = 40;

export function createProgram(seed: number, options: ProgramOptions = {}): Program {
	const { functions: count = 220, scripts = 8, roots = 14, races = true, maxWeight = 400, asyncFunctions } = options;
	const random = createRandom(seed);
	const integer = (limit: number): number => Math.floor(random() * limit);
	const weights = new Float64Array(count).fill(1);
	const functions: SimulatedFunction[] = [];
	let joins = 0;
	let lazies = 0;

	// Functions only call functions with a higher number, so there is no unlimited recursion.
	for (let fn = count - 1; fn >= 0; fn--) {
		const body: Operation[] = [];
		const length = fn >= count - LEAF_FUNCTIONS ? 0 : 1 + integer(4);
		const limit = 4 + maxWeight * random() ** 2;
		const target = (times = 1): number => {
			for (let attempt = 0; attempt < 6; attempt++) {
				const candidate = fn + 1 + integer(Math.min(count - fn - 1, 40));
				if (weights[fn]! + weights[candidate]! * times > limit) continue;
				weights[fn]! += weights[candidate]! * times;
				return candidate;
			}
			weights[fn]! += times;
			return count - 1 - integer(LEAF_FUNCTIONS);
		};
		for (let position = 0; position < length; position++) {
			if (asyncFunctions && random() < 0.25) {
				const kind = random();
				if (kind < 0.4) body.push({ type: 'await', target: target() });
				else if (kind < 0.7) body.push({ type: 'await-loop', target: target(8) });
				else body.push({ type: 'try', target: target() });
				continue;
			}
			const kind = random();
			if (kind < 0.42) body.push({ type: 'call', target: target() });
			else if (kind < 0.5) {
				const times = 2 + integer(6);
				body.push({ type: 'loop', target: target(times), count: times });
			} else if (kind < 0.62) body.push({ type: 'branch', target: target(), other: target() });
			else if (kind < 0.7) body.push({ type: 'timeout', target: target(), delay: integer(4) * 50 });
			else if (kind < 0.8) body.push({ type: 'then', target: target() });
			else if (kind < 0.88) body.push({ type: 'fetch', target: target() });
			else if (kind < 0.91) body.push({ type: random() < 0.5 ? 'poll' : 'animation', target: target(8) });
			else if (kind < 0.94 && races) {
				const times = 2 + integer(3);
				body.push({ type: 'join', id: joins++, count: times, target: target(), onResponse: target(times) });
				// Only a few different ones, so that several functions share them.
			} else if (kind < 0.97 && races) body.push({ type: 'lazy', id: lazies++ % 6, target: target() });
			else body.push({ type: 'fault-branch', target: target(), other: target() });
		}
		functions[fn] = { script: fn % scripts, index: 0, body, callbacks: [] };
	}

	const rootFunctions = Array.from({ length: roots }, () => integer(30));
	return { functions, roots: rootFunctions, scripts: createScripts(functions, scripts, roots) };
}

const CALLBACK_OPERATIONS = new Set(['timeout', 'then', 'fetch', 'poll', 'animation', 'join']);

function createScripts(functions: SimulatedFunction[], scriptCount: number, roots: number): ScriptRecord[] {
	const scripts = Array.from({ length: scriptCount }, (_, index) => createScript(`module-${index}`));
	functions.forEach((fn, number) => {
		const script = scripts[fn.script]!;
		fn.index = addFunction(script, `fn${number}`, 'function', 0);
		fn.callbacks = fn.body.map((operation, position) =>
			CALLBACK_OPERATIONS.has(operation.type)
				? addFunction(script, `fn${number}Callback${position}`, 'arrow', fn.index)
				: -1,
		);
	});
	for (let root = 0; root < roots; root++) scripts.push(createScript(`page-${root}`));
	const framework = createScript('framework');
	addFunction(framework, 'wrap', 'function', 0);
	addFunction(framework, 'schedule', 'function', 0);
	return [...scripts, framework];
}

function createScript(name: string): ScriptRecord {
	const script: ScriptRecord = {
		id: 0,
		baseId: 0,
		hash: `hash-${name}`,
		kind: 'script',
		url: `https://example.test/${name}.js`,
		functions: [],
	};
	addFunction(script, '', 'toplevel', -1);
	return script;
}

function addFunction(script: ScriptRecord, name: string, kind: FunctionRecord['kind'], parent: number): number {
	const index = script.functions.length;
	const hash = `${script.hash}#${index}`;
	const position = { start: index * 10, end: index * 10 + 9, line: index + 1, column: 1 };
	script.functions.push({ index, name, kind, ...position, parent, arity: 0, textHash: hash, shapeHash: hash });
	return index;
}

export function isFramework(script: ScriptRecord): boolean {
	return script.hash === 'hash-framework';
}

/** A fault in the function `fn`, before the operation at `position` of its body. */
export interface Fault {
	type: 'skip' | 'extra' | 'swap' | 'throw' | 'value';
	fn: number;
	position: number;
	/** The function that `extra` and `swap` call. */
	target: number;
}

export interface RunOptions {
	fault?: Fault;
	/** Run some calls and all callbacks through functions of a framework. */
	framework?: boolean;
	/** Use a schedule without randomness, for a run that shows what a fault changes, and nothing else. */
	deterministic?: boolean;
	values?: boolean;
	/** How often the whole program runs, to get long recordings. */
	repeat?: number;
	/** Evaluate this script later than usual. */
	delayedRoot?: number;
	label?: string;
}

export interface SimulatedRun {
	recording: Recording;
	events: TraceEvent[];
	/** How often the fault happened. */
	faults: number;
	/** The numbers of the functions that ran. */
	called: Set<number>;
}

class SimulatedError extends Error {}

interface Job {
	time: number;
	order: number;
	run: () => void;
}

const MAX_CALLS = 3_000_000;

export function runProgram(program: Program, scheduleSeed: number, options: RunOptions = {}): SimulatedRun {
	const { fault, framework = false, deterministic = false, values = false, repeat = 1, delayedRoot = -1 } = options;
	const random = createRandom(scheduleSeed);
	const events: TraceEvent[] = [];
	const emit = (event: TraceEvent): void => void events.push(event);
	const called = new Set<number>();

	const scripts = assignIds(program.scripts, random);
	const frameworkScript = scripts.at(-1)!;
	const wrapper = frameworkScript.baseId + 1;
	const scheduler = frameworkScript.baseId + 2;
	const functionIds = program.functions.map((fn) => scripts[fn.script]!.baseId + fn.index);

	const tasks = new JobQueue();
	let microtasks: (() => void)[] = [];
	let now = 0;
	let order = 0;
	let task = 0;
	let calls = 0;
	let registrations = 0;
	let activations = 0;
	let faults = 0;
	let hasFaulted = false;
	const initialized = new Set<number>();
	const waiting = new Map<number, number>();

	const latency = (path: number): number =>
		deterministic ? 10 + (hashNumbers(path, 77) % 400) : Math.floor(5 + 200 * (-Math.log(1 - random() * 0.999)) ** 1.3);

	const schedule = (delay: number, run: () => void): void => {
		tasks.add({ time: now + delay, order: order++, run });
	};

	/** Runs a callback the way the runtime records it. Errors end up in the event loop. */
	const runTurn = (kind: 'timeout' | 'then' | 'raf' | 'on:load', reg: number, callback: number, run: () => void) => {
		emit({ type: 'turn', kind, reg, realm: 0, task, time: now });
		const inFramework = framework ? [scheduler, callback] : [callback];
		try {
			callThrough(inFramework, run);
		} catch (error) {
			if (!(error instanceof SimulatedError)) throw error;
		}
		emit({ type: 'turn-end' });
	};

	const callThrough = (functions: number[], run: () => void): void => {
		for (const fn of functions) emit({ type: 'enter', fn });
		try {
			run();
		} finally {
			for (const _ of functions) emit({ type: 'exit' });
		}
	};

	const scheduleTask = (kind: 'timeout' | 'raf' | 'on:load', delay: number, callback: number, run: () => void) => {
		const reg = ++registrations;
		emit({ type: 'register', reg, kind });
		schedule(delay, () => runTurn(kind, reg, callback, run));
	};

	const scheduleMicrotask = (callback: number, run: () => void): void => {
		const reg = ++registrations;
		emit({ type: 'register', reg, kind: 'then' });
		microtasks.push(() => runTurn('then', reg, callback, run));
	};

	const call = (fn: number, path: number): void => {
		if (calls++ > MAX_CALLS) return;
		if (framework && hashNumbers(fn, 5) % 7 === 0) callThrough([wrapper], () => callFunction(fn, path));
		else callFunction(fn, path);
	};

	const callFunction = (fn: number, path: number): void => {
		called.add(fn);
		const { body } = program.functions[fn]!;
		const isAsync = body.some((operation) => operation.type === 'await' || operation.type === 'await-loop');
		const activation = isAsync ? ++activations : undefined;
		let value = (hashNumbers(fn, path) & 0xffff) | 1;
		// Some functions return a different value each time, like `Date.now()`.
		if (!deterministic && fn % 37 === 5) value = 1 + Math.floor(random() * 65000);

		const leave = (hasReturned: boolean): void => {
			const event: TraceEvent = { type: 'exit' };
			if (activation !== undefined) event.activation = activation;
			if (values && hasReturned) event.value = String(value);
			emit(event);
		};
		/** Runs the body from an operation on, until it ends or is suspended. */
		const runFrom = (start: number): void => {
			try {
				for (let position = start; position < body.length; position++) {
					if (fault?.fn === fn && fault.position === position) {
						faults++;
						if (fault.type !== 'extra') hasFaulted = true;
						if (fault.type === 'throw') throw new SimulatedError();
						if (fault.type === 'extra') call(fault.target, hashNumbers(path, 999));
						if (fault.type === 'swap') call(fault.target, hashNumbers(path, position));
						if (fault.type === 'value') value = (value ^ 0x5555) | 1;
						if (fault.type === 'skip' || fault.type === 'swap') continue;
					}
					const operation = body[position]!;
					const operationPath = hashNumbers(path, position);
					if (operation.type === 'await') {
						suspend(latency(operationPath), () => {
							call(operation.target, operationPath);
							runFrom(position + 1);
						});
						return;
					}
					if (operation.type === 'await-loop') {
						let iterations = deterministic ? 3 : 2 + Math.floor(random() * 5);
						const iterate = (): void => {
							if (iterations-- === 0) return runFrom(position + 1);
							suspend(latency(operationPath), () => {
								call(operation.target, operationPath);
								iterate();
							});
						};
						iterate();
						return;
					}
					runOperation(operation, operationPath, functionIds[fn]!, program.functions[fn]!, position);
				}
			} catch (error) {
				leave(false);
				// The promise of an async function is rejected, and nobody handles it.
				if (error instanceof SimulatedError && activation !== undefined) return;
				throw error;
			}
			leave(true);
		};
		const suspend = (delay: number, resume: () => void): void => {
			emit({ type: 'suspend', activation: activation! });
			schedule(delay, () => {
				emit({ type: 'resume', activation: activation! });
				let hasEnded = false;
				try {
					resume();
				} catch (error) {
					if (!(error instanceof SimulatedError)) throw error;
					hasEnded = true;
				}
				if (hasEnded) leave(false);
			});
		};

		const event: TraceEvent = { type: 'enter', fn: functionIds[fn]! };
		if (activation !== undefined) event.activation = activation;
		emit(event);
		runFrom(0);
	};

	const runOperation = (
		operation: Exclude<Operation, { type: 'await' | 'await-loop' }>,
		path: number,
		id: number,
		fn: SimulatedFunction,
		position: number,
	): void => {
		const { target } = operation;
		const callback = id - fn.index + fn.callbacks[position]!;
		switch (operation.type) {
			case 'call':
				call(target, path);
				break;
			case 'loop':
				for (let index = 0; index < operation.count; index++) call(target, hashNumbers(path, index % 2));
				break;
			case 'branch':
				call(hashNumbers(path, 3) & 1 ? target : operation.other, path);
				break;
			case 'fault-branch':
				call(hasFaulted ? target : operation.other, path);
				break;
			case 'timeout': {
				const jitter = deterministic ? 0 : Math.floor(random() * 30);
				scheduleTask('timeout', operation.delay + jitter, callback, () => call(target, path));
				break;
			}
			case 'then':
				scheduleMicrotask(callback, () => call(target, path));
				break;
			case 'fetch':
				scheduleTask('on:load', latency(path), callback, () => call(target, path));
				break;
			case 'poll': {
				let remaining = deterministic ? 4 : 2 + Math.floor(random() * 6);
				const tick = (): void => {
					call(target, path);
					if (remaining-- > 0) scheduleTask('timeout', 40, callback, tick);
				};
				scheduleTask('timeout', 40, callback, tick);
				break;
			}
			case 'animation': {
				const end = now + (deterministic ? 100 : 60 + random() * 200);
				const tick = (): void => {
					call(target, path);
					if (now < end) scheduleTask('raf', deterministic ? 16 : 12 + Math.floor(random() * 9), callback, tick);
				};
				scheduleTask('raf', 16, callback, tick);
				break;
			}
			case 'join': {
				const key = hashNumbers(operation.id, path);
				waiting.set(key, operation.count);
				for (let index = 0; index < operation.count; index++) {
					const requestPath = hashNumbers(path, index);
					scheduleTask('on:load', latency(requestPath), callback, () => {
						call(operation.onResponse, requestPath);
						const remaining = waiting.get(key)! - 1;
						waiting.set(key, remaining);
						if (remaining === 0) call(target, path);
					});
				}
				break;
			}
			case 'lazy':
				if (initialized.has(operation.id)) break;
				initialized.add(operation.id);
				call(target, 4242 + operation.id);
				break;
			case 'try':
				try {
					call(target, path);
				} catch (error) {
					if (!(error instanceof SimulatedError)) throw error;
					emit({ type: 'caught' });
				}
				break;
		}
	};

	const firstRoot = scripts.length - 1 - program.roots.length;
	for (let round = 0; round < repeat; round++) {
		program.roots.forEach((fn, root) => {
			const number = round * program.roots.length + root;
			const start = number * 30 + (root === delayedRoot ? 170 : 0) + (deterministic ? 0 : Math.floor(random() * 12));
			schedule(start, () => {
				emit({ type: 'turn', kind: 'script', reg: 0, realm: 0, task, time: now });
				try {
					callThrough([scripts[firstRoot + root]!.baseId], () => call(fn, hashNumbers(1, number)));
				} catch (error) {
					if (!(error instanceof SimulatedError)) throw error;
				}
				emit({ type: 'turn-end' });
			});
		});
	}

	for (let job = tasks.take(); job && calls < MAX_CALLS; job = tasks.take()) {
		task++;
		now = Math.max(now, job.time);
		job.run();
		while (microtasks.length > 0) {
			const current = microtasks;
			microtasks = [];
			for (const run of current) run();
		}
		if (framework && hashNumbers(task, 9) % 5 === 0) {
			// A callback that has nothing to do with the application.
			emit({ type: 'turn', kind: 'timeout', reg: 0, realm: 0, task: ++task, time: now });
			callThrough([scheduler], () => {});
			emit({ type: 'turn-end' });
		}
	}

	const agent = { id: 0, kind: 'window', url: 'https://example.test/', realms: [] } as const;
	const recording: Recording = {
		info: {
			version: 1,
			tool: 'simulator',
			label: options.label ?? 'simulated',
			url: agent.url,
			startedAt: '2026-01-01T00:00:00.000Z',
			durationMs: now,
			options: { virtualClock: true, values },
			agents: [{ ...agent, realms: [] }],
			incomplete: false,
			warnings: [],
		},
		// Whether the framework is there is one of the differences between the modes.
		scripts: framework ? scripts : scripts.slice(0, -1),
		agents: [{ agent: { ...agent, realms: [] }, events }],
		readSource: () => undefined,
		readSourceMap: () => undefined,
	};
	return { recording, events, faults, called };
}

/** Gives the scripts blocks of ids in a random order, because real ids depend on the order of the responses. */
function assignIds(scripts: ScriptRecord[], random: Random): ScriptRecord[] {
	const result = scripts.map((script) => ({ ...script }));
	const order = result.map((script) => ({ script, key: random() })).sort((a, b) => a.key - b.key);
	let baseId = 1;
	order.forEach(({ script }, id) => {
		script.id = id;
		script.baseId = baseId;
		baseId += script.functions.length;
	});
	return result;
}

/** Jobs by time, and then in the order in which they were added. A binary heap. */
class JobQueue {
	#jobs: Job[] = [];

	add(job: Job): void {
		const jobs = this.#jobs;
		let position = jobs.push(job) - 1;
		while (position > 0) {
			const parent = (position - 1) >> 1;
			if (!isBefore(job, jobs[parent]!)) break;
			jobs[position] = jobs[parent]!;
			position = parent;
		}
		jobs[position] = job;
	}

	take(): Job | undefined {
		const jobs = this.#jobs;
		const first = jobs[0];
		const last = jobs.pop();
		if (first === last || last === undefined) return first;
		let position = 0;
		for (;;) {
			let child = 2 * position + 1;
			if (child >= jobs.length) break;
			if (child + 1 < jobs.length && isBefore(jobs[child + 1]!, jobs[child]!)) child++;
			if (!isBefore(jobs[child]!, last)) break;
			jobs[position] = jobs[child]!;
			position = child;
		}
		jobs[position] = last;
		return first;
	}
}

function isBefore(a: Job, b: Job): boolean {
	return a.time < b.time || (a.time === b.time && a.order < b.order);
}

const FAULT_TYPES = ['skip', 'extra', 'swap', 'throw', 'value'] as const;

/** Picks a random fault that happens at least once in a normal run. The type follows from the seed. */
export function createFault(program: Program, seed: number): Fault | undefined {
	const random = createRandom(seed * 7919);
	const integer = (limit: number): number => Math.floor(random() * limit);
	const candidates = [...runProgram(program, 1).called].filter((fn) => program.functions[fn]!.body.length > 0);
	const type = FAULT_TYPES[seed % FAULT_TYPES.length]!;
	const count = program.functions.length;
	for (let attempt = 0; attempt < 200; attempt++) {
		const fn = candidates[integer(candidates.length)]!;
		const { body } = program.functions[fn]!;
		const position = integer(body.length);
		const operation = body[position]!;
		const target = count - LEAF_FUNCTIONS + integer(LEAF_FUNCTIONS);
		if (type === 'skip' || type === 'swap') {
			// Leaving these out often changes nothing.
			if (operation.type === 'lazy' || operation.type === 'fault-branch') continue;
			if (type === 'swap' && operation.target === target) continue;
		}
		const fault: Fault = { type, fn, position, target };
		if (runProgram(program, 9, { deterministic: true, fault }).faults > 0) return fault;
	}
	return undefined;
}
