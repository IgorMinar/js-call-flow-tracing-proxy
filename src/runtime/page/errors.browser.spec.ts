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
				const last = { get message() { throw new Error('The runtime called code of the application'); } };
				setTimeout(() => {
					Promise.reject(new RangeError('a promise'));
					Promise.reject('text');
					Promise.reject(last);
				}, 5);
			`),
		});
		const errors = (await finish()).all('error');
		expect(errors.map(({ message }) => message.replace(/^Uncaught /, ''))).toEqual([
			expect.stringContaining('in a timer'),
			'Unhandled rejection: a promise',
			'Unhandled rejection: text',
			'Unhandled rejection: an object without a message',
		]);
		expect(errors[0]!.url).toContain(site.url);
		expect(errors[0]!.line).toBeGreaterThan(5);
		expect(errors[1]).toMatchObject({ url: '', line: 0 });
	});
});
