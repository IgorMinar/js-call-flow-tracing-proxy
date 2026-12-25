import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';
import { dedent } from '../testing/dedent.ts';

const DONE = 'document.documentElement.dataset.done = "";';

describeInBrowsers('iframes', (open) => {
	it('share the state of their parent', async () => {
		const { site, finish } = await open({
			files: {
				'/index.html': `<!doctype html><body><script>
					function fromParent(callback) { callback(); }
					function finish() { ${DONE} }
				</script><iframe src="/frame.html"></iframe></body>`,
				'/frame.html': `<!doctype html><script>
					function inFrame() { setTimeout(parent.finish); }
					parent.fromParent(inFrame);
				</script>`,
			},
		});
		const agent = await finish();
		expect(site.agents).toHaveLength(1);
		expect(agent.all('realm')).toEqual([
			{ type: 'realm', id: 0, kind: 'window', url: `${site.url}/index.html` },
			{ type: 'realm', id: 1, kind: 'iframe', url: `${site.url}/frame.html` },
		]);
		expect(agent.draw()).toBe(
			dedent(`
				[script]
					(script)
				[script]
					(script)
						fromParent
							inFrame
								+timeout #1
				[timeout #1]
					finish
			`),
		);
		expect(agent.events.flatMap((event) => (event.type === 'turn' ? [event.realm] : []))).toEqual([0, 1, 1]);
	});

	it('are ready as soon as a script created them', async () => {
		const { site, finish } = await open({
			files: {
				...pageWith(`
					const frame = document.createElement('iframe');
					document.body.append(frame);
					const { contentWindow } = frame;
					contentWindow.setTimeout(function inBlankFrame() {
						new contentWindow.Function('parent.finish()')();
					});
					function finish() { ${DONE} }
				`),
			},
		});
		const agent = await finish();
		expect(site.agents).toHaveLength(1);
		expect(agent.all('realm').map(({ kind, url }) => [kind, url])).toEqual([
			['window', `${site.url}/index.html`],
			['iframe', 'about:blank'],
		]);
		expect(agent.draw()).toBe(
			dedent(`
				[script]
					(script)
						+timeout #1
				[timeout #1]
					inBlankFrame
						anonymous
							finish
			`),
		);
	});

	it('work when the page of an iframe gets the window that a script already used', async () => {
		const { site, finish, problems } = await open({
			files: {
				...pageWith(`
					const frame = document.createElement('iframe');
					frame.src = '/frame.html';
					document.body.append(frame);
					frame.contentWindow.addEventListener('message', () => {});
					function finish() { ${DONE} }
				`),
				'/frame.html': '<!doctype html><script>function inFrame() { parent.finish(); } setTimeout(inFrame);</script>',
			},
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(site.agents).toHaveLength(1);
		expect(agent.all('realm').at(-1)).toMatchObject({ kind: 'iframe', url: `${site.url}/frame.html` });
		expect(agent.draw()).toMatch(/\[timeout #\d+\]\n {2}inFrame\n {4}finish$/);
	});

	it('of another origin have their own state', async () => {
		const other = await open({
			files: { '/index.html': '<!doctype html><script>function inOther() {} inOther();</script>' },
		});
		await other.site.until(() => other.site.agents.length === 1, 'the first visit');
		const { site, page } = await open({
			files: {
				'/index.html': `<!doctype html><body><iframe src="${other.site.url}/index.html"></iframe><script>
					document.querySelector('iframe').contentWindow;
				</script></body>`,
			},
		});
		await page.locator('iframe').waitFor();
		await other.site.until(() => other.site.agents.length === 2, "the other origin's connection");
		const agent = other.site.agents[1]!;
		await agent.flush();
		expect(agent.draw()).toBe('[script]\n  (script)\n    inOther');
		expect(site.agents).toHaveLength(1);
	});
});
