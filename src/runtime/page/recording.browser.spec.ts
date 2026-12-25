import { expect, it } from 'vitest';
import { hookNames } from '../../instrument/insertions.ts';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';
import { dedent } from '../testing/dedent.ts';

const DONE = 'document.documentElement.dataset.done = "";';

describeInBrowsers('recording', (open) => {
	it('has all the hooks that instrumented code calls', async () => {
		const { page } = await open({ files: pageWith('') });
		const isMissing = `(name) => typeof globalThis[name] !== 'function'`;
		expect(await page.evaluate(`${JSON.stringify(hookNames())}.filter(${isMissing})`)).toEqual([]);
	});

	it('records calls, async functions, generators and caught errors', async () => {
		const { finish } = await open({
			files: pageWith(`
				function fail() { inner(); throw new Error('x'); }
				function inner() {}
				function recover() { try { fail(); } catch { inner(); } }
				function* numbers() { yield 1; inner(); yield 2; }
				async function load() { inner(); await null; for (const n of numbers()) inner(); ${DONE} }
				recover();
				load();
			`),
		});
		const agent = await finish();
		expect(agent.draw()).toBe(
			dedent(`
				[script]
					(script)
						recover
							fail
								inner
							caught Error: x
							inner
						load
							inner
				...load
					numbers
					inner
					...numbers
						inner
					inner
					...numbers
			`),
		);
	});

	it('shows calls in the function whose iteration made them', async () => {
		const { finish } = await open({
			files: pageWith(`
				function* numbers() { try { yield 1; yield 2; } finally { close(); } }
				function close() {}
				function* delegate() { yield* numbers(); }
				function fallback() {}
				async function* pages() { yield {}; }
				async function loop(list) { for await (const { title = fallback() } of list) if (title) break; }
				async function main() {
					for (const n of delegate()) break;
					await loop([{}, Promise.resolve({ title: 'x' })]);
					await loop(pages());
					${DONE}
				}
				main();
			`),
		});
		const agent = await finish();
		expect(agent.draw()).toBe(
			dedent(`
				[script]
					(script)
						main
							delegate
								numbers
							...delegate
								...numbers
									close
							...delegate
							loop
				...loop
					fallback
				...loop
				...loop
				...main
					loop
						pages
				...loop
					fallback
					...pages
				...loop
				...main
			`),
		);
	});

	it('does not record built-in functions that the application replaced, when only the runtime calls them', async () => {
		const { finish } = await open({
			files: pageWith(
				`
					for (const name of ['test', 'exec']) {
						const native = RegExp.prototype[name];
						RegExp.prototype[name] = function wrapper(...args) { return Reflect.apply(native, this, args); };
					}
					const add = (name, properties) =>
						document.body.append(Object.assign(document.createElement(name), properties));
					add('script', { type: 'text/javascript', textContent: '1' });
					add('link', { rel: 'preload', as: 'script', href: '/x.js', integrity: 'sha256-x' });
					add('iframe', { src: 'about:blank#' });
					add('iframe', { srcdoc: '<b onclick="1"></b>' });
					document.body.innerHTML += '<b onclick="1"></b>';
					document.querySelector('a').click();
					${DONE}
				`,
				'<a href="#x">x</a>',
			),
		});
		expect((await finish()).draw()).not.toContain('wrapper');
	});

	it('describes caught errors without calling the application', async () => {
		const { finish, problems } = await open({
			files: pageWith(`
				class OwnError extends Error { get name() { return own(); } }
				class NamedError extends Error { name = 'NamedError'; }
				function own() { return 'own'; }
				function attempt(error) { try { throw error; } catch (caught) { return caught === error; } }
				function decompose(error) { try { throw error; } catch ({ message }) { return message; } }
				const errors = [
					new RangeError('range'), new TypeError(), new NamedError('named'), new OwnError('hidden'), Error,
					new DOMException('aborted', 'AbortError'), 'text', 1, null, undefined, Symbol('s'), {}, { message: 'plain' },
				];
				if (!errors.every(attempt)) throw new Error('The runtime changed an error');
				decompose(new Error('not known'));
				${DONE}
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		const caught = agent.draw().match(/(?<=caught ).*/g);
		expect(caught).toEqual([
			'RangeError: range',
			'TypeError',
			'NamedError: named',
			'hidden',
			'Error',
			'AbortError: aborted',
			'text',
			'1',
			'null',
			'undefined',
			'a symbol',
			'an object without a message',
			'plain',
			'something',
		]);
		expect(agent.draw()).not.toContain('own');
	});

	it('only describes a limited number of different errors', async () => {
		const { finish } = await open({
			files: pageWith(`
				const attempt = (text) => { try { throw text; } catch (error) {} };
				for (let i = 0; i < 1100; i++) attempt('No. ' + i);
				attempt('No. 0');
				${DONE}
			`),
		});
		const caught = (await finish()).draw().match(/(?<=caught ).*/g)!;
		expect(caught).toHaveLength(1101);
		expect(caught.filter((error) => error === 'something')).toHaveLength(100);
		expect(caught[999]).toBe('No. 999');
		expect(caught[1100]).toBe('No. 0');
	});

	it('connects callbacks with the calls that registered them', async () => {
		const { finish } = await open({
			files: pageWith(`
				const wait = (schedule) => new Promise((resolve) => schedule(() => resolve()));
				async function main() {
					await wait((next) => setTimeout(function timer() { next(); }, 1));
					await wait((next) => requestAnimationFrame(function frame() { next(); }));
					await wait((next) => queueMicrotask(function micro() { next(); }));
					await wait((next) => {
						let count = 0;
						const id = setInterval(function interval() { if (++count === 2) { clearInterval(id); next(); } }, 1);
					});
					await wait((next) => {
						const observer = new MutationObserver(function mutation() { next(); });
						observer.observe(document.body, { attributes: true });
						document.body.title = 'x';
					});
					await wait((next) => new ResizeObserver(function resize(_, o) { o.disconnect(); next(); }).observe(document.body));
					await wait((next) => document.startViewTransition(function transition() { next(); }));
					await wait((next) => document.startViewTransition({ types: ['x'], update: function update() { next(); } }));
					await wait((next) => {
						const request = new XMLHttpRequest();
						request.onload = function loaded() { next(); };
						request.open('GET', '/data.txt');
						request.send();
					});
					${DONE}
				}
				main();
			`),
		});
		const agent = await finish();
		const turns = agent
			.draw()
			.split('\n')
			.filter((line) => line.startsWith('['))
			.map((line) => line.replace(/ .*/, ''));
		expect(turns).toEqual([
			'[script]',
			'[timeout',
			'[raf',
			'[microtask',
			'[interval',
			'[interval',
			'[mutation-observer',
			'[resize-observer',
			'[view-transition',
			'[view-transition',
			'[on:load',
		]);
		// Every callback runs in the turn of the function that was registered.
		const callbacks = [
			['timeout', 'timer'],
			['raf', 'frame'],
			['view-transition', 'transition'],
			['view-transition', 'update'],
			['on:load', 'loaded'],
		];
		for (const [turn, callback] of callbacks) {
			expect(agent.draw()).toMatch(new RegExp(`\\[${turn} #\\d+\\]\\n  ${callback}\\n`));
		}
	});

	it('connects the reactions to promises with the calls that registered them', async () => {
		const { finish } = await open({
			files: pageWith(`
				const work = Promise.resolve(1);
				function ok() {}
				function failed() {}
				function done() { ${DONE} }
				function react() {
					work.then(ok);
					Promise.reject(1).then(ok, failed);
					Promise.reject(2).catch(failed);
				}
				function last() { setTimeout(() => work.finally(done)); }
				react();
				last();
			`),
		});
		const drawing = (await finish()).draw();
		const registrations = [...drawing.matchAll(/^ +\+then (#\d+)$/gm)].map(([, id]) => id!);
		const callbackOf = (id: string): string | undefined => new RegExp(`\\[then ${id}\\]\\n +(\\w+)`).exec(drawing)?.[1];
		expect(registrations.map(callbackOf).filter(Boolean)).toEqual(['ok', 'failed', 'failed', 'done']);
		expect(drawing).not.toMatch(/\[then\]/);
	});

	it('connects the callbacks of functions that not every browser has', async () => {
		const { page, finish } = await open({
			files: pageWith(`
				const wait = (schedule) => new Promise((resolve) => schedule(() => resolve()));
				function never() {}
				async function main() {
					const causes = [];
					if (window.requestIdleCallback) {
						causes.push('idle');
						cancelIdleCallback(requestIdleCallback(never));
						await wait((next) => requestIdleCallback(function idle() { next(); }));
					}
					if (window.scheduler?.postTask) {
						causes.push('post-task');
						await wait((next) => scheduler.postTask(function task() { next(); }));
					}
					document.title = causes.join();
					${DONE}
				}
				main();
			`),
		});
		const drawing = (await finish()).draw();
		const causes = (await page.title()).split(',').filter(Boolean);
		const turns = [...drawing.matchAll(/^\[(idle|post-task) #\d+\]\n {2}(\w+)$/gm)].map(([, cause, name]) => [
			cause,
			name,
		]);
		expect(turns).toEqual(causes.map((cause) => [cause, { idle: 'idle', 'post-task': 'task' }[cause]]));
		expect(drawing).not.toContain('never');
	});

	it('records that registrations end', async () => {
		const { finish } = await open({
			files: pageWith(
				`
				const button = document.querySelector('button');
				function never() {}
				function always() {}
				clearTimeout(setTimeout(never, 50));
				cancelAnimationFrame(requestAnimationFrame(never));
				button.addEventListener('click', never);
				button.removeEventListener('click', never);
				button.onclick = never;
				button.onclick = always;
				button.click();
				button.onclick = null;
				button.click();
				${DONE}
			`,
				'<button></button>',
			),
		});
		expect((await finish()).draw()).toBe(
			dedent(`
				[script]
					(script)
						+timeout #1
						-#1
						+raf #2
						-#2
						+on:click #3
						-#3
						+on:click #4
						+on:click #5
						-#4
						[on:click #5]
							always
						-#5
			`),
		);
	});

	it('records that a signal removes listeners', async () => {
		const { finish } = await open({
			files: pageWith(
				`
				const button = document.querySelector('button');
				const controller = new AbortController();
				const { signal } = controller;
				function never() {}
				function once() {}
				function always() {}
				signal.addEventListener('abort', function stop(event) { event.stopImmediatePropagation(); });
				button.addEventListener('click', always, { signal });
				button.addEventListener('click', once, { signal, once: true });
				button.addEventListener('focus', never, { signal: AbortSignal.any([signal]) });
				button.addEventListener('blur', never, { signal });
				button.removeEventListener('blur', never);
				signal.dispatchEvent(new Event('abort'));
				button.click();
				controller.abort();
				button.addEventListener('click', always);
				button.click();
				signal.dispatchEvent(new Event('abort'));
				${DONE}
			`,
				'<button></button>',
			),
		});
		expect((await finish()).draw()).toBe(
			dedent(`
				[script]
					(script)
						+on:abort #1
						+on:click #2
						+on:click #3
						+on:focus #4
						+on:blur #5
						-#5
						[on:abort #1]
							stop
						[on:click #2]
							always
						[on:click #3]
							once
						-#2
						[on:abort #1]
							stop
						-#4
						+on:click #6
						[on:click #6]
							always
						[on:abort #1]
							stop
			`),
		);
	});

	it('describes events that no traced code asked for', async () => {
		const { page, finish } = await open({
			files: {
				'/index.html': `<!doctype html><body><button id="save" onclick="save()">Save</button>
					<script>function save() { ${DONE} }</script></body>`,
			},
		});
		await page.click('#save');
		expect((await finish()).draw()).toBe(
			dedent(`
				[script]
					(script)
				[event:click button#save]
					(script)
						save
			`),
		);
	});

	it('knows the event of a handler in a shadow tree', async () => {
		const { page, finish } = await open({
			files: {
				'/index.html': `<!doctype html><body><div></div><script>
					document.querySelector('div').attachShadow({ mode: 'open' }).innerHTML =
						'<button id="save" onclick="save()">Save</button><button id="open" onclick="function go() { done() } var go; go()">Open</button>';
					function save() {}
					function done() { ${DONE} }
				</script></body>`,
			},
		});
		await page.click('#save');
		await page.click('#open');
		const kinds = (await finish()).draw().match(/\[event.*\]/g);
		expect(kinds).toEqual(['[event:click button#save]', '[event:click button#open]']);
	});

	it('gives the listeners of an event, and the microtasks after them, the same task', async () => {
		const { page, finish } = await open({
			files: pageWith(
				`
				const button = document.querySelector('button');
				button.addEventListener('click', () => { Promise.resolve().then(() => {}); });
				document.body.addEventListener('click', () => { setTimeout(() => { ${DONE} }); });
			`,
				'<button>x</button>',
			),
		});
		await page.click('button');
		const { events } = await finish();
		const tasks = events.flatMap((event) => (event.type === 'turn' ? [{ kind: event.kind, task: event.task }] : []));
		const [script, first, reaction, second, timer] = tasks;
		expect(tasks.map(({ kind }) => kind)).toEqual(['script', 'on:click', 'then', 'on:click', 'timeout']);
		expect([reaction!.task, second!.task]).toEqual([first!.task, first!.task]);
		expect(script!.task).toBeLessThan(first!.task);
		expect(first!.task).toBeLessThan(timer!.task);
	});

	it('counts the callbacks of a frame as one task, and timers as tasks of their own', async () => {
		const { finish } = await open({
			files: pageWith(`
				const frame = document.createElement('iframe');
				document.body.append(frame);
				const { contentWindow } = frame;
				setTimeout(() => {});
				setTimeout(() => {
					requestAnimationFrame(() => { new ResizeObserver(() => {}).observe(document.body); });
					contentWindow.requestAnimationFrame(() => {});
					requestAnimationFrame(() => { requestAnimationFrame(() => { ${DONE} }); });
				}, 5);
			`),
		});
		const { events } = await finish();
		const tasks: Record<string, number[]> = {};
		for (const event of events) if (event.type === 'turn') (tasks[event.kind] ??= []).push(event.task);
		expect(new Set(tasks.timeout).size).toBe(2);
		const [first, second, third, nextFrame] = tasks.raf!;
		expect([second, third, tasks['resize-observer']![0]]).toEqual([first, first, first]);
		expect(nextFrame).toBeGreaterThan(first!);
	});

	it('records return values only as types and hashes', async () => {
		const { finish } = await open({
			values: true,
			files: pageWith(`
				const secret = () => 'my secret';
				const same = () => 'my secret';
				const list = () => [1];
				const nothing = () => undefined;
				async function later() { await null; return 5; }
				secret(); same(); list(); nothing(); later().then(() => { ${DONE} });
			`),
		});
		const agent = await finish();
		const values = agent.events.flatMap((event) => (event.type === 'exit' && event.value ? [event.value] : []));
		expect(values).toEqual([
			expect.stringMatching(/^string#\d+$/),
			values[0],
			'array',
			'undefined',
			expect.stringMatching(/^number#\d+$/),
		]);
		expect(JSON.stringify(agent.messages)).not.toContain('my secret');
	});

	it('does not record the numbers that browsers give to callbacks as return values', async () => {
		const { finish } = await open({
			values: true,
			files: pageWith(`
				const wait = () => setTimeout(() => {}, 1);
				const repeat = () => { const id = setInterval(() => {}, 1000); return id; };
				const draw = async () => requestAnimationFrame(() => {});
				let id;
				const count = () => id;
				const countLater = async () => { await null; id = setTimeout(() => {}, 1); await null; return id; };
				wait(); repeat(); draw();
				id = setTimeout(() => {}, 1);
				count(); countLater().then(() => { ${DONE} });
			`),
		});
		const agent = await finish();
		const values = agent.events.flatMap((event) => (event.type === 'exit' && event.value ? [event.value] : []));
		// Another function could have scheduled the callback while this one waits, so then it's a number like any other.
		const number = expect.stringMatching(/^number#\d+$/);
		expect(values.slice(0, 5)).toEqual(['callback-id', 'callback-id', 'callback-id', number, number]);
	});

	it('repairs the stack after a script ended with an error', async () => {
		const { finish } = await open({
			files: {
				'/index.html': `<!doctype html><body><script>function fail() { throw 1; } fail();</script>
					<script>function next() { ${DONE} } next();</script></body>`,
			},
		});
		expect((await finish()).draw()).toBe(
			dedent(`
				[script]
					(script)
						fail
				[script]
					(script)
						next
			`),
		);
	});

	it('records modules and their imports', async () => {
		const { finish } = await open({
			files: {
				'/index.html': `<!doctype html><body><script type="module" src="/main.js"></script></body>`,
				'/main.js': `import { helper } from '/helper.js'; helper(); await null; helper(); ${DONE}`,
				'/helper.js': 'export function helper() {}\nhelper();',
			},
		});
		expect((await finish()).draw()).toBe(
			dedent(`
				(script)
					helper
				(script)
					helper
				...(script)
					helper
			`),
		);
	});
});
