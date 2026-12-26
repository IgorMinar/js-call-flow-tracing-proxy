import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstrumentService, type RecordingInstrumentService } from '../instrument/service.ts';
import type { TraceConnection } from '../proxy/types.ts';
import { DYNAMIC_BASE, Op, type ControlMessage, type RecorderMessage } from '../runtime/protocol.ts';
import { readRecording } from '../trace/recording.ts';
import type { Recording, TraceEvent } from '../trace/types.ts';
import { Recorder } from './recorder.ts';
import { SourceMapLoader } from './source-maps.ts';

const frame = (...integers: number[]): Uint8Array => new Uint8Array(Int32Array.from(integers).buffer);

let folder: string;
let service: RecordingInstrumentService;
let recorder: Recorder;

function createRecorder(toOriginalUrl?: (text: string) => string, focus?: string[]): Recorder {
	return new Recorder({
		folder,
		settings: { tool: 'test', label: 'a', options: { virtualClock: true, values: false } },
		instrumenter: service,
		sourceMaps: new SourceMapLoader({ env: {} }),
		...(toOriginalUrl && { toOriginalUrl }),
		focus,
	});
}

beforeEach(() => {
	folder = mkdtempSync(path.join(tmpdir(), 'recorder-'));
	service = createInstrumentService({ threads: 1 });
	recorder = createRecorder();
});

afterEach(async () => {
	vi.useRealTimers();
	await service.close();
	rmSync(folder, { recursive: true, force: true });
});

interface Agent {
	say: (...messages: ControlMessage[]) => void;
	sendEvents: (...integers: number[]) => void;
	connection: TraceConnection;
}

/** Connects like the runtime in a page. It answers a flush request unless `isStuck`. */
function connectAgent(url: string, { isStuck = false } = {}): Agent {
	const answer = ({ id }: RecorderMessage): void => {
		if (!isStuck) say({ type: 'flushed', id });
	};
	const connection = recorder.connect(answer);
	const say = (...messages: ControlMessage[]): void => {
		for (const message of messages) connection.message(JSON.stringify(message));
	};
	say({ type: 'agent', kind: 'window', url }, { type: 'realm', id: 0, kind: 'window', url });
	return { say, connection, sendEvents: (...integers) => connection.message(frame(...integers)) };
}

async function save(): Promise<Recording> {
	await recorder.save();
	return readRecording(folder);
}

const eventsOf = ({ agents }: Recording, index: number = 0): TraceEvent[] => [...agents[index]!.events];

describe('Recorder', () => {
	it('writes what agents send, with their scripts', async () => {
		const url = 'https://app.test/app.js';
		const { baseId } = await recorder.instrumenter.instrument({ source: 'function a() {} a()', url, kind: 'script' });
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'strings', first: 1, values: ['script'] });
		agent.sendEvents(Op.Turn, 1, 0, 0, 1, 5, 0, Op.Enter, baseId, Op.Enter, baseId + 1, Op.Exit);
		agent.sendEvents(Op.Exit, Op.TurnEnd);
		recorder.browser = 'chromium 1';

		const recording = await save();
		expect(recording.info).toMatchObject({
			version: 1,
			tool: 'test',
			label: 'a',
			url: 'https://app.test/',
			browser: 'chromium 1',
			options: { virtualClock: true, values: false },
			agents: [{ id: 0, kind: 'window', url: 'https://app.test/', realms: [{ id: 0, kind: 'window' }] }],
			incomplete: false,
			warnings: [],
		});
		expect(recording.scripts).toMatchObject([{ id: 0, baseId, kind: 'script', url, functions: [{}, { name: 'a' }] }]);
		expect(recording.readSource(recording.scripts[0]!.hash)).toBe('function a() {} a()');
		expect(eventsOf(recording)).toEqual([
			{ type: 'turn', kind: 'script', reg: 0, realm: 0, task: 1, time: 5 },
			{ type: 'enter', fn: baseId },
			{ type: 'enter', fn: baseId + 1 },
			{ type: 'exit' },
			{ type: 'exit' },
			{ type: 'turn-end' },
		]);
	});

	it('only has the scripts of this recording, with the addresses that they had in it', async () => {
		await service.instrument({ source: 'other()', url: 'https://app.test/other.js', kind: 'script' });
		await service.instrument({ source: 'shared()', url: 'https://app.test/old.js', kind: 'script' });
		const inline = { line: 3, column: 9 };
		const request = { source: 'shared()', url: 'https://app.test/', kind: 'script', inline } as const;
		await recorder.instrumenter.instrument(request);
		connectAgent('https://app.test/');
		const { scripts } = await save();
		expect(scripts).toMatchObject([{ id: 0, url: 'https://app.test/', inline }]);
	});

	it('knows the steps of a loop before each value', async () => {
		const source = 'function up(node) { while (node) node = node.next; }';
		const { functions } = await service.instrument({ source, url: '', kind: 'eval' });
		rmSync(folder, { recursive: true });
		recorder = createRecorder((text) => text.replace('proxy.test', 'app.test'), [functions[1]!.textHash]);
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'dynamic', kind: 'eval', baseId: DYNAMIC_BASE, source });
		const seen = (value: string, step?: number, after?: number): ControlMessage => ({
			type: 'seen',
			probe: DYNAMIC_BASE + 2,
			value,
			...(step !== undefined && { step, after: after! }),
		});
		agent.say(seen('"proxy.test"', 1, 0), seen('2', 2, 1), seen('null', 3, 2), seen('null', 4, 1), seen('9'));
		await recorder.stop();
		const at = { fn: functions[1]!.textHash, start: source.indexOf('node.next'), end: source.indexOf('; }') };
		expect(recorder.observations).toEqual([
			{ ...at, value: '"app.test"', steps: ['"app.test"'] },
			{ ...at, value: '2', steps: ['"app.test"', '2'] },
			{ ...at, value: 'null', steps: ['"app.test"', '2', 'null'] },
			{ ...at, value: 'null', steps: ['"app.test"', 'null'] },
			{ ...at, value: '9' },
		]);
	});

	it('has no calls of a focused function if the page lost events', async () => {
		const source = 'function f() {}';
		const { functions } = await service.instrument({ source, url: '', kind: 'script' });
		const focus = [functions[1]!.textHash];
		await service.close();
		service = createInstrumentService({ threads: 1, focus });
		for (const lost of [[], [Op.Exit]]) {
			rmSync(folder, { recursive: true, force: true });
			recorder = createRecorder((text) => text, focus);
			const { baseId } = await recorder.instrumenter.instrument({ source, url: 'https://app.test/', kind: 'script' });
			connectAgent('https://app.test/').sendEvents(Op.Enter, baseId + 1, Op.Exit, ...lost);
			await save();
			expect(recorder.calls).toHaveLength(lost.length > 0 ? 0 : 1);
		}
	});

	it('knows what happened in each call of a focused function', async () => {
		const source = 'function f(x) { if (x) g(); } function g() {}';
		const { functions } = await service.instrument({ source, url: '', kind: 'script' });
		const [, f, g] = functions;
		await service.close();
		service = createInstrumentService({ threads: 1, focus: [f!.textHash] });
		rmSync(folder, { recursive: true });
		recorder = createRecorder((text) => text.replace('proxy.test', 'app.test'), [f!.textHash]);
		const url = 'https://app.test/app.js';
		const { baseId } = await recorder.instrumenter.instrument({ source, url, kind: 'script' });
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'strings', first: 1, values: ['"proxy.test"', 'timeout', 'function'] });
		const [x, callee, call] = [baseId, baseId + 1, baseId + 2];
		agent.sendEvents(Op.Enter, baseId, Op.Enter, baseId + 1, Op.Seen, x, 1, 0, Op.Seen, callee, 3, baseId + 2);
		agent.sendEvents(Op.Enter, baseId + 2, Op.Register, 1, 2, Op.Exit, Op.Register, 2, 2, Op.Seen, call, 0, 0);
		agent.sendEvents(Op.Exit);
		// An async function calls it after an `await`.
		agent.sendEvents(Op.EnterAsync, baseId + 2, 1, Op.Suspend, 1, Op.Exit);
		agent.sendEvents(Op.Resume, 1, Op.Enter, baseId + 1, Op.Exit, Op.ExitAsync, 1);
		const recording = await save();
		const { line, column } = g!;
		const location = { script: recording.scripts[0]!.hash, url, line, column };
		const [top] = functions;
		const observedG = { ref: { name: 'g', location }, textHash: g!.textHash };
		const at = (text: string) => ({ start: source.indexOf(text), end: source.indexOf(text) + text.length });
		expect(recorder.calls).toEqual([
			{
				fn: f!.textHash,
				callers: [top!.textHash],
				steps: [
					{ type: 'seen', start: source.indexOf('(x) g') + 1, end: source.indexOf('(x) g') + 2, value: '"app.test"' },
					{ type: 'seen', ...at('g()'), end: source.indexOf('g()') + 1, value: 'function', fn: observedG },
					{ type: 'ran', fn: observedG },
					{ type: 'scheduled', kind: 'timeout' },
					{ type: 'seen', ...at('g()') },
				],
			},
			{ fn: f!.textHash, callers: [g!.textHash, top!.textHash], steps: [] },
		]);
		// The recording has no values.
		expect(eventsOf(recording).some(({ type }) => (type as string) === 'seen')).toBe(false);
	});

	it.each([
		['the events have all of its values', false, 1],
		['some of them are missing', true, 0],
	])('has the calls of a function if %s', async (_, isCut, count) => {
		const source = 'function f(x) { return x; }';
		const { functions } = await service.instrument({ source, url: '', kind: 'eval' });
		rmSync(folder, { recursive: true });
		recorder = createRecorder(undefined, [functions[1]!.textHash]);
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'dynamic', kind: 'eval', baseId: DYNAMIC_BASE, source });
		agent.sendEvents(Op.Enter, DYNAMIC_BASE + 1, Op.Exit);
		if (isCut) agent.say({ type: 'cut', probe: DYNAMIC_BASE });
		await recorder.save();
		expect(recorder.calls).toHaveLength(count);
	});

	it('gives functions of dynamic code one id in the whole recording', async () => {
		const agents = [connectAgent('https://app.test/'), connectAgent('https://app.test/worker.js')];
		const [first, second] = ['function first() {}', 'function second() {}'];
		const define = (baseId: number, source: string): ControlMessage => ({
			type: 'dynamic',
			kind: 'eval',
			baseId,
			source,
		});
		agents[0]!.say(define(DYNAMIC_BASE, first!));
		agents[0]!.sendEvents(Op.Enter, DYNAMIC_BASE + 1, Op.Exit);
		// Every agent counts from the same number.
		agents[1]!.say(define(DYNAMIC_BASE, second!), define(DYNAMIC_BASE + 2, first!));
		agents[1]!.sendEvents(Op.Enter, DYNAMIC_BASE + 1, Op.Exit, Op.Enter, DYNAMIC_BASE + 3, Op.Exit);

		const recording = await save();
		const names = new Map(
			recording.scripts.flatMap(({ baseId, functions }) =>
				functions.map(({ index, name }) => [baseId + index, name] as const),
			),
		);
		const calls = [0, 1].map((agent) =>
			eventsOf(recording, agent).flatMap((event) => (event.type === 'enter' ? names.get(event.fn) : [])),
		);
		expect(calls).toEqual([['first'], ['second', 'first']]);
		expect(recording.scripts).toHaveLength(2);
	});

	it('marks the inline scripts that a page inserts', async () => {
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'dynamic', kind: 'module', baseId: DYNAMIC_BASE, source: 'inserted()', isInline: true });
		agent.say({ type: 'dynamic', kind: 'module', baseId: DYNAMIC_BASE + 1, source: 'imported()' });
		const { scripts } = await save();
		expect(scripts.map(({ inline }) => inline)).toEqual([{ line: 1, column: 1 }, undefined]);
	});

	it('says which code ran without instrumentation', async () => {
		const agent = connectAgent('https://app.test/');
		const skipped = 'Unexpected token';
		agent.say({ type: 'dynamic', kind: 'eval', baseId: DYNAMIC_BASE, source: '(', skipped });
		const { info, scripts } = await save();
		expect(scripts).toMatchObject([{ kind: 'eval', skipped, functions: [] }]);
		expect(info.warnings).toEqual([
			'Code that https://app.test/ created runs without instrumentation: Unexpected token',
		]);
	});

	it('lists the errors that the application did not catch, without repeats', async () => {
		rmSync(folder, { recursive: true });
		recorder = createRecorder((text) => text.replaceAll('http://localhost:1234/', 'https://app.test/'));
		const agent = connectAgent('http://localhost:1234/');
		const error = { type: 'error', message: 'TypeError: x', url: 'http://localhost:1234/app.js', line: 7 } as const;
		const rejection = { type: 'error', message: 'Unhandled rejection: no', url: '', line: 0 } as const;
		agent.say(error, rejection, error);
		expect((await save()).info).toMatchObject({
			errors: [{ message: 'TypeError: x', url: 'https://app.test/app.js', line: 7 }, { message: rejection.message }],
			warnings: [],
		});
	});

	it('keeps the errors that the application caught, with the original addresses', async () => {
		rmSync(folder, { recursive: true });
		recorder = createRecorder((text) => text.replaceAll('http://localhost:1234/', 'https://app.test/'));
		const agent = connectAgent('http://localhost:1234/');
		agent.say({ type: 'strings', first: 1, values: ["Error: Can't load http://localhost:1234/cart"] });
		agent.sendEvents(Op.Caught, 1, Op.Caught, 0);
		expect(eventsOf(await save(), 0)).toEqual([
			{ type: 'caught', error: "Error: Can't load https://app.test/cart" },
			{ type: 'caught' },
		]);
	});

	it('says when there are too many different errors', async () => {
		const agent = connectAgent('https://app.test/');
		for (let id = 0; id < 150; id++) agent.say({ type: 'error', message: `No. ${id}`, url: '', line: 0 });
		const { info } = await save();
		expect(info.errors).toHaveLength(100);
		expect(info.warnings).toEqual(["The application had more than 100 different errors. The later ones aren't listed"]);
	});

	it('keeps the last address of an iframe', async () => {
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'realm', id: 1, kind: 'iframe', url: 'about:blank' });
		agent.say({ type: 'realm', id: 1, kind: 'iframe', url: 'https://app.test/frame' });
		const { info } = await save();
		expect(info.agents[0]!.realms).toEqual([
			{ id: 0, kind: 'window', url: 'https://app.test/' },
			{ id: 1, kind: 'iframe', url: 'https://app.test/frame' },
		]);
	});

	it('waits for the last events, and ignores what comes after them', async () => {
		let answer = (): void => {};
		const connection = recorder.connect(({ id }) => (answer = () => say({ type: 'flushed', id })));
		const say = (message: ControlMessage): void => connection.message(JSON.stringify(message));
		say({ type: 'agent', kind: 'window', url: 'https://app.test/' });
		const stopped = recorder.stop();
		connection.message(frame(Op.Enter, 1));
		answer();
		await stopped;
		connection.message(frame(Op.Exit));
		connectAgent('https://app.test/late');

		const recording = await save();
		expect(eventsOf(recording)).toEqual([{ type: 'enter', fn: 1 }]);
		expect(recording.info.agents).toHaveLength(1);
		expect(recording.info.incomplete).toBe(false);
	});

	it('is incomplete if an agent does not send its last events', async () => {
		vi.useFakeTimers();
		connectAgent('https://app.test/', { isStuck: true });
		const stopped = recorder.stop();
		await vi.runAllTimersAsync();
		await stopped;
		vi.useRealTimers();
		const { info } = await save();
		expect(info.incomplete).toBe(true);
		expect(info.warnings).toEqual([
			"The recording is incomplete: window https://app.test/ didn't send its last events",
		]);
	});

	it('is incomplete if events were lost, or if the page sent something else', async () => {
		const agent = connectAgent('https://app.test/');
		agent.say({ type: 'incomplete', reason: 'the connection was lost' });
		agent.connection.message('not JSON');
		const { info } = await save();
		expect(info.incomplete).toBe(true);
		expect(info.warnings).toEqual([
			'The recording is incomplete: the connection was lost',
			expect.stringContaining("The recording is incomplete: a message can't be read: "),
		]);
	});

	it('has the addresses of the application, whatever the address of the proxy was', async () => {
		rmSync(folder, { recursive: true });
		recorder = createRecorder((text) => text.replaceAll('http://localhost:1234', 'https://app.test'));
		await recorder.instrumenter.instrument({ source: 'a()', url: 'http://localhost:1234/a.js', kind: 'script' });
		const agent = connectAgent('http://localhost:1234/');
		agent.say({ type: 'warning', message: 'http://localhost:1234/b.js is unusual' });
		const { info, scripts } = await save();
		expect(info.url).toBe('https://app.test/');
		expect(info.agents[0]!.realms[0]!.url).toBe('https://app.test/');
		expect(info.warnings).toEqual(['https://app.test/b.js is unusual']);
		expect(scripts[0]!.url).toBe('https://app.test/a.js');
	});

	it('is incomplete after it was discarded', () => {
		connectAgent('https://app.test/');
		recorder.discard();
		expect(readRecording(folder).info.incomplete).toBe(true);
	});
});
