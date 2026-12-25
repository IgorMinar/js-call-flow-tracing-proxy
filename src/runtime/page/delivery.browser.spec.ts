import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

const DONE = 'document.documentElement.dataset.done = "";';

/** A page that makes many calls right before the next page replaces it. */
function leavingPage(calls: number): string {
	return `
		function onHide() {}
		addEventListener('pagehide', () => { onHide(); });
		let count = 0;
		function call() { count++; }
		function leave() { for (let i = 0; i < ${calls}; i++) call(); location.href = '/next.html'; }
	`;
}

describeInBrowsers('delivery', (open) => {
	it('answers a flush request with everything so far', async () => {
		const { finish } = await open({
			files: pageWith(`
				function call() {}
				for (let i = 0; i < 100_000; i++) call();
				${DONE}
			`),
		});
		const agent = await finish();
		expect(agent.events.filter(({ type }) => type === 'enter')).toHaveLength(100_001);
		expect(agent.batches).toBeGreaterThan(4);
		expect(agent.messages[0]).toMatchObject({ type: 'agent', kind: 'window' });
		expect(agent.messages[1]).toMatchObject({ type: 'realm', id: 0, kind: 'window' });
	});

	it('sends the last events of a page that goes away', async () => {
		const { page, site } = await open({
			delay: 30,
			files: {
				...pageWith(leavingPage(50_000), '<button onclick="leave()">Leave</button>'),
				'/next.html': '<!doctype html><script>function next() {} next();</script>',
			},
		});
		await page.click('button');
		await page.waitForURL('**/next.html');
		await site.until(() => site.agents.length === 2 && site.agents[0]!.isClosed, 'the next page');
		const [first] = site.agents;
		expect(first!.all('incomplete')).toEqual([]);
		expect(first!.events.filter(({ type }) => type === 'enter')).toHaveLength(50_005);
		expect(first!.draw()).toMatch(/\[on:pagehide #1\]\n {2}\(arrow\)\n {4}onHide$/);
	});

	it('sends the last events of a page that opened its document again', async () => {
		const contents = `<script>${leavingPage(50_000)}</script><button onclick="leave()">Leave</button>`;
		const { page, site } = await open({
			delay: 30,
			files: {
				...pageWith(`
					addEventListener('load', () => {
						document.open();
						document.write(${JSON.stringify(contents).replaceAll('</', '<\\/')});
						document.close();
					});
				`),
				'/next.html': '<!doctype html><script>function next() {} next();</script>',
			},
		});
		await page.click('button');
		await page.waitForURL('**/next.html');
		await site.until(() => site.agents.length === 2 && site.agents[0]!.isClosed, 'the next page');
		expect(site.agents[0]!.all('incomplete')).toEqual([]);
		expect(site.agents[0]!.draw()).toMatch(/\[on:pagehide #\d+\]\n {2}\(arrow\)\n {4}onHide$/);
	});

	it('says when a page went away too fast to send everything', async () => {
		const { page, site } = await open({
			files: {
				...pageWith(leavingPage(200_000), '<button onclick="leave()">Leave</button>'),
				'/next.html': '<!doctype html>',
			},
		});
		await page.click('button');
		await page.waitForURL('**/next.html');
		await site.until(() => site.agents[0]!.isClosed, 'the end of the first page');
		const [first] = site.agents;
		const calls = first!.events.filter(({ type }) => type === 'enter').length;
		// It depends on the browser and the machine whether the browser can still send it.
		expect(calls === 200_005 || first!.all('incomplete').length > 0).toBe(true);
	});

	it("sends everything of a page that goes away before there's a connection", async () => {
		const { page, site } = await open({
			files: {
				...pageWith(`function call() {} call(); location.replace('/next.html');`),
				'/next.html': '<!doctype html>',
			},
		});
		await page.waitForURL('**/next.html');
		const hasEnded = (): boolean => site.agents.some(({ events, isClosed }) => isClosed && events.length > 0);
		await site.until(hasEnded, 'the end of the first page');
		const first = site.agents.find(({ events }) => events.length > 0)!;
		expect(first.only('agent').url).toBe(`${site.url}/index.html`);
		expect(first.all('incomplete')).toEqual([]);
		expect(first.draw()).toBe('[script]\n  (script)\n    call');
	});

	it('says when it had to drop events, and goes on with the next task', async () => {
		const { finish } = await open({
			config: { maxBacklog: 1000 },
			files: pageWith(`
				function early() {}
				for (let i = 0; i < 100_000; i++) early();
				setTimeout(() => { late(); ${DONE} }, 500);
				function late() {}
			`),
		});
		const agent = await finish();
		expect(agent.only('incomplete').reason).toContain('too slow');
		expect(agent.draw()).toMatch(/\[timeout.*\]\n {2}\(arrow\)\n {4}late$/);
	});

	it('goes on after the connection was lost', async () => {
		let connections = 0;
		const { site, finish } = await open({
			onConnection(socket) {
				if (++connections === 1) setTimeout(() => socket.terminate(), 300);
			},
			files: pageWith(`
				function first() {}
				function later() { new Function('return 1')(); ${DONE} }
				first();
				setTimeout(later, 1000);
			`),
		});
		const agent = await finish();
		expect(connections).toBe(2);
		expect(site.agents).toHaveLength(1);
		expect(agent.all('incomplete')).toEqual([]);
		expect(agent.draw()).toBe('[script]\n  (script)\n    first\n    +timeout #1\n[timeout #1]\n  later\n    anonymous');
	});

	it("doesn't slow down an application too much", async () => {
		const files = pageWith(`
			function fibonacci(n) { return n < 2 ? n : fibonacci(n - 1) + fibonacci(n - 2); }
			fibonacci(20);
			const start = performance.now();
			fibonacci(24);
			document.documentElement.dataset.done = performance.now() - start;
		`);
		const { page, finish } = await open({ files });
		await finish();
		const duration = Number(await page.locator('html').getAttribute('data-done'));
		// About 150,000 calls. They usually take 2 to 5 ms, but this machine can be busy.
		expect(duration).toBeLessThan(150);
	});
});

describeInBrowsers('the virtual clock', (open) => {
	/** Runs an async function in a page, and returns its result. In the page, `real()` is the real time. */
	const evaluate = async (code: string, files: Record<string, string> = {}): Promise<Record<string, unknown>> => {
		const { page, finish } = await open({
			virtualClock: true,
			files: {
				...pageWith(`
					const real = () => performance.mark('x').startTime;
					(async () => {
						document.documentElement.dataset.result = JSON.stringify(await (${code})());
						${DONE}
					})();
				`),
				...files,
			},
		});
		await finish();
		return JSON.parse((await page.locator('html').getAttribute('data-result'))!) as Record<string, unknown>;
	};

	it('stands still during a task, except that each reading moves it a bit', async () => {
		const readings = await evaluate(`async () => {
			const readings = {};
			const isBit = (time) => time >= 0 && time < 0.1;
			const block = () => { for (const start = real(); real() - start < 10;); };
			await new Promise((resolve) => setTimeout(resolve));
			const first = performance.now();
			block();
			readings.sameTask = isBit(performance.now() - first);
			readings.json = performance.toJSON().timeOrigin === performance.timeOrigin;
			readings.date = Math.abs(Date.now() - (performance.timeOrigin + performance.now())) < 2;
			readings.newDate = new Date() - Date.now() <= 1;
			const start = performance.now();
			await new Promise((resolve) => setTimeout(resolve, 20));
			readings.timer = performance.now() - start >= 20;
			const frame = await new Promise((resolve) => requestAnimationFrame((time) => {
				readings.frame = isBit(performance.now() - time);
				block();
				resolve(time);
			}));
			readings.nextFrame = await new Promise((resolve) => requestAnimationFrame(resolve)) > frame;
			addEventListener('x', (event) => { readings.event = isBit(performance.now() - event.timeStamp); });
			dispatchEvent(new Event('x'));
			const iframe = document.createElement('iframe');
			document.body.append(iframe);
			const other = iframe.contentWindow.performance;
			readings.iframe = Math.abs(other.timeOrigin + other.now() - performance.timeOrigin - performance.now()) <= 2;
			return readings;
		}`);
		expect(readings).toEqual({
			sameTask: true,
			json: true,
			date: true,
			newDate: true,
			timer: true,
			frame: true,
			nextFrame: true,
			event: true,
			iframe: true,
		});
	});

	it('is one clock for a page and its iframes', async () => {
		const { problems } = await evaluate(
			`async () => {
				const problems = [];
				const addFrame = (src) => new Promise((resolve) => {
					const frame = document.createElement('iframe');
					if (src) Object.assign(frame, { src, onload: () => resolve(frame.contentWindow) });
					document.body.append(frame);
					// Now the window already has the runtime when the page loads, and some browsers use the same window for it.
					frame.contentWindow.performance.now();
					if (!src) resolve(frame.contentWindow);
				});
				const windows = [window, await addFrame(), await addFrame('/frame.html'), await addFrame('/slow-frame.html')];
				let last = 0;
				const check = () => {
					for (const { performance, Date, Event } of [...windows, ...windows]) {
						const times = {
							now: performance.timeOrigin + performance.now(),
							event: performance.timeOrigin + new Event('x').timeStamp,
							date: Date.now() + 1,
							newDate: +new Date() + 1,
						};
						for (const name in times) if (times[name] < last) problems.push(name + ' ' + (times[name] - last));
						last = times.now;
						if (times.date - 1 > last) problems.push('date is ahead');
						if (performance.now() < 0) problems.push('negative');
					}
				};
				for (const { setTimeout, requestAnimationFrame, performance } of [...windows]) {
					check();
					await new Promise((resolve) => setTimeout(resolve, 3));
					check();
					const frame = performance.timeOrigin + await new Promise((resolve) => requestAnimationFrame(resolve));
					if (frame < last) problems.push('frame ' + (frame - last));
					for (const start = real(); real() - start < 10;);
					// The time stands still, so this window is newer than the current time.
					windows.push(await addFrame());
					check();
				}
				const removed = windows[2];
				document.querySelectorAll('iframe')[1].remove();
				if (Math.abs(removed.Date.now() - Date.now()) > 1) problems.push('removed iframe');
				return { problems };
			}`,
			{ '/frame.html': '<!doctype html>', '/slow-frame.html': '<!doctype html>' },
		);
		expect(problems).toEqual([]);
	});

	it('never shows a callback that less time than its delay has passed', async () => {
		const { shortest } = await evaluate(`async () => {
			const timers = {
				setTimeout: (callback) => setTimeout(callback, 5),
				text: (callback) => setTimeout(callback, '5'),
				setInterval(callback) { const id = setInterval(() => { clearInterval(id); callback(); }, 5); },
				abort: (callback) => { AbortSignal.timeout(5).onabort = callback; },
				rejection: (callback) => { fetch('/slow', { signal: AbortSignal.timeout(5) }).catch(callback); },
			};
			if (window.scheduler?.postTask) timers.postTask = (callback) => scheduler.postTask(callback, { delay: 5 });
			if (window.requestIdleCallback) {
				timers.idle = (callback) => {
					const isBusy = () => { if (callback) { for (const start = real(); real() - start < 2;); setTimeout(isBusy); } };
					isBusy();
					requestIdleCallback((deadline) => { if (deadline.didTimeout) callback(); else callback(Infinity); callback = null; }, { timeout: 5 });
				};
			}
			const shortest = {};
			for (const name in timers) {
				shortest[name] = Infinity;
				for (let i = 0; i < 15; i++) {
					// Each reading moves the clock a bit, up to the real time.
					for (const start = real(); real() - start < 1;) performance.now();
					const start = performance.now();
					const skipped = await new Promise((resolve) => timers[name](resolve));
					if (skipped !== Infinity) shortest[name] = Math.min(shortest[name], performance.now() - start);
				}
			}
			return { shortest: Object.entries(shortest).filter(([, elapsed]) => elapsed < 5) };
		}`);
		expect(shortest).toEqual([]);
	});

	it('also stands still for `Temporal` and in idle callbacks', async () => {
		const readings = await evaluate(`async () => {
			const block = () => { for (const start = real(); real() - start < 10;); };
			await new Promise((resolve) => setTimeout(resolve));
			const readings = {};
			const before = Date.now();
			block();
			if (window.Temporal) {
				const { Now, Instant } = Temporal;
				const day = Now.zonedDateTimeISO('Asia/Tokyo');
				const times = [Now.instant(), day, Now.plainDateTimeISO().toZonedDateTime(Now.timeZoneId())];
				readings.temporal = times.every(({ epochMilliseconds }) => epochMilliseconds - before <= 1);
				readings.parts = String(Now.plainDateISO('Asia/Tokyo')) === String(day.toPlainDate());
				readings.time = Now.plainTimeISO('Asia/Tokyo').since(day.toPlainTime()).total('milliseconds') <= 1;
			}
			if (window.requestIdleCallback) {
				readings.idle = await new Promise((resolve) => requestIdleCallback((deadline) => {
					const remaining = deadline.timeRemaining();
					block();
					resolve(remaining === 0 || remaining - deadline.timeRemaining() < 0.1);
				}));
			}
			return readings;
		}`);
		expect(Object.entries(readings).filter(([, isRight]) => !isRight)).toEqual([]);
	});

	it('lets an application wait in a loop', async () => {
		const { waited } = await evaluate(`async () => {
			const start = real();
			for (const start = performance.now(); performance.now() - start < 200;);
			return { waited: real() - start };
		}`);
		expect(waited).toBeGreaterThan(195);
		expect(waited).toBeLessThan(400);
	});

	it('knows how long a synchronous request took', async () => {
		const { waited } = await evaluate(
			`async () => {
				const start = performance.now();
				const request = new XMLHttpRequest();
				request.open('GET', '/slow.txt', false);
				request.send();
				return { waited: performance.now() - start, real: real() - start };
			}`,
			{ '/slow.txt': 'x'.repeat(10) },
		);
		expect(waited).toBeGreaterThanOrEqual(99);
	});

	it("doesn't run ahead when there are many short tasks", async () => {
		const { ahead } = await evaluate(`async () => {
			const { port1, port2 } = new MessageChannel();
			for (let i = 0; i < 1000; i++) {
				await new Promise((resolve) => { port1.onmessage = resolve; port2.postMessage(0); });
			}
			return { ahead: performance.now() - real() };
		}`);
		expect(ahead).toBeLessThan(1);
	});

	it('comes with repeatable random numbers, if the configuration asks for it', async () => {
		const files = pageWith('document.documentElement.dataset.done = [Math.random(), Math.random()];');
		const results: (string | null)[] = [];
		for (const randomSeed of [1, 1, 2]) {
			const { page, finish } = await open({ files, config: { randomSeed } });
			await finish();
			results.push(await page.locator('html').getAttribute('data-done'));
		}
		const [first, second, third] = results;
		expect(second).toBe(first);
		expect(third).not.toBe(first);
		expect(first).toMatch(/^0\.\d+,0\.\d+$/);
	});
});
