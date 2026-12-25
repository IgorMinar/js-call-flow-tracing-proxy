import { expect, it } from 'vitest';
import { describeInBrowsers, pageWith } from '../testing/browsers.ts';

const DONE = 'document.documentElement.dataset.done = "";';

const LATE_SCRIPT =
	'<script type="text/javascript">result.running = ' +
	'[document.currentScript.outerHTML, document.currentScript.firstChild === lateText];</script>';

/** In all of these, `CODE` is a string with JavaScript that calls the page's function `run()`. */
const INSERTIONS: Record<string, string> = {
	'an inline script': `
		const script = document.createElement('script');
		script.textContent = CODE;
		document.body.appendChild(script);`,
	'an inline module': `
		const script = document.createElement('script');
		script.type = 'module';
		script.text = CODE;
		document.body.prepend(script);`,
	'a script in a fragment': `
		const fragment = document.createRange().createContextualFragment('<p><script>' + CODE + '<' + '/script></p>');
		document.body.replaceChildren(fragment);`,
	'a cloned script': `
		const script = document.createElement('script');
		script.text = CODE;
		document.body.append(script.cloneNode(true));`,
	'a script in an SVG image': `
		const script = document.createElementNS('http://www.w3.org/2000/svg', 'script');
		script.textContent = CODE;
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.append(script);
		document.body.append(svg);`,
	'a script that a range inserts': `
		const script = document.createElement('script');
		script.text = CODE;
		const range = document.createRange();
		range.selectNodeContents(document.body);
		range.insertNode(script);`,
	'a script in a shadow root that gets into the page later': `
		const script = document.createElement('script');
		script.text = CODE;
		const host = document.createElement('div');
		host.attachShadow({ mode: 'closed' }).append(script);
		document.body.append(host);`,
	'a script that the browser refused to insert at first': `
		const script = document.createElement('script');
		script.text = CODE;
		try {
			document.body.insertBefore(script, document.createElement('p'));
		} catch {
			document.body.append(script);
		}`,
	'a script that gets its text after the insertion': `
		const script = document.createElement('script');
		document.body.append(script);
		script.textContent = CODE;`,
	'a module that gets its text after the insertion': `
		const script = document.createElement('script');
		script.type = 'module';
		document.body.append(script);
		script.innerHTML = CODE;`,
	'a script that gets a text node after the insertion': `
		const script = document.createElement('script');
		document.body.append(script);
		script.append('', document.createComment(''), Object.assign(document.createElement('i'), { textContent: 'fail()' }));
		script.lastChild.before(CODE);`,
	'an empty script in the page that gets its text later': `document.querySelector('#empty').text = CODE;`,
	'document.write()': `document.write('<p>text</p><script>' + CODE + '<' + '/script>');`,
	'a blob URL': `
		const script = document.createElement('script');
		script.src = URL.createObjectURL(new Blob([CODE], { type: 'text/javascript' }));
		document.body.append(script);`,
	'a data URL that is set after the insertion': `
		const script = document.createElement('script');
		document.body.append(script);
		script.src = 'data:text/javascript,' + encodeURIComponent(CODE);`,
	'an import from a blob URL': `import(URL.createObjectURL(new Blob([CODE], { type: 'text/javascript' })));`,
	'an event handler in HTML': `
		document.body.innerHTML = '<button onclick="' + CODE + '">';
		document.querySelector('button').click();`,
	'an event handler in inserted HTML': `
		document.body.insertAdjacentHTML('beforeend', '<div><button onclick="' + CODE + '"></div>');
		document.querySelector('button').click();`,
	'an event handler as an attribute node': `
		const attribute = document.createAttribute('onclick');
		attribute.value = CODE;
		document.body.setAttributeNode(attribute);
		document.body.click();`,
	'an event handler in a map of attributes': `
		const attribute = document.createAttribute('onclick');
		attribute.value = CODE;
		document.body.attributes.setNamedItem(attribute);
		document.body.click();`,
	...Object.fromEntries(
		['value', 'nodeValue', 'textContent'].map((property) => [
			`the ${property} of an attribute node`,
			`document.body.setAttribute('onclick', '');
			document.body.getAttributeNode('onclick').${property} = CODE;
			document.body.click();`,
		]),
	),
	'an event handler in HTML next to an element': `
		document.body.innerHTML = '<p></p>';
		document.querySelector('p').insertAdjacentHTML('afterEnd', 'text<button onclick="' + CODE + '">');
		document.querySelector('button').click();`,
	'an event handler in HTML that replaces an element': `
		document.body.innerHTML = '<p></p>';
		document.querySelector('p').outerHTML = '<i></i><button onclick="' + CODE + '">';
		document.querySelector('button').click();`,
	'an event handler in a declarative shadow root': `
		document.body.setHTMLUnsafe(
			'<div><template shadowrootmode="open"><button onclick="' + CODE + '"></button></template></div>',
		);
		document.querySelector('div').shadowRoot.querySelector('button').click();`,
	'an event handler in a copy that never gets into the page': `
		const box = document.createElement('div');
		box.innerHTML = '<button onclick="' + CODE + '">';
		box.cloneNode(true).firstChild.click();`,
	'a script in a written template': `
		document.write('<template><script>' + CODE + '<' + '/script></template>');
		document.body.append(document.querySelector('template').content.cloneNode(true));`,
	'an event handler in an imported template that never gets into the page': `
		const template = document.createElement('template');
		template.innerHTML = '<button onclick="' + CODE + '">';
		document.importNode(template.content, true).firstChild.click();`,
	'an event handler in another document that never gets into the page': `
		const other = new DOMParser().parseFromString('<button onclick="' + CODE + '">', 'text/html');
		const box = document.createElement('div');
		box.append(...other.body.childNodes);
		box.firstChild.click();`,
	'an event handler in an element that moves to an iframe': `
		const frame = document.createElement('iframe');
		document.body.append(frame);
		const button = document.createElement('button');
		button.setAttribute('onclick', CODE.replace('run', 'parent.run'));
		frame.contentDocument.body.append(button);
		button.click();`,
	'an event handler in an element that moves out of an iframe': `
		const frame = document.createElement('iframe');
		document.body.append(frame);
		const button = frame.contentDocument.createElement('button');
		button.setAttribute('onclick', CODE);
		document.body.append(button);
		button.click();`,
	'an event handler in a cloned template': `
		const template = document.createElement('template');
		template.innerHTML = '<div><button onclick="' + CODE + '"></div>';
		document.body.append(template.content.cloneNode(true));
		document.querySelector('button').click();`,
	'an event handler in a cloned template in a shadow root': `
		const template = document.createElement('template');
		template.innerHTML = '<div><button onclick="' + CODE + '"></div>';
		const host = document.createElement('div');
		const root = host.attachShadow({ mode: 'open' });
		root.append(template.content.cloneNode(true));
		document.body.append(host);
		root.querySelector('button').click();`,
	'an event handler in an imported template in a shadow root': `
		const template = document.createElement('template');
		template.innerHTML = '<button onclick="' + CODE + '">';
		const host = document.createElement('div');
		const root = host.attachShadow({ mode: 'closed' });
		root.append(document.importNode(template.content, true));
		document.body.append(host);
		root.querySelector('button').click();`,
	'an event handler in another document': `
		const other = new DOMParser().parseFromString('<button onclick="' + CODE + '">', 'text/html');
		document.body.append(other.querySelector('button'));
		document.querySelector('button').click();`,
	'an event handler that is written to another document in parts': `
		const other = document.implementation.createHTMLDocument('');
		for (const part of ['<button on', 'click="' + CODE + '">']) other.write(part);
		document.body.append(document.importNode(other.querySelector('button'), false));
		document.querySelector('button').click();`,
	'an iframe with srcdoc': `
		const frame = document.createElement('iframe');
		frame.srcdoc = '<!doctype html><script>' + CODE.replace('run', 'parent.run') + '<' + '/script>';
		document.body.append(frame);`,
	'an iframe with srcdoc in other HTML': `
		const code = CODE.replace('run', 'parent.run');
		document.body.innerHTML = '<iframe srcdoc="<!doctype html><script>' + code + '<' + '/script>"></iframe>';`,
	'an iframe in an iframe with srcdoc': `
		const inner = '<iframe srcdoc="<script>' + CODE.replace('run', 'top.run') + '<' + '/script>"></iframe>';
		const frame = document.createElement('iframe');
		frame.srcdoc = inner;
		document.body.append(frame);`,
	'an iframe with srcdoc from an attribute node': `
		const frame = document.createElement('iframe');
		const attribute = document.createAttribute('srcdoc');
		attribute.value = '<script>' + CODE.replace('run', 'parent.run') + '<' + '/script>';
		frame.setAttributeNode(attribute);
		document.body.append(frame);`,
	'an iframe with a blob URL in other HTML': `
		const html = '<script>' + CODE.replace('run', 'parent.run') + '<' + '/script>';
		const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
		document.body.insertAdjacentHTML('beforeend', '<iframe src="' + url + '"></iframe>');`,
	'an iframe with a blob URL': `
		const frame = document.createElement('iframe');
		const html = '<script>' + CODE.replace('run', 'parent.run') + '<' + '/script>';
		frame.setAttribute('src', URL.createObjectURL(new Blob([html], { type: 'text/html' })));
		document.body.append(frame);`,
	'a document that is written into an iframe': `
		const frame = document.createElement('iframe');
		document.body.append(frame);
		const other = frame.contentDocument;
		other.open();
		other.write('<script>' + CODE.replace('run', 'parent.run') + '<' + '/script>');
		other.close();`,
	'the window of an iframe by its index': `
		document.body.append(document.createElement('iframe'));
		const other = window[0].document;
		const script = other.createElement('script');
		script.text = CODE.replace('run', 'parent.run');
		other.body.append(script);`,
	'eval() through a variable': `const run = eval; run(CODE);`,
	'eval.call()': `eval.call(undefined, CODE);`,
	'Reflect.apply() with eval': `Reflect.apply(window.eval, undefined, [CODE]);`,
	'a subclass of Function': `
		class Task extends Function {}
		const task = new Task(CODE);
		if (task instanceof Task) task();`,
};

describeInBrowsers('code that the application inserts', (open, browserName) => {
	it.each(Object.entries(INSERTIONS))('is recorded in %s', async (_name, insert) => {
		const { finish, problems } = await open({
			files: pageWith(
				`
				const CODE = '(function inserted() { run(); })();';
				function run() { setTimeout(() => { ${DONE} }); }
				(() => {${insert}})();
			`,
				'<script id="empty"></script>',
			),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(agent.draw()).toMatch(/\n +inserted\n +run\n/);
		expect(agent.all('warning')).toEqual([]);
	});

	it('is an inline script if it is the text of an element', async () => {
		const { finish } = await open({
			files: pageWith(`
				document.write('<script>"written"<' + '/script>');
				const add = (name, properties) => document.body.append(Object.assign(document.createElement(name), properties));
				add('script', { text: '"script"' });
				add('script', { text: '"module"', type: 'module' });
				add('iframe', { srcdoc: '<script>"srcdoc"<' + '/script>' });
				add('script', { src: 'data:text/javascript,"script from a URL"' });
				eval('"eval"');
				setTimeout('"timer"');
				import('data:text/javascript,"module from a URL"').then(() => { ${DONE} });
			`),
		});
		const sources = (await finish()).all('dynamic').map(({ source, isInline }) => [source, isInline]);
		expect(Object.fromEntries(sources)).toEqual({
			'"written"': true,
			'"script"': true,
			'"module"': true,
			'"srcdoc"': true,
			'"script from a URL"': undefined,
			'"eval"': undefined,
			'"timer"': undefined,
			'"module from a URL"': undefined,
		});
	});

	it('looks like the original to the application', async () => {
		const script = `
			var result = {};
			result.own = document.currentScript.textContent.trim().slice(0, 18);
			result.staticHandler = document.querySelector('p').outerHTML;

			const inline = document.createElement('script');
			inline.textContent = 'function a() {}';
			document.body.append(inline);
			result.inline = inline.outerHTML;

			const late = document.createElement('script');
			late.type = 'text/javascript';
			document.body.append(late);
			window.lateText = document.createTextNode('result.running = ');
			late.append(lateText, '[document.currentScript.outerHTML, document.currentScript.firstChild === lateText];');
			result.late = [late.outerHTML, late.firstChild === lateText, lateText.data];

			const changed = document.createElement('script');
			changed.text = 'document.currentScript.text = "changed"';
			document.body.append(changed);
			result.changed = changed.text;

			const external = document.createElement('script');
			external.src = 'data:text/javascript,function b() {}';
			document.body.append(external);
			result.external = [external.outerHTML, external.src];

			const frame = document.createElement('iframe');
			frame.srcdoc = '<i></i>';
			document.body.append(frame);
			result.srcdoc = [frame.srcdoc, frame.cloneNode().getAttribute('srcdoc'), frame.outerHTML];

			const url = URL.createObjectURL(new Blob(['<i></i>'], { type: 'text/html' }));
			const copy = document.createElement('div');
			copy.innerHTML = '<iframe src="' + url + '"></iframe>';
			result.frameUrl = [copy.firstChild.src, copy.firstChild.getAttribute('src'), copy.innerHTML].map(
				(text) => text.replace(url, 'URL'),
			);

			document.write('<template><script>f()</' + 'script></template>');
			result.template = document.querySelector('template').innerHTML;

			const box = document.createElement('div');
			box.innerHTML = '<i onclick="d()"></i>';
			result.handler = [box.innerHTML, String(box.firstChild.onclick)];
			box.firstChild.onclick = null;
			document.body.append(box);
			result.removedHandler = box.firstChild.onclick;

			addEventListener('load', () => {
				result.module = document.querySelector('[type=module]').outerHTML;
				document.documentElement.dataset.result = JSON.stringify(result);
				${DONE}
			});
		`;
		const { page, finish, problems } = await open({
			files: {
				'/index.html': `<!doctype html><body><p onclick="c()"></p><script>${script}</script><script type="module">let e = () => {};</script>`,
			},
		});
		await finish();
		expect(problems).toEqual([]);
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual({
			own: 'var result = {};\n\t',
			staticHandler: '<p onclick="c()"></p>',
			inline: '<script>function a() {}</script>',
			running: [LATE_SCRIPT, true],
			late: [LATE_SCRIPT, true, 'result.running = '],
			changed: 'changed',
			external: [
				'<script src="data:text/javascript,function b() {}"></script>',
				'data:text/javascript,function b() {}',
			],
			srcdoc: [
				'<i></i>',
				'<i></i>',
				expect.stringMatching(/^<iframe srcdoc="(<i><\/i>|&lt;i&gt;&lt;\/i&gt;)"><\/iframe>$/),
			],
			frameUrl: ['URL', 'URL', '<iframe src="URL"></iframe>'],
			template: '<script>f()</script>',
			handler: ['<i onclick="d()"></i>', expect.stringMatching(/^function onclick\(event\) \{\s*d\(\)\s*\}$/)],
			removedHandler: null,
			module: '<script type="module">let e = () => {};</script>',
		});
	});

	it('keeps the structure of a document in an iframe', async () => {
		const script = `
			const html = '<!-- 1 -->\\n<!doctype html>\\n<html lang=en>\\n<!-- 2 -->\\n<head class=a>\\n<title></title>';
			const structureOf = (document) => new XMLSerializer().serializeToString(document);
			const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
			const result = [structureOf(new DOMParser().parseFromString(html, 'text/html'))];
			for (const [name, value] of Object.entries({ srcdoc: html, src: url })) {
				const frame = document.createElement('iframe');
				frame[name] = value;
				frame.onload = () => {
					result.push(structureOf(frame.contentDocument));
					if (result.length < 3) return;
					document.documentElement.dataset.result = JSON.stringify(result);
					${DONE}
				};
				document.body.append(frame);
			}
		`;
		const { page, finish } = await open({
			files: { '/index.html': `<!doctype html><body><script>${script}</script>` },
		});
		await finish();
		const [expected, ...actual] = JSON.parse((await page.locator('html').getAttribute('data-result'))!);
		expect(actual).toEqual([expected, expected]);
	});

	it('only runs scripts when the browser would', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(
				`
				const ran = [];
				function run() { ran.push(document.currentScript.id + ' in ' + document.currentScript.parentNode.id); }
				const [box, moved, replaced] = ['box', 'moved', 'replaced'].map((id) => document.getElementById(id));
				moved.type = replaced.type = 'text/javascript';
				const copy = replaced.cloneNode(true);
				copy.id = 'copy';
				replaced.parentNode.replaceChild(copy, replaced);
				moved.parentNode.insertBefore(document.createElement('p'), moved);
				const [empty, text] = [document.createElement('script'), document.createTextNode('run()')];
				document.body.append(empty, text);
				empty.moveBefore?.(text, null);
				ran.push('move');
				box.append(moved);
				document.documentElement.dataset.result = JSON.stringify(ran);
				${DONE}
			`,
				['moved', 'replaced'].map((id) => `<script type="x" id="${id}">run()</script>`).join('') + '<p id="box"></p>',
			),
		});
		await finish();
		expect(problems).toEqual([]);
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual([
			'copy in ',
			'move',
			'moved in box',
		]);
	});

	it('keeps its text when it contains names of the tool', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(`
				// The site only instruments scripts without these names.
				const name = '_' + '_ft';
				const sources = {
					similar: 'function similar() { a' + name + 'N(1); }',
					own: 'function own() { return "/*' + name + '*/' + name + 'C(' + name + ');"; }',
				};
				window['a' + name + 'N'] = () => {};
				const result = {};
				for (const [name, source] of Object.entries(sources)) {
					const script = document.createElement('script');
					script.textContent = source;
					document.body.append(script);
					window[name]();
					const handler = source.slice(source.indexOf('{') + 1, -1);
					document.body.setAttribute('onclick', handler);
					document.body.click();
					const code = String(document.body.onclick);
					result[name] = [script.textContent, String(window[name]), document.body.getAttribute('onclick'), code]
						.map((text) => text.includes(handler));
				}
				document.documentElement.dataset.result = JSON.stringify(result);
				${DONE}
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual({
			similar: [true, true, true, true],
			own: [true, true, true, true],
		});
		expect(agent.draw()).toMatch(/\n +similar\n/);
		// The recording says which code isn't in it.
		expect(agent.all('dynamic').map(({ kind, skipped }) => [kind, skipped])).toEqual([
			['script', undefined],
			['handler', undefined],
			['script', 'The script already contains trace calls'],
			['handler', 'The script already contains trace calls'],
		]);
	});

	it('can change the next script of the same fragment', async () => {
		const { page, finish } = await open({
			files: pageWith(`
				const calls = [];
				const [first, second] = [document.createElement('script'), document.createElement('script')];
				first.text = 'second.text = "(function changed() { calls.push(2) })()"';
				second.text = 'calls.push(1)';
				document.body.append(first, second);
				document.documentElement.dataset.result = JSON.stringify([calls, second.outerHTML]);
				${DONE}
			`),
		});
		const agent = await finish();
		const result = [[2], '<script>(function changed() { calls.push(2) })()</script>'];
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual(result);
		expect(agent.draw()).toContain('changed');
	});

	it('can empty the next script of the same fragment, and give it code later', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(`
				const calls = [];
				const [first, second] = [document.createElement('script'), document.createElement('script')];
				first.text = 'second.text = ""';
				second.text = 'calls.push(1)';
				document.body.append(first, second);
				calls.push(2);
				second.text = '(function late() { calls.push(3) })()';
				document.documentElement.dataset.result = JSON.stringify([calls, second.text]);
				${DONE}
			`),
		});
		const agent = await finish();
		// Without the runtime, Firefox doesn't run the second script either.
		const isRun = browserName !== 'firefox';
		const result = [isRun ? [2, 3] : [2], '(function late() { calls.push(3) })()'];
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual(result);
		expect(agent.draw().includes('late')).toBe(isRun);
		expect(problems).toEqual([]);
	});

	it('goes through the functions that the application replaced', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(`
				const calls = [];
				for (const [owner, name] of [[Element, 'setAttribute'], [Node, 'appendChild'], [Element, 'removeAttribute']]) {
					const native = owner.prototype[name];
					owner.prototype[name] = function (...args) {
						calls.push([name, ...args.filter((arg) => typeof arg === 'string')].join(' '));
						return native.apply(this, args);
					};
				}
				const script = document.createElement('script');
				script.setAttribute('integrity', 'sha256-x');
				script.setAttribute('onclick', 'a()');
				script.textContent = 'function a() {}';
				document.body.appendChild(script);
				calls.push(script.getAttribute('integrity'), script.integrity, script.hasAttribute('integrity'));

				window.eval = (code) => 'replaced ' + code;
				calls.push(window.eval('1'), eval('2'));
				document.documentElement.dataset.result = JSON.stringify(calls);
				${DONE}
			`),
		});
		await finish();
		expect(problems).toEqual([]);
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual([
			'setAttribute integrity sha256-x',
			'setAttribute onclick a()',
			'appendChild',
			'sha256-x',
			'sha256-x',
			true,
			'replaced 1',
			'replaced 2',
		]);
	});

	it('fails like the original', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(`
				const box = document.createElement('div');
				const attempts = [
					() => box.insertAdjacentHTML('beforebegin', '<p>'),
					() => box.insertAdjacentHTML('__proto__', '<p>'),
					() => box.insertAdjacentHTML('beforeend'),
					() => (box.outerHTML = '<p>'),
					() => (document.documentElement.outerHTML = '<p>'),
					() => box.append.call(null, 'text'),
				];
				const result = attempts.map((attempt) => {
					try {
						attempt();
					} catch (error) {
						return error.name;
					}
				});
				document.documentElement.dataset.result = JSON.stringify(result);
				${DONE}
			`),
		});
		await finish();
		expect(problems).toEqual([]);
		expect(JSON.parse((await page.locator('html').getAttribute('data-result'))!)).toEqual([
			'NoModificationAllowedError',
			'SyntaxError',
			'TypeError',
			null,
			'NoModificationAllowedError',
			'TypeError',
		]);
	});

	it('says so when it runs without being recorded', async () => {
		const { site, finish } = await open({
			files: pageWith(`
				function run() {}
				document.body.innerHTML = '<a href="javascript:run()">a</a><a href="javascript:void(0)">b</a>';
				for (const link of document.querySelectorAll('a')) link.click();
				// SVG has no property that only scripts have.
				document.body.insertAdjacentHTML('beforeend', '<svg></svg>');
				const late = document.createElementNS('http://www.w3.org/2000/svg', 'script');
				document.querySelector('svg').append(late);
				late.textContent = 'run()';
				document.body.setHTMLUnsafe('<div><template shadowrootmode=closed><p onclick="run()"></p></template></div>');
				document.write('<script>run();');
				document.write('</' + 'script>');
				setTimeout(() => { ${DONE} });
			`),
		});
		const agent = await finish();
		await site.until(() => agent.all('warning').length >= 4, 'the warnings');
		expect(
			agent
				.all('warning')
				.map(({ message }) => message)
				.toSorted(),
		).toEqual([
			"A script isn't recorded, because it got its code after it was added to the document.",
			"A script isn't recorded, because the application wrote it in parts with document.write().",
			"Event handlers in a closed shadow root aren't recorded, because it was part of other HTML.",
			"The code in a javascript: URL isn't recorded: javascript:run()",
		]);
	});

	it('says so when new methods run scripts in HTML', async () => {
		const { page, finish, problems } = await open({
			files: pageWith(`
				const isSupported = !!document.body.streamHTMLUnsafe;
				document.documentElement.dataset.result = isSupported;
				if (isSupported) {
					document.body.appendHTMLUnsafe('<script>1</' + 'script>', { runScripts: true });
					document.body.streamHTMLUnsafe();
				}
				${DONE}
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		const isSupported = (await page.locator('html').getAttribute('data-result')) === 'true';
		expect(agent.all('warning').map(({ message }) => message)).toEqual(
			isSupported
				? [
						"Scripts in HTML aren't recorded with appendHTMLUnsafe() and its option runScripts.",
						"Scripts and event handlers in HTML aren't recorded with streamHTMLUnsafe().",
					]
				: [],
		);
	});
});

describeInBrowsers('a with statement', (open) => {
	it('can hide every global variable from the code inside', async () => {
		const { finish, problems } = await open({
			files: pageWith(`
				const sandbox = new Proxy({}, { has: () => true, get: (_, key) => key === Symbol.unscopables ? undefined : key });
				const read = new Function('sandbox', 'with (sandbox) { return (() => anything)(); }');
				function finish(value) { if (value === 'anything') ${DONE} }
				finish(read(sandbox));
			`),
		});
		const agent = await finish();
		expect(problems).toEqual([]);
		expect(agent.only('warning').message).toMatch(/inside of its `with` statements aren't recorded/);
	});
});
