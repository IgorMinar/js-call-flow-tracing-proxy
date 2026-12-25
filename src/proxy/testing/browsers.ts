/** Real browsers for tests. */

import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { chromium, firefox, webkit, type Browser, type BrowserType } from 'playwright-core';
import { createFirefoxHome } from '../../record/browsers.ts';

export type EngineName = 'chromium' | 'firefox' | 'webkit';

export const ENGINES: Record<EngineName, BrowserType> = { chromium: chromium, firefox: firefox, webkit: webkit };

export interface TestBrowser {
	browser: Browser;
	close(): Promise<void>;
}

/** `trustedAuthorities` are hashes of certificate authorities. Only Chromium needs them. */
export async function launchBrowser(name: EngineName, trustedAuthorities: string[] = []): Promise<TestBrowser> {
	const args =
		name === 'chromium' ? [`--ignore-certificate-errors-spki-list=${trustedAuthorities.join(',')}`] : undefined;
	const home = name === 'firefox' ? await createFirefoxHome() : undefined;
	const browser = await ENGINES[name].launch({
		...(args && { args }),
		...(home && { env: { ...process.env, ...home.env } }),
	});
	return {
		browser,
		async close() {
			await browser.close();
			await home?.remove();
		},
	};
}

/** A proxy that only connects every host with this machine. With it, a browser sees the original website. */
export async function startTunnel(): Promise<{ url: string; close(): Promise<void> }> {
	const sockets = new Set<Socket>();
	const track = (socket: Socket): void => {
		sockets.add(socket);
		socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
	};
	const server = http.createServer();
	server.on('connection', track);
	server.on('connect', (request, socket: Socket) => {
		const upstream = net.connect(Number(request.url?.split(':').at(-1)), '127.0.0.1', () => {
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			socket.pipe(upstream).pipe(socket);
		});
		track(upstream);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		async close() {
			const closed = new Promise((resolve) => server.close(resolve));
			for (const socket of sockets) socket.destroy();
			await closed;
		},
	};
}
