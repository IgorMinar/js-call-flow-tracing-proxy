import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';
import type { RecordedAgent, Site } from '../testing/site.ts';

const DONE = 'document.documentElement.dataset.done = "";';

async function findAgent(site: Site, kind: string): Promise<RecordedAgent> {
	const find = (): RecordedAgent | undefined =>
		site.agents.find((agent) => agent.all('agent').some((message) => message.kind === kind));
	await site.until(() => find() !== undefined, `the connection of a ${kind}`);
	return find()!;
}

describeInBrowsers('workers', (open) => {
	it.each([
		['blob:', 'classic', 'URL.createObjectURL(new Blob([source]))'],
		['data:', 'classic', '"data:text/javascript," + encodeURIComponent(source)'],
		['blob:', 'module', 'URL.createObjectURL(new Blob([source], { type: "text/javascript" }))'],
	])('from a %s URL are recorded (%s)', async (_scheme, type, createUrl) => {
		const { site, finish, problems } = await open({
			files: pageWith(`
				const source = "'use strict'; function answer() { postMessage(this === undefined); } onmessage = () => answer();";
				const url = ${createUrl};
				const worker = new Worker(url, { type: '${type}' });
				URL.revokeObjectURL(url);
				worker.onmessage = ({ data }) => { document.documentElement.dataset.done = data; };
				worker.postMessage(1);
			`),
		});
		await finish();
		const worker = await findAgent(site, 'worker');
		await worker.flush();
		expect(problems).toEqual([]);
		expect(worker.only('dynamic')).toMatchObject({ kind: type === 'module' ? 'module' : 'script' });
		expect(worker.draw()).toMatch(/\[on:message(?: #1)?.*\]\n {2}(onmessage|\(arrow\))\n {4}answer$/);
	});

	it('from a URL get the runtime from the proxy', async () => {
		const { site, finish } = await open({
			files: {
				...pageWith(`
					const worker = new Worker('/worker.js');
					worker.onmessage = () => { ${DONE} };
				`),
				'/worker.js': 'function start() { setTimeout(() => postMessage(1)); } start();',
			},
		});
		await finish();
		const worker = await findAgent(site, 'worker');
		await worker.flush();
		expect(worker.draw()).toBe('[script]\n  (script)\n    start\n      +timeout #1\n[timeout #1]\n  (arrow)');
	});

	it('can import modules, which are recorded from the start', async () => {
		const { site, finish, problems } = await open({
			files: {
				...pageWith(`
					const source = 'import { helper } from "' + origin + '/worker-helper.js"; postMessage(helper());';
					const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
					const worker = new Worker(url, { type: 'module' });
					worker.onmessage = () => { ${DONE} };
					worker.onerror = (event) => { console.log(event.message); };
				`),
				'/worker-helper.js': 'export function helper() { return 1; }\nhelper();',
			},
		});
		await finish();
		const worker = await findAgent(site, 'worker');
		await worker.flush();
		expect(problems).toEqual([]);
		expect(worker.draw()).toBe('(script)\n  helper\n(script)\n  helper');
	});

	it('send everything before they end', async () => {
		const { site, finish } = await open({
			files: pageWith(`
				const start = (source) => {
					const worker = new Worker(URL.createObjectURL(new Blob([source])));
					worker.onmessage = ({ data }) => {
						if (data === 'too late') return document.documentElement.dataset.late = '';
						worker.terminate();
						worker.terminate();
						setTimeout(() => { ${DONE} }, 300);
					};
				};
				start(\`
					function last() {}
					postMessage(1);
					const end = Date.now() + 100;
					while (Date.now() < end);
					last();
					postMessage('too late');
					setTimeout(function never() {}, 1);
				\`);
			`),
		});
		await finish();
		const worker = await findAgent(site, 'worker');
		await site.until(() => worker.isClosed, 'the end of the worker');
		expect(worker.draw()).toBe('[script]\n  (script)\n    last\n    +timeout #1');
		expect(site.agents.flatMap((agent) => agent.all('incomplete'))).toEqual([]);
	});

	it('that never return to the event loop still end, and the recording has a warning', async () => {
		const { site, finish } = await open({
			files: pageWith(`
				const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(1); while (true);'])));
				worker.onmessage = () => { worker.terminate(); setTimeout(() => { ${DONE} }, 400); };
			`),
		});
		const agent = await finish();
		expect(agent.only('warning').message).toContain('terminated');
		const worker = await findAgent(site, 'worker').catch(() => undefined);
		if (worker) await site.until(() => worker.isClosed, 'the end of the worker');
	});

	it("get code that the page can't read right away, without running other tasks unseen", async () => {
		const { site, finish } = await open({
			files: {
				...pageWith(`
					const { port1, port2 } = new MessageChannel();
					port1.onmessage = function inPage() {};
					port2.postMessage(0);
					(async () => {
						// The runtime can't know the text of these blobs.
						const read = async (code) => URL.createObjectURL(await new Response(code, { headers: { 'content-type': 'text/javascript' } }).blob());
						const workers = [
							new Worker(await read('function inClassic() {} inClassic(); postMessage(0);')),
							new Worker(await read('function inModule() {} inModule(); postMessage(0);'), { type: 'module' }),
						];
						await Promise.all(workers.map((worker) => new Promise((resolve) => { worker.onmessage = resolve; })));
						${DONE}
					})();
				`),
			},
		});
		const agent = await finish();
		expect(agent.draw()).toContain('inPage');
		expect(agent.all('warning')).toEqual([]);
		await site.until(() => site.agents.length === 3, 'both workers');
		const drawings: string[] = [];
		for (const worker of site.agents.slice(1)) {
			await worker.flush();
			drawings.push(worker.draw());
		}
		expect(drawings.join('\n')).toContain('inClassic');
		expect(drawings.join('\n')).toContain('inModule');
	});

	it('can close themselves', async () => {
		const { site } = await open({
			files: pageWith(`
				const source = 'function last() {} setTimeout(() => { close(); last(); setTimeout(() => {}); });';
				new Worker(URL.createObjectURL(new Blob([source])));
			`),
		});
		const worker = await findAgent(site, 'worker');
		await site.until(() => worker.isClosed, 'the end of the worker');
		expect(worker.draw()).toBe(
			'[script]\n  (script)\n    +timeout #1\n[timeout #1]\n  (arrow)\n    last\n    +timeout #2',
		);
	});

	it('can be shared', async () => {
		const { site, finish } = await open({
			files: pageWith(`
				const url = URL.createObjectURL(new Blob(['let count = 0; onconnect = ({ ports }) => ports[0].postMessage(++count);']));
				const connect = () => new Promise((resolve) => {
					new SharedWorker(url).port.onmessage = ({ data }) => resolve(data);
				});
				connect().then(connect).then((count) => { document.documentElement.dataset.done = count; });
			`),
		});
		await finish();
		const worker = await findAgent(site, 'sharedworker');
		await worker.flush();
		expect(worker.draw().match(/\[on:connect/g)).toHaveLength(2);
	});

	it('say which code they created as service workers', async () => {
		const { site, finish } = await open({
			files: {
				...pageWith(`(async () => {
					const { serviceWorker } = navigator;
					const isControlled = new Promise((resolve) => { serviceWorker.oncontrollerchange = resolve; });
					await serviceWorker.register('/worker.js');
					await isControlled;
					for (const src of ['/created.js', '/later.js', '/network.js', '/cached.js']) {
						await new Promise((resolve) => document.body.append(Object.assign(document.createElement('script'), { src, onload: resolve })));
					}
					await fetch('/data.js');
					${DONE}
				})()`),
				'/worker.js': `
					const create = () => new Response('', { headers: { 'content-type': 'text/javascript' } });
					const cached = async (request) => {
						const cache = await caches.open('x');
						await cache.add(request);
						return cache.match(request);
					};
					addEventListener('activate', (event) => event.waitUntil(clients.claim()));
					addEventListener('fetch', (event) => {
						const { pathname } = new URL(event.request.url);
						if (pathname === '/created.js' || pathname === '/data.js') event.respondWith(create());
						if (pathname === '/later.js') event.respondWith(Promise.resolve().then(create));
						if (pathname === '/network.js') event.respondWith(fetch(event.request));
						if (pathname === '/cached.js') event.respondWith(cached(event.request));
					});`,
				'/network.js': '1',
				'/cached.js': '1',
			},
		});
		await finish();
		const worker = await findAgent(site, 'serviceworker');
		await worker.flush();
		const created = worker.all('warning').map(({ message }) => /created \S+(\/\S+) itself/.exec(message)?.[1]);
		expect(created).toEqual(['/created.js', '/later.js']);
	});

	it('can be service workers', async () => {
		const { site, finish } = await open({
			files: {
				...pageWith(`navigator.serviceWorker.register('/worker.js').then(() => { ${DONE} });`),
				'/worker.js': `function install() { return new Promise((resolve) => setTimeout(resolve)); }
					addEventListener('install', (event) => { event.waitUntil(install()); });`,
			},
		});
		await finish();
		const worker = await findAgent(site, 'serviceworker');
		await site.until(() => worker.draw().includes('[timeout'), "the worker's timer");
		expect(worker.draw()).toBe(
			'[script]\n  (script)\n    +on:install #1\n[on:install #1]\n  (arrow)\n    install\n      (arrow)\n        +timeout #2\n[timeout #2]',
		);
	});
});
