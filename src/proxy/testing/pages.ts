/** Pages that use the features of browsers that a proxy can break. */
import { createHash } from 'node:crypto';
import type { Handler, Resource, Website } from './origin.ts';

export interface TestPage {
	name: string;
	path: string;
	/** What the page reports through `report()`, in any order. It's the same with and without the proxy. */
	expected: string[];
	/** Scripts that must have run instrumented, as `<agent> <kind> <path>`. */
	instrumented: string[];
	/** Load the page twice, for example because a service worker only controls the second one. */
	reload?: boolean;
	website: Website;
}

export function hash(text: string | Buffer, algorithm = 'sha256'): string {
	return `${algorithm}-${createHash(algorithm).update(text).digest('base64')}`;
}

/** Defines `report()`, which collects what the test compares. */
const REPORT = `
	window.reports = [];
	window.report = (text) => reports.push(String(text));
	addEventListener('securitypolicyviolation', (event) => report('violation: ' + event.effectiveDirective));
	addEventListener('error', ({ message }) => message && report('error: ' + (/\\w+Error/.exec(message)?.[0] ?? message)));
`;
const JAVASCRIPT = 'text/javascript';
const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
const html = (head: string, body: string): string =>
	`<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

const HELLO: Resource = { body: 'report("hello.js"); function hello() { return 1 } hello();' };
const DEPENDENCY: Resource = { body: 'export function dependency() { return "dependency" }' };

export function createPages({ app, cdn }: { app: string; cdn: string }): TestPage[] {
	const workerHost = `const listen = (worker) => { (worker.port ?? worker).onmessage = (event) => report(event.data) };`;
	const strictInline = 'report("allowed by hash\\r\\nwith line breaks");\r\nfunction inline() {} inline();';
	const importMap = JSON.stringify({
		imports: { dependency: '/dependency.js' },
		integrity: { '/dependency.js': hash(DEPENDENCY.body, 'sha384') },
	});
	const moduleInline = 'import { dependency } from "dependency"; report("module with " + dependency())';
	const handler = 'report("handler allowed by hash")';
	const clickInline = 'document.querySelector("button").click(); try { eval("1") } catch { report("eval is blocked") }';

	return [
		{
			name: 'scripts of all kinds',
			path: '/scripts',
			expected: [
				'hello.js',
				'strict: true',
				'plain text runs',
				'nosniff is blocked',
				'latin1: 233',
				'windows-1251: 1046',
				'error: SyntaxError',
				'data: script',
				'handler',
				'javascript: url',
				'srcdoc',
				'document.write',
				'hello.js',
				'characterSet: UTF-8',
				'module: 42 dependency',
				'currentScript: SCRIPT 1',
				'sourceURL in stack: true',
			],
			instrumented: [
				'window script /hello.js',
				'window script /strict.js',
				'window script /plain.txt',
				'window script /latin1.js',
				'window script /windows1251.js',
				'window module /module.js',
				'window module /dependency.js',
				'window handler /scripts',
				'window script /scripts',
			],
			website: {
				'/scripts': {
					body: html(
						`<script>${REPORT}</script>
						<script type="importmap">{"imports": {"dependency": "/dependency.js"}}</script>`,
						`<script src="/hello.js"></script>
						<script src="/strict.js"></script>
						<script src="/plain.txt"></script>
						<script src="/nosniff.txt" onerror="report('nosniff is blocked')"></script>
						<script src="/latin1.js"></script>
						<script src="/windows1251.js" charset="windows-1251"></script>
						<script src="/syntax.js"></script>
						<script src='data:text/javascript,report("data: script")'></script>
						<button onclick="report('handler'); return false"></button>
						<a href="javascript:void report('javascript: url')">link</a>
						<iframe srcdoc="<script>parent.report('srcdoc'); function inner() {} inner()</script>"></iframe>
						<script id="current">
							report('currentScript: ' + document.currentScript.tagName + ' ' + document.querySelectorAll('#current').length);
							report('characterSet: ' + document.characterSet);
							document.write('<script>report("document.write")<\\/script><script src="/hello.js?write"><\\/script>');
							document.querySelector('button').click();
							document.querySelector('a').click();
						</script>
						<script type="module" src="/module.js"></script>
						<script type="module">report('sourceURL in stack: ' + new Error().stack.includes('/scripts'))</script>`,
					),
				},
				'/hello.js': HELLO,
				'/strict.js': { body: '"use strict"; report("strict: " + (function () { return this === undefined })())' },
				'/plain.txt': { type: 'text/plain', body: 'report("plain text runs")' },
				'/nosniff.txt': {
					type: 'text/plain',
					headers: { 'x-content-type-options': 'nosniff' },
					body: 'report("nosniff is ignored")',
				},
				'/latin1.js': {
					type: 'text/javascript; charset=iso-8859-1',
					body: latin1('report("latin1: " + "\xe9".charCodeAt(0))'),
				},
				'/windows1251.js': { type: JAVASCRIPT, body: latin1('report("windows-1251: " + "\xc6".charCodeAt(0))') },
				'/syntax.js': { body: 'report("never runs"); let a = ;' },
				'/module.js': {
					body: `import data from './data.json' with { type: 'json' };
						import { dependency } from 'dependency';
						report('module: ' + data.value + ' ' + dependency())`,
				},
				'/dependency.js': DEPENDENCY,
				'/data.json': { type: 'application/json', body: '{"value": 42}' },
			},
		},
		{
			name: 'workers',
			path: '/workers',
			expected: [
				'worker: imported',
				'module worker: dependency',
				'shared worker',
				'blob worker: imported',
				'strict worker: imported',
			],
			instrumented: [
				'worker script /worker.js',
				'worker script /imported.js',
				'worker module /module-worker.js',
				'worker module /dependency.js',
				'sharedworker script /shared-worker.js',
				'worker script /imported.js',
				'worker script /strict-worker.js',
			],
			website: {
				'/workers': {
					body: html(
						`<script>${REPORT}</script>`,
						`<script>
							${workerHost}
							listen(new Worker('/worker.js'));
							listen(new Worker('/module-worker.js', { type: 'module' }));
							listen(new SharedWorker('/shared-worker.js'));
							const code = 'importScripts("${app}/imported.js?blob"); postMessage("blob worker: " + imported())';
							listen(new Worker(URL.createObjectURL(new Blob([code]))));
							listen(new Worker('/strict-worker.js'));
						</script>`,
					),
				},
				'/worker.js': { body: 'importScripts("/imported.js"); postMessage("worker: " + imported())' },
				'/imported.js': { body: 'function imported() { return "imported" }' },
				'/module-worker.js': {
					body: 'import { dependency } from "./dependency.js"; postMessage("module worker: " + dependency())',
				},
				'/dependency.js': DEPENDENCY,
				'/shared-worker.js': { body: 'onconnect = (event) => event.ports[0].postMessage("shared worker")' },
				'/strict-worker.js': {
					headers: { 'content-security-policy': `default-src 'none'; script-src ${app}/imported.js` },
					body: 'importScripts("/imported.js?strict"); postMessage("strict worker: " + imported())',
				},
			},
		},
		{
			// Once the website has a service worker, the proxy can't tell anymore what `fetch()` asks for.
			name: 'cached files with several uses',
			path: '/uses',
			expected: ['fresh', 'tagged'].flatMap((name) => [
				`${name}: true`,
				`${name}: as script`,
				`${name}: true`,
				`${name}: in worker`,
				`${name}: in frame`,
			]),
			instrumented: ['fresh', 'tagged'].flatMap((name) => [
				`window script /${name}.js`,
				`worker script /${name}.js`,
				`window script /${name}.html`,
			]),
			website: {
				'/uses': {
					body: html(
						`<script>${REPORT}</script>`,
						`<script>
							const add = (element) => new Promise((resolve) => (document.body.append(element), (element.onload = resolve)));
							const load = async (name, code) => {
								const url = '/' + name + '.js';
								const isOriginal = async (path) => !(await (await fetch(path)).text()).includes('_' + '_ft');
								report(name + ': ' + (await isOriginal(url) && await isOriginal('/' + name + '.html')));
								await add(Object.assign(document.createElement('script'), { src: url }));
								report(name + ': ' + (await isOriginal(url)));
								await new Promise((resolve) => (new Worker(url).onmessage = ({ data }) => resolve(report(data))));
								await add(Object.assign(document.createElement('iframe'), { src: '/' + name + '.html' }));
							};
							load('fresh');
							load('tagged');
						</script>`,
					),
				},
				...Object.fromEntries(
					['fresh', 'tagged'].flatMap((name) =>
						Object.entries({
							[`/${name}.js`]: `self.report ? report('${name}: as script') : postMessage('${name}: in worker')`,
							[`/${name}.html`]: `<!doctype html><script>parent.report('${name}: in frame')</script>`,
						}).map(([path, body]): [string, Handler] => [
							path,
							(request, response) => {
								if (name === 'fresh') response.setHeader('cache-control', 'max-age=600');
								else response.setHeader('etag', '"v1"');
								if (request.headers['if-none-match'] === '"v1"') return response.writeHead(304).end();
								response.setHeader('content-type', path.endsWith('.js') ? JAVASCRIPT : 'text/html');
								return response.end(body);
							},
						]),
					),
				),
			},
		},
		{
			name: 'a policy with nonces, strict-dynamic and Trusted Types',
			path: '/csp-nonce',
			expected: [
				'hello.js',
				'allowed by hash\r\nwith line breaks',
				'dynamic.js',
				'fetch is blocked',
				'innerHTML is blocked',
				'policy is blocked',
				'violation: script-src-elem',
				'violation: script-src-attr',
				'violation: connect-src',
				'violation: require-trusted-types-for',
				'violation: trusted-types',
			],
			instrumented: ['window script /hello.js', 'window script /csp-nonce', 'window script /dynamic.js'],
			website: {
				'/csp-nonce': {
					headers: {
						'content-security-policy': [
							"default-src 'none'",
							`script-src 'nonce-APP' 'strict-dynamic' '${hash(strictInline.replaceAll('\r\n', '\n'))}'`,
							"connect-src 'none'",
							// Firefox reports the icon of the website otherwise.
							"img-src 'self'",
							"require-trusted-types-for 'script'",
							'trusted-types app',
						].join('; '),
					},
					body: html(
						`<script nonce="APP">${REPORT}</script>`,
						`<script nonce="APP" src="/hello.js"></script>
						<script>${strictInline}</script>
						<script>report('inline script without a nonce runs')</script>
						<button onclick="report('handler runs')"></button>
						<script nonce="APP">
							document.querySelector('button').click();
							fetch('/hello.js').catch(() => report('fetch is blocked'));
							const policy = trustedTypes.createPolicy('app', { createScriptURL: (url) => url });
							try { trustedTypes.createPolicy('other', {}) } catch { report('policy is blocked') }
							const script = document.createElement('script');
							script.src = policy.createScriptURL('/dynamic.js');
							document.body.append(script);
							try { document.body.innerHTML += '<b>' } catch { report('innerHTML is blocked') }
						</script>`,
					),
				},
				'/hello.js': HELLO,
				'/dynamic.js': { body: 'report("dynamic.js")' },
			},
		},
		{
			name: 'a policy with hashes, in a header and in the document',
			path: '/csp-hash',
			expected: [
				'hello.js',
				'handler allowed by hash',
				'module with dependency',
				'eval is blocked',
				'violation: script-src',
				'violation: script-src-elem',
			],
			instrumented: [
				'window script /hello.js',
				'window script /csp-hash',
				'window module /csp-hash',
				'window module /dependency.js',
			],
			website: {
				'/csp-hash': {
					headers: { 'content-security-policy': "object-src 'none'; img-src 'self'" },
					body: `<!doctype html><html><head><meta charset="utf-8">
						<meta http-equiv="content-security-policy" content="default-src 'self'; script-src ${[
							...[REPORT, importMap, moduleInline, handler, clickInline].map((text) => `'${hash(text)}'`),
							`'${hash(HELLO.body)}'`,
							"'unsafe-hashes'",
							`${app}/dependency.js`,
						].join(' ')}">
						<script>${REPORT}</script><script type="importmap">${importMap}</script></head><body>
						<script src="/hello.js" integrity="${hash(HELLO.body)}"></script>
						<script type="module">${moduleInline}</script>
						<button onclick='${handler}'></button>
						<script>report("not listed, but runs")</script>
						<script>${clickInline}</script></body></html>`,
				},
				'/hello.js': HELLO,
				'/dependency.js': DEPENDENCY,
			},
		},
		{
			name: 'subresource integrity',
			path: '/integrity',
			expected: ['hello.js', 'hello.js', 'wrong hash is blocked', 'module with dependency'],
			instrumented: ['window script /hello.js', 'window module /module.js', 'window module /dependency.js'],
			website: {
				'/integrity': {
					body: html(
						`<script>${REPORT}</script>
						<script type="importmap">${JSON.stringify({
							imports: { dependency: '/dependency.js' },
							integrity: { '/dependency.js': hash(DEPENDENCY.body, 'sha384') },
						})}</script>
						<link rel="modulepreload" href="/dependency.js" integrity="${hash(DEPENDENCY.body, 'sha384')}">
						<link rel="preload" as="script" href="/hello.js" integrity="${hash(HELLO.body, 'sha512')}">`,
						`<script src="/hello.js" integrity="${hash(HELLO.body, 'sha512')}"></script>
						<script src="${cdn}/hello.js" crossorigin integrity="${hash(HELLO.body)}"></script>
						<script src="/wrong.js" integrity="${hash('other')}" onerror="report('wrong hash is blocked')"></script>
						<script type="module" src="/module.js" integrity="${hash(moduleInline)}"></script>`,
					),
				},
				'/hello.js': HELLO,
				'/wrong.js': { body: 'report("wrong hash runs")' },
				'/module.js': { body: moduleInline },
				'/dependency.js': DEPENDENCY,
			},
		},
		{
			name: 'a service worker with a cache',
			path: '/service-worker',
			reload: true,
			expected: ['controlled: true', 'cached.js', 'forwarded.js', 'made by the worker'],
			instrumented: ['window script /cached.js', 'window script /forwarded.js', 'window script /service-worker'],
			website: {
				'/service-worker': {
					body: html(
						`<script>${REPORT}</script>`,
						`<script>
							const { serviceWorker } = navigator;
							const load = (src) => document.body.append(Object.assign(document.createElement('script'), { src }));
							serviceWorker.register('/sw.js');
							serviceWorker.ready.then(async () => {
								if (!serviceWorker.controller) await new Promise((resolve) => (serviceWorker.oncontrollerchange = resolve));
								report('controlled: ' + (serviceWorker.controller !== null));
								load('/cached.js');
								load('/forwarded.js');
								report(await (await fetch('/made')).text());
							});
						</script>`,
					),
				},
				'/sw.js': {
					body: `
						addEventListener('install', (event) => {
							event.waitUntil(caches.open('v1').then((cache) => cache.addAll(['/cached.js'])).then(() => skipWaiting()));
						});
						addEventListener('activate', (event) => event.waitUntil(clients.claim()));
						addEventListener('fetch', (event) => {
							const { pathname } = new URL(event.request.url);
							if (pathname === '/cached.js') event.respondWith(caches.match('/cached.js'));
							else if (pathname === '/made') event.respondWith(new Response('made by the worker'));
							else event.respondWith(fetch(event.request));
						});`,
				},
				'/cached.js': { body: 'report("cached.js")' },
				'/forwarded.js': { body: 'report("forwarded.js")' },
			},
		},
		{
			name: 'frames',
			path: '/frames',
			expected: ['same origin', 'other origin', 'sandbox: null', 'empty frame', 'written frame'],
			instrumented: [
				'window script /frame?same%20origin',
				'window script /frame?other%20origin',
				'window script /in-frame.js?empty',
				'window script /in-frame.js?written',
				'window script /in-frame.js?sandbox',
			],
			website: {
				'/frames': {
					body: html(
						`<script>${REPORT} addEventListener('message', (event) => report(event.data));</script>`,
						`<iframe src="/frame?same origin"></iframe>
						<iframe src="${cdn}/frame?other origin"></iframe>
						<iframe src="/sandboxed" sandbox="allow-scripts"></iframe>
						<iframe id="empty"></iframe>
						<iframe id="written"></iframe>
						<script>
							const script = empty.contentDocument.createElement('script');
							script.src = '/in-frame.js?empty';
							script.dataset.message = 'empty frame';
							empty.contentDocument.body.append(script);
							written.contentDocument.write('<script src="/in-frame.js?written" data-message="written frame"><\\/script>');
							written.contentDocument.close();
						</script>`,
					),
				},
				'/frame': { body: '<script>parent.postMessage(decodeURI(location.search.slice(1)), "*")</script>' },
				'/sandboxed': {
					body: `<script>const data = 'sandbox: ' + origin</script><script src="/in-frame.js?sandbox"></script>`,
				},
				'/in-frame.js': {
					body: 'parent.postMessage(document.currentScript.dataset.message ?? data, "*")',
				},
			},
		},
		{
			name: 'a cached page with a policy',
			path: '/cached',
			reload: true,
			expected: ['hello.js', 'inline'],
			instrumented: ['window script /hello.js', 'window script /cached'],
			website: Object.fromEntries(
				Object.entries({
					'/cached': html(
						`<script nonce="APP">${REPORT}</script>`,
						`<script nonce="APP" src="/hello.js"></script><script nonce="APP">report('inline')</script>`,
					),
					'/hello.js': String(HELLO.body),
				}).map(([path, body]) => [
					path,
					(request, response) => {
						response.setHeader('content-security-policy', "script-src 'nonce-APP'");
						response.setHeader('cache-control', 'no-cache');
						response.setHeader('etag', '"v1"');
						if (request.headers['if-none-match'] === '"v1"') return response.writeHead(304).end();
						response.setHeader('content-type', path.endsWith('.js') ? JAVASCRIPT : 'text/html');
						return response.end(body);
					},
				]),
			),
		},
		{
			name: 'an old encoding',
			path: '/windows-1251',
			expected: ['windows-1251 1046', 'inherited 1046', 'fetched 65533'],
			instrumented: ['window script /windows-1251', 'window script /inherits.js'],
			website: {
				'/windows-1251': {
					type: 'text/html; charset=windows-1251',
					body: latin1(`<!doctype html><script>${REPORT}</script>
						<script>report(document.characterSet + ' ' + '\xc6'.charCodeAt(0))</script>
						<script src="/inherits.js"></script>
						<script>
							fetch('/data').then((response) => response.text()).then((text) => report('fetched ' + text.charCodeAt(0)));
						</script>`),
				},
				'/inherits.js': { type: JAVASCRIPT, body: latin1('report("inherited " + "\xc6".charCodeAt(0))') },
				'/data': { type: 'text/plain', body: latin1('\xc6') },
			},
		},
		{
			name: 'redirects, cookies and requests',
			path: '/start',
			expected: [
				'location: /network?a=1',
				'referrer: ',
				'cookie: visible=1',
				'request cookie: hidden=2; visible=1',
				'redirected.js',
				'cors: true hello',
				'post: 200000',
				'json: {"a":1}',
				'event stream: 1',
				'web socket: echo:hello',
				'xhr: 204',
				'missing: 404',
			],
			instrumented: ['window script /network?a=1', 'window script /redirected.js'],
			website: {
				'/start': {
					status: 302,
					headers: {
						location: '/network?a=1',
						'set-cookie': ['visible=1; Secure; SameSite=Lax', 'hidden=2; Secure; HttpOnly; SameSite=None; Path=/'],
					},
					body: '',
				},
				'/network': {
					body: html(
						`<script>${REPORT}</script>`,
						`<script src="/redirect.js"></script>
						<script>
							report('location: ' + location.pathname + location.search);
							report('referrer: ' + document.referrer);
							report('cookie: ' + document.cookie);
							const show = async (name, url, options) => report(name + ': ' + (await (await fetch(url, options)).text()));
							show('request cookie', '/cookie');
							show('post', '/length', { method: 'POST', body: 'x'.repeat(200000) });
							show('json', '/json.js');
							fetch('${cdn}/text').then(async (response) => report('cors: ' + response.ok + ' ' + (await response.text())));
							fetch('/missing').then((response) => report('missing: ' + response.status));
							const events = new EventSource('/events');
							events.onmessage = (event) => { report('event stream: ' + event.data); events.close() };
							const socket = new WebSocket(location.origin.replace('http', 'ws') + '/ws');
							socket.onopen = () => socket.send('hello');
							socket.onmessage = (event) => report('web socket: ' + event.data);
							const request = new XMLHttpRequest();
							request.open('GET', '/empty', false);
							request.send();
							report('xhr: ' + request.status);
						</script>`,
					),
				},
				'/redirect.js': { status: 302, headers: { location: `${cdn}/redirected.js` }, body: '' },
				'/redirected.js': { body: 'report("redirected.js")' },
				'/cookie': (request, response) => {
					response.end(String(request.headers.cookie).split('; ').sort().join('; '));
				},
				'/length': async (request, response) => {
					let length = 0;
					for await (const chunk of request) length += (chunk as Buffer).length;
					response.end(String(length));
				},
				'/json.js': { body: '{"a":1}' },
				'/text': { type: 'text/plain', body: 'hello' },
				'/empty': { status: 204, body: '' },
				'/events': (_request, response) => {
					response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
				},
			},
		},
	];
}

/** An application on `http://localhost`, with what reverse mode has to change. */
export function createReversePage(): TestPage {
	return {
		name: 'reverse mode',
		path: '/start',
		expected: [
			'secure: true',
			'hello.js',
			'worker: ok',
			'web socket: echo:hello',
			'post: same origin',
			'violation: script-src-elem',
		],
		instrumented: ['window script /page', 'window script /hello.js', 'worker script /worker.js'],
		website: {
			'/start': (request, response) => {
				response.writeHead(302, {
					location: `http://${request.headers.host}/page`,
					'set-cookie': ['plain=1; Path=/', 'domain=1; Domain=app.test; Secure; SameSite=Lax'],
				});
				response.end();
			},
			'/page': (request, response) => {
				response.writeHead(200, {
					'content-type': 'text/html',
					'content-security-policy': `script-src 'nonce-APP' http://${request.headers.host}; worker-src 'self'`,
				});
				response.end(
					html(
						`<script nonce="APP">${REPORT}</script>`,
						`<script src="/hello.js"></script>
						<script>report('inline script without a nonce runs')</script>
						<script nonce="APP">
							report('secure: ' + isSecureContext);
							report('cookies: ' + document.cookie.split('; ').sort().join('; '));
							new Worker('/worker.js').onmessage = (event) => report(event.data);
							fetch('/post', { method: 'POST' }).then(async (response) => report('post: ' + (await response.text())));
							const socket = new WebSocket(location.origin.replace('http', 'ws') + '/ws');
							socket.onopen = () => socket.send('hello');
							socket.onmessage = (event) => report('web socket: ' + event.data);
						</script>`,
					),
				);
			},
			'/hello.js': HELLO,
			'/worker.js': { body: 'postMessage("worker: ok")' },
			// Many servers protect themselves like this.
			'/post': ({ headers }, response) => {
				response.end(headers.origin === `http://${headers.host}` ? 'same origin' : 'refused');
			},
		},
	};
}
