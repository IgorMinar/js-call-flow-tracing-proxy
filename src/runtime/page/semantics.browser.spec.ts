import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import type { Open } from '../testing/browsers.ts';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

/** Runs a script with and without the runtime, and returns what it writes with `log()` each time. */
async function runBoth(
	open: Open,
	script: string,
	body = '',
	otherFiles: Record<string, string> = {},
): Promise<{ plain: string[]; traced: string[] }> {
	const page = pageWith(
		`
			const lines = [];
			const log = (...values) => { lines.push(values.map(String).join(' ')); };
			const finish = () => {
				document.documentElement.dataset.log = JSON.stringify(lines);
				document.documentElement.dataset.done = '';
			};
			${script}
		`,
		body,
	);
	const files = { ...page, ...otherFiles };
	const results: string[][] = [];
	for (const path of ['/plain/index.html', '/index.html']) {
		const { page } = await open({ files, virtualClock: true }, path);
		const root = page.locator('html[data-done]');
		await root.waitFor({ state: 'attached', timeout: 10_000 });
		results.push(JSON.parse((await root.getAttribute('data-log'))!) as string[]);
	}
	return { plain: results[0]!, traced: results[1]! };
}

describeInBrowsers('a traced application', (open, browserName) => {
	it('runs everything in the same order', async () => {
		const puzzle = await readFile(new URL('../../../test/fixtures/order-puzzle.js', import.meta.url), 'utf8');
		// WebKit makes `finally()` two microtasks slower as soon as anything assigns `Promise.prototype.then`, even the
		// original function. Applications with zone.js or core-js have the same effect.
		const setup = browserName === 'webkit' ? 'Promise.prototype.then = Promise.prototype.then;' : '';
		const { plain, traced } = await runBoth(open, `${setup}${puzzle}`);
		expect(plain.length).toBeGreaterThan(90);
		expect(traced).toEqual(plain);
	});

	it('gets errors in the window that the failing function belongs to', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const frame = document.createElement('iframe');
				document.body.append(frame);
				const other = frame.contentWindow;
				for (const [name, target] of Object.entries({ page: window, frame: other })) {
					target.addEventListener('error', (event) => { log(name, event.message); event.preventDefault(); });
				}
				const fail = (name) => new other.Function('throw new Error("' + name + '")');
				for (const schedule of ['setTimeout', 'queueMicrotask', 'requestAnimationFrame']) window[schedule](fail(schedule));
				addEventListener('x', fail('listener'));
				addEventListener('x', Object.assign(new other.Object(), { handleEvent: fail('object') }));
				dispatchEvent(new Event('x'));
				document.body.onclick = fail('handler');
				document.body.click();
				new MutationObserver(fail('observer')).observe(document.body, { attributes: true });
				document.body.setAttribute('class', 'x');
				requestAnimationFrame(() => setTimeout(finish, 20));
			`,
		);
		expect(plain).toHaveLength(7);
		// A timer can run before or after a frame.
		expect(traced.sort()).toEqual(plain.sort());
	});

	it('can use proxies as callbacks', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				addEventListener('error', (event) => { log('error'); event.preventDefault(); });
				const getPrototypeOf = () => { throw new RangeError('not for the runtime'); };
				const working = new Proxy(function () { log('called'); }, { getPrototypeOf });
				const { proxy: revoked, revoke } = Proxy.revocable(() => {}, {});
				revoke();
				const uses = {
					addEventListener: (callback) => addEventListener('x', callback),
					onclick: (callback) => { document.body.onclick = callback; },
					setTimeout: (callback) => { setTimeout(callback); },
					queueMicrotask: (callback) => queueMicrotask(callback),
					requestAnimationFrame: (callback) => { requestAnimationFrame(callback); },
					then: (callback) => { Promise.resolve().then(callback).catch((error) => log('rejected', error.name)); },
					MutationObserver: (callback) => new MutationObserver(callback).observe(document.body, { attributes: true }),
				};
				for (const callback of [working, revoked]) {
					for (const [name, use] of Object.entries(uses)) {
						try { use(callback); log(name, 'works'); } catch (error) { log(name, error.name); }
					}
				}
				dispatchEvent(new Event('x'));
				document.body.click();
				document.body.title = 'x';
				requestAnimationFrame(() => setTimeout(finish, 20));
			`,
		);
		expect(plain).toContain('addEventListener works');
		expect(plain).toContain('called');
		// A timer can run before or after a frame.
		expect(traced.sort()).toEqual(plain.sort());
	});

	it('sees the same functions', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const describe = (object, name) => {
					const { value, get, set, ...attributes } = Object.getOwnPropertyDescriptor(object, name);
					for (const f of [value, get, set]) {
						if (!f) continue;
						log(name, f.name, f.length, Object.getOwnPropertyNames(f).sort(), 'prototype' in f, f.toString());
					}
					log(JSON.stringify(attributes));
				};
				for (const name of [
					'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'queueMicrotask',
					'MutationObserver', 'ResizeObserver', 'Worker', 'Date', 'Function', 'onclick',
				]) describe(window, name);
				for (const name of ['addEventListener', 'removeEventListener']) describe(EventTarget.prototype, name);
				for (const name of ['setAttribute', 'getAttribute']) describe(Element.prototype, name);
				for (const name of ['observe', 'disconnect']) describe(MutationObserver.prototype, name);
				describe(HTMLIFrameElement.prototype, 'contentWindow');
				describe(Document.prototype, 'startViewTransition');
				describe(HTMLElement.prototype, 'onclick');
				describe(Promise.prototype, 'then');
				for (const name of ['now', 'timeOrigin', 'toJSON']) describe(Performance.prototype, name);
				describe(AbortSignal, 'timeout');
				if (window.requestIdleCallback) describe(IdleDeadline.prototype, 'timeRemaining');
				if (window.Temporal) for (const name of Object.keys(Object.getOwnPropertyDescriptors(Temporal.Now))) describe(Temporal.Now, name);
				describe(Function.prototype, 'toString');
				log(MutationObserver.prototype.constructor === MutationObserver, Date.prototype.constructor === Date);
				log((() => {}).constructor === Function, new Date() instanceof Date, Function('') instanceof Function);
				function own(a, b = () => a) { try { return b(); } catch { return 1; } }
				log(own, own.toString(), String(async (x) => await x), class { m() { return 1; } });
				log(Object.keys(window).filter((name) => name.includes('__' + 'ft')));
				finish();
			`,
		);
		expect(traced).toEqual(plain);
	});

	it('gets the same errors', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const attempt = (callback) => {
					try { log('returned', callback()); } catch (error) { log(error.name, error instanceof Error); }
				};
				attempt(() => setTimeout());
				attempt(() => queueMicrotask(1));
				attempt(() => requestAnimationFrame({}));
				attempt(() => new setTimeout(() => {}));
				attempt(() => addEventListener('x'));
				attempt(() => addEventListener('x', 1));
				attempt(() => addEventListener('x', null));
				attempt(() => addEventListener(Symbol(), () => {}));
				attempt(() => EventTarget.prototype.addEventListener.call({}, 'x', () => {}));
				attempt(() => Promise.prototype.then.call({}, () => {}));
				attempt(() => MutationObserver(() => {}));
				attempt(() => new MutationObserver());
				attempt(() => new Function('}'));
				attempt(() => Worker('x'));
				attempt(() => Performance.prototype.now.call({}));
				attempt(() => Performance.prototype.timeOrigin);
				attempt(() => Performance.prototype.toJSON());
				attempt(() => AbortSignal.timeout());
				attempt(() => AbortSignal.timeout(-1));
				if (window.Temporal) attempt(() => Temporal.Now.plainDateISO('nowhere'));
				attempt(() => document.body.setAttribute('1', 'x'));
				attempt(() => document.body.setAttribute('onclick'));
				attempt(() => Function.prototype.toString.call({}));
				attempt(() => typeof Date());
				attempt(() => new Date(2020, 1, 1).getMonth());
				finish();
			`,
		);
		expect(traced).toEqual(plain);
	});

	it('can use event listeners in unusual ways', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const target = new EventTarget();
				const send = () => target.dispatchEvent(new Event('x'));
				const listener = () => log('listener');
				const controller = new AbortController();
				target.addEventListener('x', listener, { signal: controller.signal });
				send();
				controller.abort();
				send();
				target.addEventListener('x', listener);
				target.addEventListener('x', listener, { capture: false, passive: true });
				send();
				target.removeEventListener('x', listener, true);
				send();
				target.removeEventListener('x', listener);
				send();
				target.addEventListener('x', listener, { once: true });
				send();
				target.addEventListener('x', listener, { once: true });
				send();
				send();
				const late = {};
				target.addEventListener('x', late);
				late.handleEvent = function (event) { log('late', this === late, event.type, arguments.length); };
				send();
				target.addEventListener({ toString: () => 'x' }, () => log('converted'));
				send();
				const noisy = {};
				for (const name of ['capture', 'once', 'passive', 'signal']) {
					Object.defineProperty(noisy, name, { get() { log('reads ' + name); } });
				}
				target.addEventListener('z', listener, noisy);
				target.removeEventListener('z', listener, noisy);
				const frame = document.createElement('iframe');
				document.body.append(frame);
				const other = frame.contentWindow.EventTarget.prototype;
				const shared = () => log('shared');
				addEventListener('y', shared);
				other.removeEventListener.call(window, 'y', shared);
				dispatchEvent(new Event('y'));
				onerror = (...args) => { log('onerror', args.length); return true; };
				setTimeout(() => { throw new Error('x'); });
				setTimeout(finish, 20);
			`,
		);
		expect(plain).toContain('late true x 1');
		expect(traced).toEqual(plain);
	});

	it('can replace the properties of event handlers', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				// zone.js does it like this. Its getter turns the function of an attribute into a listener.
				const { get, set, ...rest } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick');
				Object.defineProperty(HTMLElement.prototype, 'onclick', {
					...rest,
					get() { log('get'); const handler = get.call(this); if (handler) this.removeAttribute('onclick'); return handler; },
					set(value) { log('set'); set.call(this, value); },
				});
				const button = document.createElement('button');
				document.body.append(button);
				button.setAttribute('onclick', 'log("replaced", this === event.target)');
				button.click();
				log(button.getAttribute('onclick'));
				log(typeof button.onclick, button.getAttribute('onclick'));
				const other = document.createElement('button');
				document.body.append(other);
				Object.defineProperty(other, 'onclick', { value: 'own' });
				other.setAttribute('onclick', 'log("own property")');
				other.click();
				log(other.onclick);
				finish();
			`,
		);
		expect(plain).toEqual(['replaced true', expect.any(String), 'get', 'function null', 'own property', 'own']);
		expect(traced).toEqual(plain);
	});

	it('sees only its own changes in mutation observers', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const describe = ({ type, target, attributeName, oldValue, addedNodes, removedNodes }) =>
					[type, target.nodeName, attributeName, oldValue, addedNodes.length, removedNodes.length];
				const options = { subtree: true, attributes: true, attributeOldValue: true, childList: true, characterData: true };
				const observer = new MutationObserver((records) => { for (const record of records) log(...describe(record)); });
				observer.observe(document, options);
				const onlyAttributes = new MutationObserver((records) => { log('attributes', records.length); });
				onlyAttributes.observe(document, { attributes: true, subtree: true });

				document.body.setAttribute('onclick', 'log("clicked")');
				document.body.title = 'x';
				document.body.click();
				const text = document.createTextNode('log("script")');
				const script = document.createElement('script');
				script.append(text);
				document.body.append(script);
				log(script.firstChild === text, text.data, script.childNodes.length);
				const wrapper = document.createElement('div');
				document.body.append(wrapper);
				wrapper.innerHTML = '<b onclick="log(1)"></b>';
				log(observer.takeRecords().map(describe).join('; '));
				setTimeout(() => {
					// Nothing but a change of the runtime isn't worth a call.
					observer.observe(script, options);
					script.remove();
					observer.disconnect();
					observer.observe(script, { childList: true, characterData: true, subtree: true });
					document.body.append(script);
					script.firstChild.remove();
					setTimeout(finish);
				});
			`,
			'<p onclick="log(2)">x</p><script id="last">log("in the page")</script>',
		);
		expect(plain.length).toBeGreaterThan(5);
		expect(traced).toEqual(plain);
	});

	it('gives event handler attributes the scope of their form', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const add = (parent, name, handler) => {
					const control = document.createElement(name);
					control.setAttribute('onclick', handler);
					parent.append(control);
					return control;
				};
				const formOf = (name) => {
					const form = document.createElement('form');
					form.name = name;
					form.onreset = () => log(name, 'reset');
					return form;
				};
				const [first, second] = [formOf('first'), formOf('second')];
				document.body.append(first, second);
				const button = add(first, 'button', 'event.preventDefault(); log(name || "none", action.length > 0); reset()');
				button.click();
				const box = document.createElement('div');
				const input = add(box, 'input', 'log(typeof reset, method)');
				second.append(box);
				input.click();
				const replaced = add(document.createElement('p'), 'input', 'log("never")');
				replaced.onclick = () => log('replaced');
				second.append(replaced);
				replaced.click();
				const alone = add(document.createElement('p'), 'button', 'log("alone", typeof reset)');
				alone.click();
				alone.dispatchEvent(new Event('click'));
				finish();
			`,
		);
		expect(plain).toContain('first reset');
		expect(traced).toEqual(plain);
	});

	it('calls mutation observers in the same order', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const watch = (name, options) => {
					const observer = new MutationObserver((records) => log(name, records.map(({ type, target }) => type + ' ' + target.id)));
					observer.observe(document, { subtree: true, ...options });
					return observer;
				};
				const change = (step, run) => {
					Promise.resolve().then(() => log(step, 'before'));
					run();
					Promise.resolve().then(() => log(step, 'after'));
				};
				addEventListener('load', async () => {
					watch('all', { attributes: true, childList: true });
					watch('filter', { attributeFilter: new Set(['onclick']), attributeOldValue: true });
					// The runtime changes this attribute of an element that isn't loaded yet.
					watch('src', { attributeFilter: ['src'] });
					watch('replaced', { childList: true }).observe(document, { subtree: true, attributes: true });
					const stopped = watch('stopped', { attributes: true });
					const external = document.createElement('script');
					external.src = URL.createObjectURL(new Blob(['log("external")'], { type: 'text/javascript' }));
					const isLoaded = new Promise((resolve) => { external.onload = resolve; });
					change('external', () => document.body.append(external));
					await isLoaded;

					const button = document.createElement('button');
					button.id = 'button';
					const script = document.createElement('script');
					script.id = 'script';
					script.text = 'queueMicrotask(() => log("in the script"))';
					change('insert', () => document.body.append(button, script));
					change('handler', () => button.setAttribute('onclick', 'log("clicked")'));
					stopped.disconnect();
					await new Promise((resolve) => setTimeout(resolve));
					change('another handler', () => button.setAttribute('onclick', 'log("clicked again")'));
					button.click();
					setTimeout(finish);
				});
			`,
		);
		expect(plain).toContain('filter attributes button');
		expect(traced).toEqual(plain);
	});

	it('can pass anything to a mutation observer', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const observer = new MutationObserver((records) => log(records.map(({ attributeName }) => attributeName)));
				const names = function* () { yield 'title'; yield { toString() { log('name'); return 'onclick'; } }; };
				const options = new Proxy({ attributeFilter: names(), childList: 1, other: 2 }, {
					get(target, name) { log('get', String(name)); return target[name]; },
				});
				log(observer.observe(document.body, options));
				Array.prototype[Symbol.iterator] = () => { throw new Error('not for the runtime'); };
				document.body.setAttribute('onclick', 'x()');
				document.body.title = 'x';
				document.body.id = 'x';
				const calls = [
					[], [document.body], [{}, { childList: true }], [document.body, null], [document.body, 1], [document.body, {}],
					[document.body, { attributeFilter: 1 }], [document.body, { attributeFilter: {} }],
					[document.body, { attributeFilter: names(), attributes: false }], [document.body, { attributeOldValue: false }],
				];
				for (let i = 0; i < calls.length; i++) {
					try { log(Reflect.apply(observer.observe, new MutationObserver(() => {}), calls[i])); } catch (error) { log(error.name); }
				}
				try { observer.observe.call({}, document.body, { childList: true }); } catch (error) { log(error.name); }
				try { observer.disconnect.call({}); } catch (error) { log(error.name); }
				log(observer.disconnect());
				setTimeout(finish);
			`,
		);
		expect(plain).toContain('get attributeFilter');
		expect(plain).toContain('TypeError');
		expect(traced).toEqual(plain);
	});

	it('calls mutation observers in the same order while the page loads', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const observer = new MutationObserver((records) => order.push('observer ' + records.length));
				observer.observe(document.body, { attributes: true });
				change('script');
				document.addEventListener('DOMContentLoaded', () => {
					change('listener');
					setTimeout(() => {
						log(order.join('; '));
						finish();
					});
				});
			`,
			`<script>
				const order = [];
				const change = (name) => {
					queueMicrotask(() => order.push(name + ' before'));
					document.body.title = name;
					queueMicrotask(() => order.push(name + ' after'));
				};
				const first = new MutationObserver((records) => order.push('first ' + records.map(({ target }) => target.nodeName)));
				first.observe(document, { attributes: true, childList: true, subtree: true });
			</script>
			<p onclick="log(2)">x</p>
			<script>first.disconnect(); first.observe(document.body, { attributes: true, childList: true, subtree: true }); change('second script');</script>`,
		);
		expect(plain[0]).toContain('script before; first BODY; observer 1; script after');
		expect(traced).toEqual(plain);
	});

	it('sees its own markup in scripts that are not recorded, also while the page loads', async () => {
		const takeOver = (name: string): string => `
			for (const element of document.querySelectorAll('[onclick]')) {
				const code = element.getAttribute('onclick');
				seen.push('${name}', code, element.getAttributeNames());
				element.removeAttribute('onclick');
				element.addEventListener('click', () => seen.push(eval(code)));
			}
			seen.push(document.querySelector('[type="module"]').outerHTML);`;
		const { plain, traced } = await runBoth(
			open,
			`
				addEventListener('load', () => {
					for (const element of document.querySelectorAll('div *')) element.click();
					log(seen.join('; '));
					finish();
				});
			`,
			`<div onclick="'ancestor'">
				<script>const seen = [];</script>
				<script type="module">() => 1</script>
				<p id="first" onclick="'before ' + this.id"></p>
				<script src="/plain/sync.js"></script>
				<i onclick="'after'"></i>
				<script>document.write('<b onclick="1"></b><script src="/plain/sync.js"><\\/script><u onclick="2"></u>');</script>
				<s onclick="'before the last one'"></s>
				<script async src="/plain/async.js"></script>
				<link rel="stylesheet" href="/slow.css">
			</div>`,
			{ '/sync.js': takeOver('sync'), '/async.js': takeOver('async'), '/slow.css': '' },
		);
		const inModule = '<script type="module">() => 1</script>';
		expect(plain[0]).toContain(`sync; 'ancestor'; onclick; sync; 'before ' + this.id; id,onclick; ${inModule}; `);
		expect(plain[0]).toContain(`async; 2; onclick; async; 'before the last one'; onclick; ${inModule}; `);
		expect(traced).toEqual(plain);
	});

	it('runs as many tasks as it wants while the page loads', async () => {
		const { page } = await open({
			prelude: `
				let searches = 0;
				const { querySelectorAll } = Document.prototype;
				Document.prototype.querySelectorAll = function () {
					searches++;
					return Reflect.apply(querySelectorAll, this, arguments);
				};`,
			files: {
				'/slow.js': '',
				...pageWith(
					'',
					`<script>
						const { port1, port2 } = new MessageChannel();
						let tasks = 0;
						port1.onmessage = () => {
							if (++tasks < 100) return port2.postMessage('');
							document.documentElement.dataset.done = searches;
						};
						port2.postMessage('');
					</script><script src="/slow.js"></script>`,
				),
			},
		});
		const root = page.locator('html[data-done]');
		await root.waitFor({ state: 'attached', timeout: 10_000 });
		// The runtime only looks for changed elements when the parser added something.
		expect(Number(await root.getAttribute('data-done'))).toBeLessThan(10);
	});

	it('can add properties to `Object.prototype`', async () => {
		const { plain, traced } = await runBoth(
			open,
			`
				const names = ['get', 'value', 'once', 'capture', 'passive', 'timeout', 'attributes'];
				const add = (name) => Object.defineProperty(
					Object.prototype, name, { __proto__: null, value: function added() {}, configurable: true, writable: true },
				);
				const use = async (x = 1) => {
					await null;
					const div = document.createElement('div');
					document.body.append(div);
					const listener = () => log('listener');
					div.addEventListener('click', listener);
					div.onclick = () => log('handler');
					div.click();
					div.click();
					div.removeEventListener('click', listener);
					div.innerHTML = '<b onclick="log(1)"></b>';
					div.firstChild.click();
					const observer = new MutationObserver((records) => log('changes', records.length));
					observer.observe(div, { attributes: true });
					div.setAttribute('onclick', 'log("attribute")');
					await null;
					observer.disconnect();
					const script = document.createElement('script');
					script.textContent = 'log("script")';
					document.body.append(script);
					log((0, eval)('1 + 1'), eval('x'), new Function('return 3')());
					for await (const y of [4]) log(y);
					await new Promise((resolve) => requestIdleCallback ? requestIdleCallback(resolve) : resolve());
					const frame = document.createElement('iframe');
					document.body.append(frame);
					await new Promise((resolve) => frame.contentWindow.setTimeout(resolve, 1));
					log(frame.contentWindow.eval('5'));
				};
				(async () => {
					for (const name of names) {
						log(name);
						add(name);
						try { await use(); } catch (error) { log(error); }
						delete Object.prototype[name];
					}
					finish();
				})();
			`.replace('requestIdleCallback ?', 'window.requestIdleCallback ?'),
		);
		expect(plain.filter((line) => line === 'script')).toHaveLength(7);
		expect(traced).toEqual(plain);
	});

	it('can replace and break built-in functions', async () => {
		const { finish, problems } = await open({
			files: pageWith(`
				const hostile = () => { throw new Error('The runtime called a function of the application'); };
				const setTimer = setTimeout;
				const methods = [
					[Array.prototype, ['push', 'map', 'join', 'forEach', 'slice', 'indexOf', Symbol.iterator]],
					[String.prototype, ['slice', 'replace', 'startsWith', 'includes', 'charCodeAt', 'indexOf', 'split']],
					[RegExp.prototype, ['exec', 'test', Symbol.replace]],
					[Map.prototype, ['get', 'set', 'has', 'delete', 'forEach']],
					[WeakMap.prototype, ['get', 'set', 'has', 'delete']],
					[Function.prototype, ['call', 'apply', 'bind']],
					[Reflect, ['apply', 'construct', 'defineProperty']],
					[Object, ['defineProperty', 'getOwnPropertyDescriptor', 'keys', 'entries', 'assign']],
					[JSON, ['stringify', 'parse']],
					[Math, ['floor', 'ceil', 'round', 'max', 'imul']],
					[WebSocket.prototype, ['send', 'close']],
					[Performance.prototype, ['now']],
					[window, ['WebSocket', 'setTimeout', 'queueMicrotask', 'Int32Array', 'Map', 'WeakMap']],
				];
				const replacements = methods.flatMap(([object, names]) => names.map((name) => ({ object, name })));
				for (let i = 0; i < replacements.length; i++) replacements[i].object[replacements[i].name] = hostile;
				Object.prototype.toJSON = Array.prototype.toJSON = hostile;
				let runs = 0;
				const target = new EventTarget();
				target.addEventListener('x', () => { runs++; });
				target.dispatchEvent(new Event('x'));
				const later = async () => { await null; runs++; };
				later().then(() => {
					setTimer(() => { document.documentElement.dataset.done = runs; }, 100);
				});
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(agent.draw()).toContain('...later');
		expect(agent.draw()).not.toContain('hostile');
	});

	it('can wrap built-in functions that the parser needs', async () => {
		const { finish, problems } = await open({
			files: pageWith(`
				for (const [object, name] of [[String.prototype, 'charCodeAt'], [Array.prototype, 'push'], [Map.prototype, 'get']]) {
					const native = object[name];
					object[name] = function wrapper(...args) { return Reflect.apply(native, this, args); };
				}
				const add = new Function('a', 'b', 'return a + b');
				document.documentElement.dataset.done = add(1, 2);
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(agent.draw()).toContain('anonymous');
		expect(agent.draw()).not.toContain('wrapper');
	});
});
