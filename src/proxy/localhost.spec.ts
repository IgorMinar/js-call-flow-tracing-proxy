import { once } from 'node:events';
import net, { type AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { expect, onTestFinished, test, vi } from 'vitest';
import { listenOnLocalhost } from './localhost.ts';

const ADDRESSES = ['127.0.0.1', '::1'];

/** Another program. */
async function occupy(address: string, port: number = 0): Promise<number> {
	const server = net.createServer().listen(port, address);
	onTestFinished(() => void server.close());
	await once(server, 'listening');
	return (server.address() as AddressInfo).port;
}

/** Answers after the client has finished its question. */
function createServer(): net.Server {
	const server = net.createServer({ allowHalfOpen: true }, (socket) => {
		socket.resume().once('end', () => setTimeout(() => socket.end('an answer'), 20));
	});
	onTestFinished(() => void server.close());
	return server;
}

function ask(port: number, address: string): Promise<string> {
	return text(net.connect(port, address).end('a question'));
}

test.each(ADDRESSES)('answers on %s, and no other program can', async (address) => {
	const port = await listenOnLocalhost(createServer());
	expect(await ask(port, address)).toBe('an answer');
	await expect(occupy(address, port)).rejects.toThrow('EADDRINUSE');
});

test.each(ADDRESSES)('fails if another program has the port on %s', async (address) => {
	const port = await occupy(address);
	const server = createServer();
	await expect(listenOnLocalhost(server, port)).rejects.toThrow(`address already in use ${address}:${port}`);
	expect(server.listening).toBe(false);
});

test('takes another free port if another program has the first one', async () => {
	const port = await occupy('::1');
	const server = createServer();
	vi.spyOn(server, 'address').mockReturnValueOnce({ port, address: '127.0.0.1', family: 'IPv4' });
	const actualPort = await listenOnLocalhost(server);
	expect(actualPort).not.toBe(port);
	expect(server.address()).toMatchObject({ port: actualPort });
});

test.each(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])('works on a computer without IPv6, which says %s', async (code) => {
	const server = createServer();
	const ipv6Server = new net.Server();
	const listen = vi.spyOn(ipv6Server, 'listen').mockImplementation(() => {
		process.nextTick(() => ipv6Server.emit('error', Object.assign(new Error(code), { code })));
		return ipv6Server;
	});
	vi.spyOn(net, 'createServer').mockReturnValueOnce(ipv6Server);
	const port = await listenOnLocalhost(server);
	expect(listen).toHaveBeenCalledWith(port, '::1');
	expect(await ask(port, '127.0.0.1')).toBe('an answer');
});

test('answers nobody anymore while it waits for the last connection', async () => {
	const server = createServer();
	const port = await listenOnLocalhost(server);
	const last = net.connect(port, '127.0.0.1');
	await once(server, 'connection');
	server.close();
	expect(await ask(port, '::1').catch(() => '')).toBe('');
	last.destroy();
});

test('gives the port back when the server closes', async () => {
	const server = createServer();
	const port = await listenOnLocalhost(server);
	server.close();
	await once(server, 'close');
	for (const address of ADDRESSES) await occupy(address, port);
});
