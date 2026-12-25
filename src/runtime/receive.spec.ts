import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecorderMessage } from './protocol.ts';
import { FrameReceiver } from './receive.ts';

const INTRODUCTION = '{"type":"agent","kind":"window","url":"/"}';

describe('FrameReceiver', () => {
	/** What each connection of the recorder got. */
	let connections: { frames: (string | number[])[]; isClosed: boolean; send(message: RecorderMessage): void }[];
	let receiver: FrameReceiver;

	beforeEach(() => {
		vi.useFakeTimers();
		connections = [];
		receiver = new FrameReceiver({
			connect(send) {
				const connection = { frames: [] as (string | number[])[], isClosed: false, send };
				connections.push(connection);
				return {
					message: (data) =>
						void connection.frames.push(typeof data === 'string' ? data : [...new Int32Array(data.buffer)]),
					close: () => void (connection.isClosed = true),
				};
			},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const parameters = (first = 0, agent = '1'): URLSearchParams => new URLSearchParams({ agent, first: `${first}` });
	const batch = (...integers: number[]): Uint8Array => new Uint8Array(Int32Array.from(integers).buffer);
	const incomplete = expect.stringContaining('"type":"incomplete"') as string;

	it('passes the frames of a socket on, and ends when the runtime closes it', () => {
		const socket = receiver.open(parameters(), () => {});
		socket.message(INTRODUCTION);
		socket.message(batch(3));
		socket.close(1000);
		expect(connections).toMatchObject([{ frames: [INTRODUCTION, [3]], isClosed: true }]);
	});

	it('adds the frames that only came with the last requests, in order', () => {
		const socket = receiver.open(parameters(), () => {});
		socket.message(INTRODUCTION);
		socket.message(batch(1, 5));
		receiver.addLast(parameters(), JSON.stringify({ first: 3, frames: [{ type: 'warning', message: 'x' }] }));
		receiver.addLast(parameters(), JSON.stringify({ first: 1, frames: [[1, 5], [3]] }));
		socket.close(1001);
		expect(connections[0]!.isClosed).toBe(false);
		vi.runAllTimers();
		expect(connections).toMatchObject([
			{ frames: [INTRODUCTION, [1, 5], [3], '{"type":"warning","message":"x"}'], isClosed: true },
		]);
	});

	it('goes on with another socket of the same agent', () => {
		const sent: string[] = [];
		const first = receiver.open(parameters(), () => sent.push('first'));
		first.message(INTRODUCTION);
		first.close(1001);
		const second = receiver.open(parameters(1), () => sent.push('second'));
		vi.runAllTimers();
		second.message(batch(3));
		connections[0]!.send({ type: 'flush', id: 1 });
		expect(sent).toEqual(['second']);
		expect(connections).toMatchObject([{ frames: [INTRODUCTION, [3]], isClosed: false }]);
	});

	it('says when frames are missing', () => {
		const first = receiver.open(parameters(), () => {});
		first.message(INTRODUCTION);
		first.close(1006);
		const second = receiver.open(parameters(3), () => {});
		second.message(batch(3));
		receiver.addLast(parameters(), JSON.stringify({ first: 6, frames: [] }));
		second.close(1001);
		vi.runAllTimers();
		expect(connections[0]!.frames).toEqual([INTRODUCTION, incomplete, [3], incomplete]);
	});

	it('believes a page that says goodbye through the socket, and only tells the proxy what is for it', () => {
		const forProxy: unknown[] = [];
		const socket = receiver.open(
			parameters(),
			() => {},
			(message) => forProxy.push(message),
		);
		socket.message(INTRODUCTION);
		socket.message('proxy:{"type":"synced","id":1}');
		socket.message('proxy:{"type":"integrity","url":"/a.js"}');
		socket.message('proxy:{"type":"last","first":-1}');
		socket.message('proxy:not JSON');
		socket.message('proxy:{"type":"last","first":1}');
		socket.close(1001);
		vi.runAllTimers();
		expect(forProxy).toEqual([{ type: 'synced', id: 1 }]);
		expect(connections).toMatchObject([{ frames: [INTRODUCTION], isClosed: true }]);
	});

	it('says when a socket ended and nobody knows why', () => {
		const socket = receiver.open(parameters(), () => {});
		socket.message(INTRODUCTION);
		socket.close(1006);
		vi.runAllTimers();
		expect(connections).toMatchObject([{ frames: [INTRODUCTION, incomplete], isClosed: true }]);
	});

	it('knows that browsers end idle service workers without telling them', () => {
		const socket = receiver.open(parameters(), () => {});
		const introduction = INTRODUCTION.replace('window', 'serviceworker');
		socket.message(introduction);
		socket.close(1006);
		vi.runAllTimers();
		expect(connections).toMatchObject([{ frames: [introduction], isClosed: true }]);
	});

	it('ends all agents at once when nothing can arrive anymore', () => {
		const first = receiver.open(parameters(), () => {});
		first.message(INTRODUCTION);
		first.close(1001);
		receiver.addLast(parameters(), JSON.stringify({ first: 1, frames: [[3]] }));
		const second = receiver.open(parameters(0, '2'), () => {});
		second.message(INTRODUCTION);
		receiver.close();
		second.close(1006);
		expect(vi.getTimerCount()).toBe(0);
		expect(connections).toMatchObject([
			{ frames: [INTRODUCTION, [3]], isClosed: true },
			{ frames: [INTRODUCTION, incomplete], isClosed: true },
		]);
	});

	it('accepts an agent that never had a socket', () => {
		receiver.addLast(parameters(), JSON.stringify({ first: 0, frames: [JSON.parse(INTRODUCTION), [3]] }));
		vi.runAllTimers();
		expect(connections).toMatchObject([{ frames: [INTRODUCTION, [3]], isClosed: true }]);
	});

	it('introduces a page again that came back after its end', () => {
		const first = receiver.open(parameters(), () => {});
		first.message(INTRODUCTION);
		first.message(batch(3));
		receiver.addLast(parameters(), JSON.stringify({ first: 2, frames: [[4]] }));
		first.close(1001);
		vi.runAllTimers();
		// The page doesn't know that its last request arrived, so it sends the frame again.
		const second = receiver.open(parameters(2), () => {});
		second.message(batch(4));
		second.message(batch(5));
		expect(connections).toMatchObject([
			{ frames: [INTRODUCTION, [3], [4]], isClosed: true },
			{ frames: [INTRODUCTION, [5]], isClosed: false },
		]);
	});

	it.each(['', 'null', '{}', '{"first":-1,"frames":[]}', '{"first":0,"frames":1}'])('ignores the body %j', (body) => {
		receiver.addLast(parameters(), body);
		expect(connections).toEqual([]);
	});
});
