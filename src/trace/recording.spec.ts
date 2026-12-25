import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findRecordings, readRecording, RecordingWriter, writeRecording } from './recording.ts';
import { createProgram, runProgram } from './testing/simulator.ts';
import { writeTrace } from './testing/written-recording.ts';
import type { Recording } from './types.ts';

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'recording-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const recording: Recording = {
	...writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '<', '.'),
	readSource: () => 'function load() {} // “quotes”',
	readSourceMap: () => '{"version":3}',
};
const { hash } = recording.scripts[0]!;

describe('recording folder', () => {
	it('gives back what was written', () => {
		const { recording: simulated, events } = runProgram(createProgram(1), 1);
		writeRecording(join(root, 'a', '1'), simulated);
		const result = readRecording(join(root, 'a', '1'));
		expect(result.info).toEqual(simulated.info);
		expect(result.scripts).toEqual(simulated.scripts);
		expect(result.agents.map(({ agent }) => agent)).toEqual(simulated.info.agents);
		expect([...result.agents[0]!.events]).toEqual(events);
		// The events can be read again.
		expect([...result.agents[0]!.events]).toHaveLength(events.length);
	});

	it('keeps sources and source maps', () => {
		writeRecording(root, recording);
		const result = readRecording(root);
		expect(result.readSource(hash)).toBe('function load() {} // “quotes”');
		expect(result.readSourceMap(hash)).toBe('{"version":3}');
		expect(result.readSource('other')).toBeUndefined();
	});

	it('keeps the events of each agent apart', () => {
		const worker = { id: 3, kind: 'worker', url: 'https://example.test/worker.js', realms: [] } as const;
		const info = { ...recording.info, agents: [...recording.info.agents, { ...worker, realms: [] }] };
		const writer = new RecordingWriter(root, info);
		writer.write(0, { type: 'enter', fn: 1 });
		writer.write(3, { type: 'enter', fn: 2 });
		writer.write(0, { type: 'exit' });
		writer.close();
		const { agents } = readRecording(root);
		expect(agents.map(({ events }) => [...events])).toEqual([
			[{ type: 'enter', fn: 1 }, { type: 'exit' }],
			[{ type: 'enter', fn: 2 }],
		]);
	});

	it('says that a recording is incomplete until it is closed', () => {
		const writer = new RecordingWriter(root, recording.info);
		writer.write(0, { type: 'enter', fn: 1 });
		const readInfo = (): unknown => JSON.parse(readFileSync(join(root, 'recording.json'), 'utf8'));
		expect(readInfo()).toEqual({ ...recording.info, incomplete: true });
		expect(() => readRecording(root)).toThrow('was never finished');
		writer.close({ ...recording.info, durationMs: 12 });
		expect(readInfo()).toEqual({ ...recording.info, durationMs: 12 });
	});

	it('never overwrites a recording', () => {
		writeRecording(root, recording);
		expect(() => writeRecording(root, { ...recording, info: { ...recording.info, label: 'other' } })).toThrow('EEXIST');
		expect(readRecording(root).info.label).toBe('test');
	});

	it('does not leave the folder, whatever a script claims to be', () => {
		const outside = `../../${'x'.repeat(8)}`;
		const script = { ...recording.scripts[0]!, hash: outside };
		expect(() => writeRecording(join(root, 'a'), { ...recording, scripts: [script] })).toThrow('Invalid script hash');
		expect(existsSync(join(root, `${'x'.repeat(8)}.js`))).toBe(false);

		writeFileSync(join(root, 'secret.js'), 'secret');
		writeRecording(join(root, 'b'), recording);
		expect(readRecording(join(root, 'b')).readSource('../../secret')).toBeUndefined();
	});

	it('names the file that it cannot read, and what is wrong', () => {
		const infoFile = join(root, 'recording.json');
		const read = (): void => {
			for (const { events } of readRecording(root).agents) Array.from(events);
		};
		expect(read).toThrow(`Can't read ${infoFile}`);
		writeRecording(root, recording);
		writeFileSync(join(root, 'trace.txt'), 'trace 1\n@0\n?\n');
		expect(read).toThrow(
			expect.objectContaining({
				message: `Can't read ${join(root, 'trace.txt')}`,
				cause: new Error('Invalid line 3 in the trace: "?"'),
			}),
		);
		writeFileSync(infoFile, JSON.stringify({ ...recording.info, warnings: [1] }));
		expect(read).toThrow(
			expect.objectContaining({
				message: `Can't read ${infoFile}`,
				cause: new Error('warnings[0] should be a string'),
			}),
		);
	});

	it.skipIf(process.platform === 'win32')('is only for the current user', () => {
		const folder = join(root, 'new', '1');
		writeRecording(folder, recording);
		const paths = [join(root, 'new'), folder];
		for (const entry of readdirSync(folder, { recursive: true })) paths.push(join(folder, String(entry)));
		expect(paths).toHaveLength(8);
		expect(paths.filter((path) => (statSync(path).mode & 0o077) !== 0)).toEqual([]);
	});

	// Links need a special permission there.
	it
		.skipIf(process.platform === 'win32')
		.each(['recording.json', 'scripts.json', 'trace.txt', join('sources', `${hash}.js`)])(
		'does not follow a link in place of %s',
		(name) => {
			writeRecording(root, recording);
			const file = join(root, name);
			renameSync(file, `${file}.other`);
			symlinkSync(`${file}.other`, file);
			expect(() => {
				const { agents, ...rest } = readRecording(root);
				for (const { events } of agents) Array.from(events);
				rest.readSource(hash);
			}).toThrow(
				expect.toSatisfy((error: Error) => [error.message, String(error.cause)].join().includes('not a regular file')),
			);
		},
	);

	it('stops at a limit, so that it never fills the disk', () => {
		const writer = new RecordingWriter(root, recording.info, 100_000);
		for (let count = 0; count < 100_000; count++) writer.write(0, { type: 'enter', fn: 1 });
		expect(writer.isFull).toBe(true);
		writer.close();
		expect(statSync(join(root, 'trace.txt')).size).toBeLessThan(200_000);
		expect([...readRecording(root).agents[0]!.events].length).toBeGreaterThan(30_000);
	});

	it('finds the recordings in a folder, in the order of their numbers', () => {
		for (const name of ['10', '9', '1']) writeRecording(join(root, name), recording);
		writeFileSync(join(root, 'notes.txt'), '');
		expect(findRecordings(root)).toEqual(['1', '9', '10'].map((name) => join(root, name)));
		expect(findRecordings(join(root, '9'))).toEqual([join(root, '9')]);
	});
});
