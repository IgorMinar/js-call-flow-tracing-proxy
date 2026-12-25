/** Checks recordings against what the application itself, and V8, say about the same code. */

import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBrowser, type BrowserName } from '../../src/record/browsers.ts';
import { record } from '../../src/record/record.ts';
import { DYNAMIC_BASE } from '../../src/runtime/protocol.ts';
import { buildExecutionTrees, type ExecutionNode } from '../../src/trace/execution.ts';
import { readRecording } from '../../src/trace/recording.ts';
import type { FunctionKind, Recording } from '../../src/trace/types.ts';
import { startApp, type AppServer } from './app-server.ts';
import { useTemporaryFolder } from './temporary-folder.ts';

const BROWSERS: BrowserName[] = ['chromium', 'firefox', 'webkit'];
/** This script has the ground truth, so it must not be traced itself. */
const exclude = (url: string): boolean => url.includes('/truth.js');

/** The calls that the application noted, in order. */
interface GroundTruth {
	window: string[];
	worker: string[];
	isStrict: string | null;
}

async function readGroundTruth(page: Page): Promise<GroundTruth> {
	const html = page.locator('html[data-truth]');
	await html.waitFor({ state: 'attached' });
	const [window, worker] = await Promise.all(
		['data-truth', 'data-worker-truth'].map(
			async (name) => JSON.parse((await html.getAttribute(name)) ?? '') as string[],
		),
	);
	return { window: window!, worker: worker!, isStrict: await html.getAttribute('data-strict') };
}

let app: AppServer;
beforeAll(async () => {
	app = await startApp('ground-truth');
});
afterAll(() => app.close());

describe.each(BROWSERS)('An application that notes its own calls in %s', (browser) => {
	const inFolder = useTemporaryFolder();
	let truth: GroundTruth;
	let recording: Recording;

	beforeAll(async () => {
		const scenario = async (page: Page): Promise<void> => {
			truth = await readGroundTruth(page);
		};
		const [folder] = await record({ url: app.url, browser, exclude, scenario, out: inFolder('recordings') });
		recording = readRecording(folder!);
	}, 60_000);

	it('is recorded with every call, in order', () => {
		expect(recording.info.incomplete).toBe(false);
		expect(truth.window).toHaveLength(69);
		expect(callsOf(recording, 'window')).toEqual(truth.window);
		expect(truth.worker).toEqual(['workerFunction', 'workerTimer']);
		expect(callsOf(recording, 'worker')).toEqual(truth.worker);
	});

	it('does the same as without the tool', async () => {
		const { context, close } = await startBrowser({ name: browser });
		try {
			const page = await context.newPage();
			await page.goto(app.url);
			const original = await readGroundTruth(page);
			// The network decides about the order.
			expect(truth.window.toSorted()).toEqual(original.window.toSorted());
			expect(truth.worker).toEqual(original.worker);
			expect(truth.isStrict).toBe('true');
			expect(original.isStrict).toBe('true');
		} finally {
			await close();
		}
	});
});

describe('The number of calls in chromium', () => {
	const inFolder = useTemporaryFolder();

	it('is the same as V8 counts without the tool, for every function', async () => {
		const expected = await countCallsWithV8(app.url);
		expect(expected.size).toBe(60);
		const scenario = async (page: Page): Promise<void> => {
			await readGroundTruth(page);
		};
		const [folder] = await record({ url: app.url, exclude, scenario, out: inFolder('recordings') });
		const actual = countCallsLikeV8(readRecording(folder!));
		expect(Object.fromEntries(actual)).toEqual(Object.fromEntries(expected));
	});
});

/** Lists the calls of the functions that call `hit()`, by the name that they give it. */
function callsOf(recording: Recording, agentKind: string): string[] {
	const names = hitNames(recording);
	const calls: string[] = [];
	const visit = (node: ExecutionNode): void => {
		const times = node.type === 'call' ? node.repeat : 1;
		for (let time = 0; time < times; time++) {
			const name = node.type === 'call' && !node.isResumed ? names.get(node.fn) : undefined;
			if (name !== undefined) calls.push(name);
			if ('children' in node) node.children.forEach(visit);
		}
	};
	const position = recording.info.agents.findIndex(({ kind }) => kind === agentKind);
	visit(buildExecutionTrees(recording)[position]!);
	return calls;
}

/** Finds the name in the first statement of each function. */
function hitNames(recording: Recording): Map<number, string> {
	const names = new Map<number, string>();
	for (const { baseId, functions, hash } of recording.scripts) {
		const source = recording.readSource(hash) ?? '';
		for (const { 1: name, index } of source.matchAll(/\bhit\('(\w+)'\)/g)) {
			// Nested functions come after the functions around them.
			const fn = functions.findLast(({ start, end }) => start <= index && index < end);
			// The top level only calls it in dynamic code. In other scripts, this is the code of such a script in a string.
			const isInString = fn?.index === 0 && source.slice(0, index).trim() !== '';
			if (fn && !isInString) names.set(baseId + fn.index, name!);
		}
	}
	return names;
}

const functionKey = (url: string, start: number, end: number): string => `${new URL(url).pathname} ${start}-${end}`;

/** Counts the calls of each function in the original application. */
async function countCallsWithV8(url: string): Promise<Map<string, number>> {
	const { context, close } = await startBrowser({ name: 'chromium' });
	try {
		const page = await context.newPage();
		const session = await context.newCDPSession(page);
		await session.send('Profiler.enable');
		await session.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
		await page.goto(url);
		await readGroundTruth(page);
		const { result } = await session.send('Profiler.takePreciseCoverage');
		const counts = new Map<string, number>();
		for (const script of result) {
			if (!script.url.startsWith(url) || exclude(script.url)) continue;
			for (const { functionName, ranges } of script.functions) {
				// V8 counts all fields of a class as one function, but a recording has each of them.
				if (/^<(instance_members|static)_initializer>$/.test(functionName)) continue;
				const { startOffset, endOffset, count } = ranges[0]!;
				if (count === 0) continue;
				const key = functionKey(script.url, startOffset, endOffset);
				counts.set(key, (counts.get(key) ?? 0) + count);
			}
		}
		return counts;
	} finally {
		await close();
	}
}

/** V8 doesn't count these separately. */
const INITIALIZERS = new Set<FunctionKind>(['field', 'static-field', 'static-block', 'param-default']);

/**
 * Counts like V8: each part of an async function or a generator is a call, and so is the creation of a generator, before
 * any of its code runs. To V8, modules are generators too.
 */
function countCallsLikeV8(recording: Recording): Map<string, number> {
	const functions = new Map<number, { key: string; isGenerator: boolean }>();
	for (const { baseId, kind: scriptKind, hash, url, functions: records } of recording.scripts) {
		const source = recording.readSource(hash) ?? '';
		for (const { index, kind, start, end } of records) {
			if (INITIALIZERS.has(kind) || !url.startsWith('http') || baseId >= DYNAMIC_BASE) continue;
			const text = source.slice(start, end);
			// V8 leaves `static` out.
			const nameStart = start + (/^static\s+/.exec(text)?.[0].length ?? 0);
			const isGenerator = kind === 'toplevel' ? scriptKind === 'module' : /^(async )?function\*/.test(text);
			functions.set(baseId + index, { key: functionKey(url, nameStart, end), isGenerator });
		}
	}
	const counts = new Map<string, number>();
	const visit = (node: ExecutionNode, times: number): void => {
		const total = node.type === 'call' ? times * node.repeat : times;
		const fn = node.type === 'call' ? functions.get(node.fn) : undefined;
		if (node.type === 'call' && fn) {
			const isCreated = fn.isGenerator && !node.isResumed;
			counts.set(fn.key, (counts.get(fn.key) ?? 0) + total + (isCreated ? 1 : 0));
		}
		if ('children' in node) for (const child of node.children) visit(child, total);
	};
	const position = recording.info.agents.findIndex(({ kind }) => kind === 'window');
	visit(buildExecutionTrees(recording)[position]!, 1);
	return counts;
}
