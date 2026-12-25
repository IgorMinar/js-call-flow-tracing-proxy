/** Serves the applications in `test/fixtures`. */

import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));
const CONTENT_TYPES: Record<string, string> = {
	'.html': 'text/html',
	'.js': 'text/javascript',
	'.svg': 'image/svg+xml',
	'.xhtml': 'application/xhtml+xml',
};
/** In ms. Responses overlap in another way in every recording. */
const MAX_LATENCY = 30;

/** What is wrong with a version of an application. */
export interface Bug {
	/** Changes the source code of one file. */
	edit?: { file: string; from: string; to: string };
	/** The API request that fails. */
	failingRequest?: string;
}

export interface AppServer {
	/** Ends with a slash. */
	url: string;
	close: () => Promise<void>;
}

/**
 * Starts an application on a free port.
 *
 * ```ts
 * const app = await startApp('widgets', { edit: { file: 'app.js', from: 'this.finish();', to: '' } });
 * ```
 */
export function startApp(name: 'ground-truth' | 'react' | 'widgets', bug: Bug = {}): Promise<AppServer> {
	/** Built when the page asks for it. */
	let bundle: Promise<string> | undefined;
	const read = (file: string): Promise<string> =>
		name === 'react' && file === 'app.js'
			? (bundle ??= buildReactApp())
			: readFile(path.join(FIXTURES, name, file), 'utf8');
	return listen((request, response) => {
		respond(read, bug, request, response).catch((error: unknown) => {
			response.writeHead(500);
			response.end(String(error));
		});
	});
}

/**
 * Serves the given files on a free port.
 *
 * ```ts
 * const app = await serveFiles({ '/': '<script src="/app.js"></script>', '/app.js': 'run()' });
 * ```
 *
 * @param onRequest Called for each request.
 */
export function serveFiles(files: Record<string, string>, onRequest: () => void = () => {}): Promise<AppServer> {
	return listen((request, response) => {
		onRequest();
		const { pathname } = new URL(request.url ?? '/', 'http://localhost');
		const body = files[pathname];
		const type = CONTENT_TYPES[path.extname(pathname) || '.html'] ?? 'text/plain';
		response.writeHead(body === undefined ? 404 : 200, { 'content-type': type, 'cache-control': 'no-store' });
		response.end(body);
	});
}

/** Starts a server on a free port. */
export async function listen(onRequest: http.RequestListener): Promise<AppServer> {
	const server = http.createServer(onRequest);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		url: `http://localhost:${(server.address() as AddressInfo).port}/`,
		async close() {
			const closed = new Promise((resolve) => server.close(resolve));
			server.closeAllConnections();
			await closed;
		},
	};
}

/** The production version, but with readable names. */
async function buildReactApp(): Promise<string> {
	const bundle = await rolldown({
		input: path.join(FIXTURES, 'react/app.js'),
		transform: { define: { 'process.env.NODE_ENV': '"production"' } },
	});
	const { output } = await bundle.generate({ format: 'esm' });
	await bundle.close();
	return output[0].code;
}

async function respond(
	read: (file: string) => Promise<string>,
	bug: Bug,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const { pathname, search, searchParams } = new URL(request.url ?? '/', 'http://localhost');
	const send = (contentType: string, body: string): void => {
		response.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
		response.end(body);
	};
	if (pathname.startsWith('/api/')) await sleep(Math.random() * MAX_LATENCY);
	if (bug.failingRequest === pathname + search) {
		response.writeHead(500);
		response.end();
		return;
	}
	switch (pathname) {
		case '/api/list':
			return send('application/json', '[0, 1, 2, 3]');
		case '/api/item':
			return send('application/json', JSON.stringify({ id: searchParams.get('id') }));
		case '/api/image':
			return send('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>');
		case '/api/stream':
			response.writeHead(200, { 'content-type': 'application/octet-stream' });
			for (let part = 0; part < 20; part++) {
				response.write(Buffer.alloc(20_000));
				if (part % 3 === 0) await sleep(Math.random() * 3);
			}
			response.end();
			return;
		case '/favicon.ico':
			response.writeHead(204);
			response.end();
			return;
	}
	const file = pathname === '/' ? 'index.html' : pathname.slice(1);
	const source = await read(path.basename(file));
	send(
		CONTENT_TYPES[path.extname(file)] ?? 'text/plain',
		bug.edit?.file === file ? applyEdit(source, bug.edit) : source,
	);
}

function applyEdit(source: string, { from, to }: NonNullable<Bug['edit']>): string {
	if (source.split(from).length !== 2) throw new Error(`The fixture doesn't have exactly one ${JSON.stringify(from)}`);
	return source.replace(from, () => to);
}
