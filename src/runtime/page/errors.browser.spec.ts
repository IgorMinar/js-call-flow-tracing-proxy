import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

describeInBrowsers('errors that nobody catches', (open) => {
	it('are part of the recording', async () => {
		const { site, finish } = await open({
			files: pageWith(`
				addEventListener('unhandledrejection', ({ reason }) => {
					if (reason === last) document.documentElement.dataset.done = '';
				});
				dispatchEvent(new Event('error'));
				try { throw new Error('caught'); } catch {}
				Promise.reject(new Error('caught later')).catch(() => {});
				setTimeout(() => { throw new TypeError('in a timer'); });
				const fail = () => { throw new Error('The runtime called code of the application'); };
				const last = { get name() { fail(); }, get message() { fail(); } };
				setTimeout(() => {
					Promise.reject(new RangeError('a promise'));
					Promise.reject('text');
					Promise.reject(new DOMException('was aborted', 'AbortError'));
					Promise.reject(Object.assign(new Error('with a name'), { name: 'OwnError' }));
					Promise.reject(last);
				}, 5);
			`),
		});
		const errors = (await finish()).all('error');
		expect(errors.map(({ message }) => message.replace(/^Uncaught /, ''))).toEqual([
			'TypeError: in a timer',
			'Unhandled rejection: RangeError: a promise',
			'Unhandled rejection: text',
			'Unhandled rejection: AbortError: was aborted',
			'Unhandled rejection: OwnError: with a name',
			'Unhandled rejection: an object without a message',
		]);
		expect(errors[0]!.url).toContain(site.url);
		expect(errors[0]!.line).toBeGreaterThan(5);
		expect(errors[1]).toMatchObject({ url: '', line: 0 });
	});

	it('are part of the recording after the application opened the document again', async () => {
		const failing = (name: string) => `<script>
			setTimeout(() => { parent.setTimeout(parent.next); throw new Error('${name}: later'); });
			throw new Error('${name}: at once');
		<\\/script>`;
		const { finish } = await open({
			files: pageWith(`
				const frame = document.createElement('iframe');
				document.body.append(frame);
				window.next = openAgain;
				frame.contentDocument.write(\`${failing('written')}\`);
				frame.contentDocument.close();
				function openAgain() {
					window.next = () => { document.documentElement.dataset.done = ''; };
					frame.contentDocument.open();
					frame.contentDocument.write(\`${failing('opened')}\`);
					frame.contentDocument.close();
					document.body.dispatchEvent(new ErrorEvent('error', { message: 'for an element', bubbles: true }));
				}
			`),
		});
		const messages = (await finish()).all('error').map(({ message }) => message.replace(/^(Uncaught )?(Error: )?/, ''));
		expect(messages).toEqual(['written: at once', 'written: later', 'opened: at once', 'opened: later']);
	});
});
