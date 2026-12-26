import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

const DONE = 'document.documentElement.dataset.done = "";';

describeInBrowsers('listeners for events that have already happened', (open) => {
	it('are marked, whichever way they are added', async () => {
		const { finish } = await open({
			files: pageWith(`
				function early() {}
				addEventListener('load', early);
				document.addEventListener('DOMContentLoaded', early);
				function late() {}
				addEventListener('load', () => setTimeout(() => {
					addEventListener('load', late);
					window.onload = late;
					addEventListener('DOMContentLoaded', late);
					document.addEventListener('DOMContentLoaded', late);
					addEventListener('click', late);
					document.addEventListener('load', late, true);
					${DONE}
				}, 50));
			`),
		});
		const lines = (await finish()).draw().split('\n');
		const marked = lines.filter((line, index) => lines[index + 1]?.endsWith('is late')).map((line) => line.trim());
		expect(marked.map((line) => line.replace(/ #\d+$/, ''))).toEqual([
			'+on:load',
			'+on:load',
			'+on:DOMContentLoaded',
			'+on:DOMContentLoaded',
		]);
	});

	it('also when the application emulates a document in a shadow root', async () => {
		const { finish } = await open({
			files: pageWith(
				`
				const root = document.querySelector('div').attachShadow({ mode: 'open' });
				const html = root.appendChild(document.createElement('main'));
				function late() {}
				html.addEventListener('DOMContentLoaded', late);
				html.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));
				html.addEventListener('DOMContentLoaded', late, true);
				root.addEventListener('DOMContentLoaded', late);
				html.dispatchEvent(new Event('load'));
				html.addEventListener('load', late);
				${DONE}
			`,
				'<div></div>',
			),
		});
		const lines = (await finish()).draw().split('\n');
		expect(lines.filter((line) => line.endsWith('is late'))).toHaveLength(2);
	});
});
