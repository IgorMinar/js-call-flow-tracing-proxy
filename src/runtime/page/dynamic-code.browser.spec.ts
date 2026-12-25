import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';
import { dedent } from '../testing/dedent.ts';

const DONE = 'document.documentElement.dataset.done = "";';

describeInBrowsers('code that the application creates', (open) => {
	it('is recorded in all its forms', async () => {
		const { finish, problems } = await open({
			files: pageWith(`
				function called() {}
				(function direct() { const local = called; eval('local()'); })();
				window.eval('called(); var fromEval = 1');
				(function indirect(called) { (0, eval)('called()'); eval?.('called()'); })();
				new Function('f', 'return f()')(called);
				new (async () => {}).constructor('called()')();
				[...new (function* () {}).constructor('yield called()')()];
				new (async function* () {}).constructor('called()')().next();
				document.body.setAttribute('onclick', 'called()');
				document.body.click();
				setTimeout('called(); finish(fromEval)', 0);
				function finish(value) { if (value === 1) ${DONE} }
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		const drawing = agent.draw();
		expect(drawing).toBe(
			dedent(`
				[script]
					(script)
						direct
							(script)
								called
						(script)
							called
						indirect
							(script)
								called
							(script)
								called
						anonymous
							called
						anonymous
							called
						anonymous
							called
						...anonymous
						anonymous
							called
						(script)
							called
						+timeout #1
				[timeout #1]
					(script)
						called
						finish
			`),
		);
		expect(agent.all('dynamic').map(({ kind }) => kind)).toEqual([
			'eval',
			'eval',
			// The two indirect calls run the same code.
			'eval',
			'function',
			'function',
			'function',
			'function',
			'handler',
			'script',
		]);
	});

	it('looks like the original to the application', async () => {
		const { page, finish } = await open({
			files: pageWith(`
				const add = new Function('a', 'b = 1', 'return a + b // comment');
				document.body.setAttribute('onclick', 'add(1)');
				document.documentElement.dataset.result = JSON.stringify([
					add.toString(), add.name, add.length, add(1), add instanceof Function,
					document.body.getAttribute('onclick'), document.body.onclick.toString(),
					eval('1; 2'), window.eval('({ a: 1 })').a, (0, eval)('typeof add'),
				]);
				${DONE}
			`),
		});
		await finish();
		const result = JSON.parse((await page.locator('html').getAttribute('data-result'))!) as unknown[];
		expect(result).toEqual([
			'function anonymous(a,b = 1\n) {\nreturn a + b // comment\n}',
			'anonymous',
			1,
			2,
			true,
			'add(1)',
			'function onclick(event) {\nadd(1)\n}',
			2,
			1,
			'function',
		]);
	});

	it('gets the same ids when the same code is created again', async () => {
		const { finish } = await open({
			files: pageWith(`for (let i = 0; i < 100; i++) new Function('return 1')(); ${DONE}`),
		});
		const agent = await finish();
		expect(agent.all('dynamic')).toHaveLength(1);
		expect(agent.events.filter(({ type }) => type === 'enter')).toHaveLength(101);
	});

	it('runs unchanged when it cannot be instrumented, and the recording says so', async () => {
		const { page, finish } = await open({
			files: pageWith(`
				document.documentElement.dataset.result = new Function('return typeof __' + 'ftE')();
				try { eval('}'); } catch (error) { document.documentElement.dataset.error = error.name; }
				${DONE}
			`),
		});
		const agent = await finish();
		expect(await page.locator('html').getAttribute('data-result')).toBe('function');
		expect(await page.locator('html').getAttribute('data-error')).toBe('SyntaxError');
		expect(agent.all('dynamic')).toMatchObject([
			{ source: expect.stringContaining('typeof __ftE'), skipped: 'The script already contains trace calls' },
			{ source: '}', skipped: expect.any(String) },
		]);
	});

	it('works with a strict policy', async () => {
		const files = pageWith(`
			let isBlocked = false;
			try { new Function(''); } catch (error) { isBlocked = true; }
			const frame = document.createElement('iframe');
			document.body.append(frame);
			frame.contentWindow.setTimeout(() => { if (isBlocked) ${DONE} });
		`);
		files['/index.html'] = files['/index.html']!.replace('<script>', '<script nonce="abc">');
		const { finish } = await open({
			files,
			headers: { 'content-security-policy': "script-src 'nonce-abc'; connect-src 'self' ws:" },
		});
		const agent = await finish();
		expect(agent.draw()).toBe('[script]\n  (script)\n    +timeout #1\n[timeout #1]\n  (arrow)');
		expect(agent.all('realm')).toHaveLength(2);
	});

	it('works with Trusted Types', async () => {
		const files = pageWith(`
			const policy = window.trustedTypes?.createPolicy('app', { createScript: (code) => code }) ?? { createScript: (code) => code };
			function called() {}
			eval(policy.createScript('called()'));
			window.eval(policy.createScript('called()'));
			setTimeout(policy.createScript('called(); finish()'));
			function finish() { ${DONE} }
		`);
		files['/index.html'] = files['/index.html']!.replace('<script>', '<script nonce="abc">');
		const { finish, problems } = await open({
			files,
			headers: {
				'content-security-policy':
					"script-src 'nonce-abc' 'unsafe-eval'; require-trusted-types-for 'script'; trusted-types app trace-proxy",
			},
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(agent.draw().match(/called/g)).toHaveLength(3);
	});

	it('is still refused if the page requires Trusted Types, and it is a string', async () => {
		const files = pageWith(`
			const isRefused = (create) => {
				try { return void create(); } catch { return true; }
			};
			const refused = [() => window.eval('1'), () => setTimeout('1'), () => new Function('1')].filter(isRefused).length;
			document.documentElement.dataset.refused = window.trustedTypes ? refused : 'unsupported';
			${DONE}
		`);
		files['/index.html'] = files['/index.html']!.replace('<script>', '<script nonce="abc">');
		const { page, finish } = await open({
			files,
			headers: {
				'content-security-policy':
					"script-src 'nonce-abc' 'unsafe-eval'; require-trusted-types-for 'script'; trusted-types app trace-proxy",
			},
		});
		await finish();
		expect(await page.locator('html').getAttribute('data-refused')).toMatch(/^3$|^unsupported$/);
	});

	it('lets Playwright evaluate code on a page that forbids it', async () => {
		const files = pageWith(DONE);
		files['/index.html'] = files['/index.html']!.replace('<script>', '<script nonce="abc">');
		const { page, finish } = await open({
			files,
			headers: { 'content-security-policy': "script-src 'nonce-abc'; connect-src 'self' ws:" },
		});
		await finish();
		expect(await page.evaluate(() => 1 + 1)).toBe(2);
	});
});
