/// <reference lib="dom" />
import type { FindingData, FunctionData, LinkData, PathData, ReportData, RichText, TreeData } from './html-data.ts';

/**
 * Shows the report. This function runs in the page: html.ts writes its source text into the report. So it can't use
 * anything from outside of itself, except for types.
 *
 * Everything in `data` that comes from the traced application is untrusted. It only gets into the page as text nodes,
 * and as `href` attributes that html-data.ts has checked.
 */
export function renderReport(data: ReportData): void {
	const FINDINGS_AT_ONCE = 50;
	const TREE_ROWS_AT_ONCE = 100;
	const CALLERS_IN_TREE = 8;
	const MORE_CALLERS_IN_TREE = 20;
	const LONGEST_PATH = 24;

	type Child = Node | string | undefined | false | Child[];

	function el<Tag extends keyof HTMLElementTagNameMap>(
		tag: Tag,
		attributes: Record<string, string>,
		...children: Child[]
	): HTMLElementTagNameMap[Tag] {
		const element = document.createElement(tag);
		for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
		append(element, children);
		return element;
	}

	function append(parent: Node, children: Child[]): void {
		for (const child of children) {
			if (Array.isArray(child)) append(parent, child);
			else if (child) parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
		}
	}

	function button(label: string, onClick: () => void): HTMLButtonElement {
		const element = el('button', { type: 'button' }, label);
		element.addEventListener('click', onClick);
		return element;
	}

	function count(number: number, noun: string): string {
		return `${number.toLocaleString('en-US')} ${noun}${number === 1 ? '' : 's'}`;
	}

	function capitalized(text: RichText): RichText {
		const [first, ...rest] = text;
		return typeof first === 'string' ? [first.charAt(0).toUpperCase() + first.slice(1), ...rest] : text;
	}

	function externalLink(text: string, href: string): HTMLElement {
		return el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
	}

	function link({ text, href }: LinkData): HTMLElement {
		return href ? externalLink(text, href) : el('span', {}, text);
	}

	function sourceLink(
		text: string,
		{ file, line, column }: { file: number; line: number; column: number },
	): HTMLElement {
		return el('a', { class: 'place', href: `#source-${file}-${line}-${column}` }, text);
	}

	// --- Functions and sentences

	function functionName(fn: FunctionData): Node {
		if (fn.isTopLevel) return document.createTextNode(fn.name ?? '');
		return fn.name ? el('code', {}, fn.name) : el('span', { class: 'anonymous' }, 'an anonymous function');
	}

	function place(fn: FunctionData): Node | undefined {
		if (fn.isTopLevel) return undefined;
		if (fn.embedded) return sourceLink(fn.place, fn.embedded);
		if (fn.url && !fn.served) return el('span', { class: 'place' }, externalLink(fn.place, fn.url));
		return el('span', { class: 'place' }, fn.place);
	}

	/** A sentence with the names of functions. `withPlaces` adds where they are. */
	function sentence(text: RichText, withPlaces: boolean = false): Child[] {
		return text.map((part) => {
			if (typeof part === 'string') return part;
			const fn = data.functions[part]!;
			// Without its place, an anonymous function can't be told from another one.
			const showPlace = withPlaces || !fn.name;
			return [functionName(fn), showPlace && [' ', place(fn)]];
		});
	}

	function plainText(text: RichText): string {
		return text
			.map((part) => (typeof part === 'string' ? part : (data.functions[part]!.name ?? data.functions[part]!.place)))
			.join('');
	}

	function path(steps: PathData): HTMLElement {
		const list = el('ol', { class: 'path' });
		const items = steps.map((step) =>
			el('li', { class: typeof step === 'string' ? 'cause' : 'call' }, sentence([step], true)),
		);
		if (items.length <= LONGEST_PATH) {
			list.append(...items);
			return list;
		}
		const hidden = items.slice(4, items.length - LONGEST_PATH + 4);
		const more = el('li', { class: 'more' });
		more.append(
			button(`Show ${count(hidden.length, 'more step')}`, () => {
				more.replaceWith(...hidden);
				hidden[0]!.tabIndex = -1;
				hidden[0]!.focus();
			}),
		);
		list.append(...items.slice(0, 4), more, ...items.slice(items.length - LONGEST_PATH + 4));
		return list;
	}

	// --- Findings

	/** Without `hasPlace`, the function in the text is only part of the other version. */
	function side(name: 'a' | 'b', text: RichText, hasPlace: boolean): HTMLElement {
		const functions = text.filter((part) => typeof part === 'number').map((index) => data.functions[index]!);
		const [fn] = functions;
		return el(
			'div',
			{ class: `side ${name}` },
			el('h4', {}, badge(name), ' ', data.modes[name].label),
			el('p', {}, sentence(capitalized(text), hasPlace)),
			hasPlace && fn && !fn.isTopLevel && (fn.served || fn.url || fn.editor)
				? el(
						'p',
						{ class: 'links' },
						fn.served && el('span', {}, 'Served as ', fn.url ? externalLink(fn.served, fn.url) : fn.served),
						!fn.served && fn.url && externalLink('Open the script', fn.url),
						fn.editor && el('a', { href: fn.editor }, 'Open in editor'),
					)
				: undefined,
		);
	}

	function badge(name: 'a' | 'b'): HTMLElement {
		return el('span', { class: `badge ${name}` }, name.toUpperCase());
	}

	function sourceExcerpt({
		side: name,
		place: where,
		embedded,
		editor,
		lines,
	}: NonNullable<FindingData['source']>): HTMLElement {
		const rows = lines.map(({ line, parts }) => {
			const isMarked = parts.length > 1;
			return el(
				'span',
				{ class: isMarked ? 'line marked' : 'line' },
				el('span', { class: 'number' }, String(line)),
				el(
					'code',
					{},
					parts.map((part, index) => (index % 2 ? el('mark', {}, part) : part)),
				),
			);
		});
		return el(
			'figure',
			{},
			el(
				'figcaption',
				{},
				badge(name),
				' ',
				sourceLink(where, embedded),
				editor && [' ', el('a', { href: editor }, 'Open in editor')],
			),
			el('div', { class: 'source' }, rows),
		);
	}

	/** What `--explain` found. */
	function valueTable(values: NonNullable<FindingData['values']>, level: 'h3' | 'h4'): Child[] {
		const code = (text: string): HTMLElement => el('code', {}, text);
		return [
			el(level, {}, 'Values that differ'),
			el(
				'table',
				{ class: 'values' },
				el(
					'thead',
					{},
					el(
						'tr',
						{},
						['Expression', badge('a'), badge('b')].map((name) => el('th', {}, name)),
					),
				),
				el(
					'tbody',
					{},
					values.map(({ expression, place: where, a, b, startsHere }) =>
						el(
							'tr',
							{},
							el(
								'td',
								{},
								code(expression),
								el('div', { class: 'muted' }, where),
								startsHere && el('div', {}, 'It starts to differ here: what it is computed from is the same.'),
							),
							el('td', {}, code(a)),
							el('td', {}, code(b)),
						),
					),
				),
			),
		];
	}

	function testDraft(test: string[], level: 'h3' | 'h4'): Child[] {
		return [
			el(level, {}, 'Start of a test for testharness.js'),
			el('p', { class: 'muted' }, 'It can need more of the page.'),
			el('pre', { class: 'test' }, test.join('\n')),
		];
	}

	function issueButton(issue: string): HTMLElement {
		const status = el('span', { role: 'status', class: 'muted' });
		const showText = (): void => {
			const text = el('textarea', { readonly: '', rows: '12', 'aria-label': 'Bug report in Markdown' });
			text.value = issue;
			container.append(text);
			text.select();
			status.textContent = "The browser doesn't allow it. Copy the text below.";
		};
		const copy = button('Copy as an issue', () => {
			container.querySelector('textarea')?.remove();
			// Browsers only have a clipboard for pages that they trust.
			const clipboard = navigator.clipboard as Clipboard | undefined;
			if (!clipboard) {
				showText();
				return;
			}
			clipboard.writeText(issue).then(() => {
				status.textContent =
					'Copied as Markdown. Read it before you publish it: it has code and URLs of the application.';
			}, showText);
		});
		const container = el('div', { class: 'issue' }, copy, ' ', status);
		return container;
	}

	function findingBody(finding: FindingData, level: 'h3' | 'h4'): Child[] {
		const { changed, contexts, loop, counts } = finding;
		const notes = [
			contexts > 1 && `The same difference shows up in ${contexts} places.`,
			loop !== undefined && `It's in ${loop}.`,
			counts !== undefined && `In total: ${counts}.`,
		].filter(Boolean);
		return [
			el(
				'p',
				{},
				sentence(capitalized(finding.scope), true),
				finding.after === undefined ? ':' : [', after both versions called ', sentence([finding.after], true), ':'],
			),
			changed &&
				el(
					'p',
					{},
					`The code of this function isn't the same in ${changed.side.toUpperCase()}: `,
					sentence([changed.fn], true),
				),
			el('div', { class: 'sides' }, side('a', finding.a, finding.hasPlace.a), side('b', finding.b, finding.hasPlace.b)),
			finding.error !== undefined && el('p', {}, 'The error is ', el('code', {}, finding.error)),
			finding.leadsTo &&
				el(
					'p',
					{},
					'It probably leads to an error, ',
					el('a', { href: `#finding-${finding.leadsTo.finding + 1}` }, `#${finding.leadsTo.finding + 1}`),
					': ',
					el('code', {}, finding.leadsTo.error),
				),
			finding.tooLate !== undefined && el('p', {}, sentence(capitalized([finding.tooLate])), '.'),
			finding.doubt && el('p', {}, 'This is probably no bug: ', finding.doubt.reason, '.'),
			finding.values && valueTable(finding.values, level),
			finding.test && testDraft(finding.test, level),
			finding.source && [el(level, {}, 'Source code'), sourceExcerpt(finding.source)],
			el(level, {}, 'What to do next'),
			el('p', {}, sentence(finding.next)),
			finding.consequenceOf !== undefined &&
				el('p', {}, el('a', { href: `#finding-${finding.consequenceOf + 1}` }, `Go to #${finding.consequenceOf + 1}`)),
			finding.issue !== undefined && issueButton(finding.issue),
			el(level, {}, 'How the code got there'),
			path(finding.path),
			notes.length > 0 && el('p', { class: 'muted' }, notes.join(' ')),
		];
	}

	function findingItem(finding: FindingData, index: number): HTMLElement {
		const details = el(
			'details',
			{ class: 'finding', id: `finding-${index + 1}` },
			el(
				'summary',
				{},
				el('span', { class: 'index' }, `#${index + 1}`),
				el('h3', {}, sentence(capitalized(finding.title))),
				finding.contexts > 1 && el('span', { class: 'tag' }, `${finding.contexts} places`),
				finding.loop !== undefined && el('span', { class: 'tag' }, 'runs several times'),
				finding.doubt && el('span', { class: 'tag' }, finding.doubt.label),
				finding.consequenceOf !== undefined &&
					el('span', { class: 'tag' }, `probably a result of #${finding.consequenceOf + 1}`),
			),
		);
		// Only open findings have content, so that thousands of them stay fast.
		details.addEventListener('toggle', () => {
			if (details.open && details.childElementCount === 1) {
				details.append(el('div', { class: 'body' }, findingBody(finding, 'h4')));
			}
		});
		return details;
	}

	function findingList(): HTMLElement {
		const others = data.findings.map((finding, index) => ({ finding, index })).slice(1);
		const kinds = Object.keys(data.kindLabels) as FindingData['kind'][];
		const numberOf = (kind: string): number => others.filter(({ finding }) => finding.kind === kind).length;

		const kind = el(
			'select',
			{ id: 'filter-kind' },
			el('option', { value: '' }, `All (${others.length})`),
			kinds
				.filter((value) => numberOf(value) > 0)
				.map((value) => el('option', { value }, `${data.kindLabels[value]} (${numberOf(value)})`)),
		);
		const text = el('input', { id: 'filter-text', type: 'search', autocomplete: 'off', spellcheck: 'false' });
		const checkbox = (id: string): HTMLInputElement => el('input', { id, type: 'checkbox' });
		const hideResults = checkbox('filter-results');
		const hideLoops = checkbox('filter-loops');
		const status = el('p', { role: 'status', class: 'muted' });
		const list = el('div', { class: 'findings' });

		const searchText = ({ finding }: { finding: FindingData }): string =>
			[...finding.title, ...finding.path]
				.map((part) =>
					typeof part === 'string' ? part : `${data.functions[part]!.name} ${data.functions[part]!.place}`,
				)
				.join(' ')
				.toLowerCase();

		function update(): void {
			const query = text.value.trim().toLowerCase();
			const matches = others.filter(
				(item) =>
					(!kind.value || item.finding.kind === kind.value) &&
					!(hideResults.checked && item.finding.consequenceOf !== undefined) &&
					!(hideLoops.checked && item.finding.loop !== undefined) &&
					(!query || searchText(item).includes(query)),
			);
			status.textContent =
				matches.length === others.length
					? `Showing all ${others.length}.`
					: `Showing ${matches.length} of ${others.length}.`;
			list.replaceChildren();
			showMore(list, matches, 0);
		}

		function showMore(parent: HTMLElement, items: typeof others, start: number): void {
			const next = start + FINDINGS_AT_ONCE;
			parent.append(...items.slice(start, next).map(({ finding, index }) => findingItem(finding, index)));
			if (next >= items.length) return;
			const more = button(`Show ${Math.min(FINDINGS_AT_ONCE, items.length - next)} more`, () => {
				more.remove();
				const position = parent.childElementCount;
				showMore(parent, items, next);
				parent.children[position]?.querySelector('summary')?.focus();
			});
			parent.append(more);
		}

		const form = el(
			'form',
			{ class: 'filters', 'aria-label': 'Filter the differences' },
			el('div', {}, el('label', { for: 'filter-kind' }, 'Show'), kind),
			el('div', {}, el('label', { for: 'filter-text' }, 'Function or file'), text),
			others.some(({ finding }) => finding.consequenceOf !== undefined) &&
				el('label', { class: 'check' }, hideResults, 'Hide probable results of others'),
			others.some(({ finding }) => finding.loop !== undefined) &&
				el('label', { class: 'check' }, hideLoops, 'Hide code that runs several times'),
		);
		form.addEventListener('submit', (event) => event.preventDefault());
		form.addEventListener('input', update);
		showFinding = (index) => {
			if (!document.getElementById(`finding-${index + 1}`)) {
				form.reset();
				update();
				while (!document.getElementById(`finding-${index + 1}`) && list.lastElementChild instanceof HTMLButtonElement) {
					list.lastElementChild.click();
				}
			}
			const item = document.getElementById(`finding-${index + 1}`);
			if (item instanceof HTMLDetailsElement) {
				item.open = true;
				item.querySelector('summary')?.focus();
			}
			item?.scrollIntoView();
		};
		update();
		return el('div', {}, others.length > 3 && form, status, list);
	}

	let showFinding: (index: number) => void = () => {};

	// --- Execution trees

	function executionTree(tree: TreeData, name: 'a' | 'b'): HTMLElement {
		const { depths, steps } = tree;
		const repeats = new Map(tree.repeats);
		const different = new Set(tree.different);

		// Where the calls inside of each line end, and which line each one is in.
		const ends = Array.from(depths, () => depths.length);
		const parents = Array.from(depths, () => -1);
		const open: number[] = [];
		depths.forEach((depth, row) => {
			while (open.length > 0 && depths[open.at(-1)!]! >= depth) ends[open.pop()!] = row;
			parents[row] = open.at(-1) ?? -1;
			open.push(row);
		});

		const childrenOf = (parent: number): number[] => {
			const children: number[] = [];
			const end = parent < 0 ? depths.length : ends[parent]!;
			for (let row = parent + 1; row < end; row = ends[row]!) children.push(row);
			return children;
		};

		const callers: number[] = [];
		for (let row = tree.different[0] ?? -1; row >= 0; row = parents[row]!) callers.unshift(row);
		const callerSet = new Set(callers);

		function rows(parent: number, only?: number): HTMLElement {
			const list = el('ul', {});
			const children = only === undefined ? childrenOf(parent) : [only];
			const focus = children.findIndex((row) => callerSet.has(row));
			const first = Math.max(0, focus - TREE_ROWS_AT_ONCE / 5);
			addRows(list, children, first, first + TREE_ROWS_AT_ONCE);
			if (first > 0) addButton(list, children, 0, first, 'before');
			return list;
		}

		function addRows(list: HTMLElement, children: number[], start: number, end: number): void {
			list.append(...children.slice(start, end).map(rowItem));
			if (end < children.length) addButton(list, children, end, children.length, 'after');
		}

		function addButton(
			list: HTMLElement,
			children: number[],
			start: number,
			end: number,
			where: 'before' | 'after',
		): void {
			const item = el('li', { class: 'more' });
			const size = Math.min(TREE_ROWS_AT_ONCE, end - start);
			item.append(
				button(`Show ${size} of ${count(end - start, 'more call')} ${where === 'before' ? 'above' : 'below'}`, () => {
					const isBefore = where === 'before';
					const shown = isBefore ? children.slice(end - size, end) : children.slice(start, start + size);
					const items = shown.map(rowItem);
					item.replaceWith(...items);
					if (isBefore && start < end - size) addButton(list, children, start, end - size, 'before');
					if (!isBefore && start + size < end) addButton(list, children, start + size, end, 'after');
					const target = isBefore ? items.at(-1)! : items[0]!;
					target.tabIndex = -1;
					target.focus();
				}),
			);
			if (where === 'before') list.prepend(item);
			else list.append(item);
		}

		function rowItem(row: number): HTMLElement {
			const step = steps[row]!;
			const times = repeats.get(row);
			const isDifferent = different.has(row);
			const line = el(
				'span',
				{ class: isDifferent ? 'row different' : 'row' },
				sentence([step], true),
				times !== undefined && ` ${times.toLocaleString('en-US')} times`,
				isDifferent && [' ', el('strong', { class: 'tag' }, 'the versions differ here')],
			);
			const item = el('li', { class: typeof step === 'string' ? 'cause' : 'call' }, line);
			const hasCalls = ends[row]! > row + 1;
			if (hasCalls) {
				const label = plainText([step]);
				const toggle = el('button', { type: 'button', class: 'toggle', 'aria-label': `Calls in ${label}` });
				let calls: HTMLElement | undefined;
				const setOpen = (isOpen: boolean): void => {
					toggle.setAttribute('aria-expanded', String(isOpen));
					if (isOpen && !calls) item.append((calls = rows(row)));
					if (calls) calls.hidden = !isOpen;
				};
				toggle.addEventListener('click', () => setOpen(toggle.getAttribute('aria-expanded') !== 'true'));
				item.prepend(toggle);
				setOpen(callerSet.has(row) && !isDifferent);
			}
			return item;
		}

		const container = el('div', { class: 'tree' });
		/** Shows the tree from one of the callers down. Deep trees would otherwise be far too wide. */
		function showFrom(position: number): void {
			const caller = callers[position];
			if (position <= 0 || caller === undefined) {
				container.replaceChildren(rows(-1));
				return;
			}
			const size = Math.min(MORE_CALLERS_IN_TREE, position);
			container.replaceChildren(
				button(`Show ${size} of ${count(position, 'more caller')}`, () => showFrom(position - size)),
				rows(-1, caller),
			);
		}
		showFrom(callers.length - CALLERS_IN_TREE);
		return el(
			'section',
			{ class: `side ${name}`, 'aria-label': `Calls in ${name.toUpperCase()}` },
			el('h4', {}, badge(name), ' ', data.modes[name].label),
			tree.isCutAtStart && el('p', { class: 'muted' }, 'Calls long before the difference are left out.'),
			container,
			tree.isCutAtEnd && el('p', { class: 'muted' }, 'Calls long after the difference are left out.'),
		);
	}

	// --- Source files

	const fileElements: HTMLDetailsElement[] = [];

	function sourceFile(index: number): HTMLDetailsElement {
		const { name, isComplete } = data.files[index]!;
		const details = el(
			'details',
			{ class: 'file' },
			el('summary', {}, el('h3', {}, name)),
			!isComplete && el('p', { class: 'muted' }, 'This file is large, so the report only has the parts it mentions.'),
		);
		details.addEventListener('toggle', () => {
			if (details.open) showSource(index);
		});
		fileElements[index] = details;
		return details;
	}

	function showSource(index: number): void {
		const details = fileElements[index]!;
		if (details.querySelector('.source')) return;
		const source = el('div', { class: 'source' });
		data.files[index]!.parts.forEach(({ line: firstLine, column, text }, part) => {
			if (part > 0) source.append(el('p', { class: 'gap' }, 'Part of the file is left out here.'));
			text.split('\n').forEach((content, offset) => {
				const line = firstLine + offset;
				const row = el(
					'span',
					{ class: 'line', 'data-line': String(line), 'data-column': String(offset === 0 ? column : 1) },
					el('span', { class: 'number' }, String(line)),
					el('code', {}, content),
				);
				source.append(row);
			});
		});
		details.append(source);
	}

	/** Opens a source file, and marks and shows a position in it. */
	function showPosition(file: number, line: number, column: number): void {
		const details = fileElements[file];
		if (!details) return;
		details.open = true;
		showSource(file);

		const previous = document.querySelector('.file .line.marked');
		if (previous) {
			previous.classList.remove('marked');
			const code = previous.querySelector('code')!;
			// Removes the elements in it.
			code.replaceChildren(code.textContent);
		}
		const candidates = [...details.querySelectorAll<HTMLElement>(`[data-line="${line}"]`)];
		const row = candidates.findLast((candidate) => Number(candidate.dataset.column) <= column) ?? candidates[0];
		if (!row) return;

		const code = row.querySelector('code')!;
		const text = code.textContent;
		const start = Math.max(0, column - Number(row.dataset.column));
		const word = /^[#\p{ID_Continue}$]+|^[^]/u.exec(text.slice(start))?.[0] ?? '';
		const mark = el('mark', { tabindex: '-1' }, word);
		code.replaceChildren(text.slice(0, start), mark, text.slice(start + word.length));
		row.classList.add('marked');
		mark.focus({ preventScroll: true });
		mark.scrollIntoView({ block: 'center' });
	}

	function followHash(): void {
		const source = /^#source-(\d+)-(\d+)-(\d+)$/.exec(location.hash);
		if (source) showPosition(Number(source[1]), Number(source[2]), Number(source[3]));
		const finding = /^#finding-(\d+)$/.exec(location.hash);
		if (finding) showFinding(Number(finding[1]) - 1);
	}

	// --- The page

	const sections: { id: string; title: string; element: HTMLElement }[] = [];

	function section(id: string, title: string, ...children: Child[]): void {
		const heading = el('h2', { id: `${id}-heading` }, title);
		sections.push({ id, title, element: el('section', { id, 'aria-labelledby': `${id}-heading` }, heading, children) });
	}

	function linkList(links: LinkData[]): HTMLElement {
		return el(
			'ul',
			{},
			links.map((item) => el('li', {}, link(item))),
		);
	}

	function modeSummary(name: 'a' | 'b'): HTMLElement {
		const { label, url, browser, recordings, calls, functions } = data.modes[name];
		return el(
			'div',
			{ class: `side ${name}` },
			el('h2', {}, badge(name), ' ', label),
			el('p', {}, link(url)),
			el(
				'p',
				{ class: 'muted' },
				`${count(recordings, 'recording')}, ${count(calls, 'call')}, ${count(functions, 'function')}`,
				browser && `, ${browser}`,
			),
		);
	}

	const [first] = data.findings;
	if (first) {
		section(
			'finding-1',
			data.verdict === 'diverged' ? 'First difference' : 'First difference, not confirmed',
			// With this verdict, the headline of the page already says it.
			data.verdict !== 'diverged' && el('p', { class: 'title' }, sentence(capitalized(first.title))),
			findingBody(first, 'h3'),
		);
	}
	if (data.trees) {
		const trees = data.trees;
		const details = el('details', {}, el('summary', {}, 'Show the calls of both versions'));
		details.addEventListener('toggle', () => {
			if (details.open && details.childElementCount === 1) {
				details.append(el('div', { class: 'sides' }, executionTree(trees.a, 'a'), executionTree(trees.b, 'b')));
			}
		});
		section(
			'calls',
			first ? 'Calls around the first difference' : 'Calls',
			el('p', { class: 'muted' }, 'Everything that ran, in order. A call is inside of the function that made it.'),
			details,
		);
	}
	if (data.findings.length > 1) {
		section('differences', `Other differences (${data.findings.length - 1})`, findingList());
	}
	if (data.reorderings.length > 0) {
		section(
			'order',
			`Different order (${data.reorderings.length})`,
			el(
				'p',
				{ class: 'muted' },
				'The same code ran in both versions, but at another time or called from another place.',
			),
			data.reorderings.map(({ description, a, b }) =>
				el(
					'details',
					{},
					el('summary', {}, el('h3', {}, description)),
					el(
						'div',
						{ class: 'sides' },
						(['a', 'b'] as const).map((name) =>
							el(
								'div',
								{ class: `side ${name}` },
								el('h4', {}, badge(name), ' ', data.modes[name].label),
								path(name === 'a' ? a : b),
							),
						),
					),
				),
			),
		);
	}
	if (data.repeats.length > 0) {
		section(
			'repeats',
			`Different number of repeats (${data.repeats.length})`,
			el(
				'p',
				{ class: 'muted' },
				"Both versions make these calls, but one of them more often in every recording. This doesn't make the versions different, because timers and requests can be faster or slower.",
			),
			el(
				'ul',
				{},
				data.repeats.map((text) => el('li', {}, sentence(capitalized(text)))),
			),
		);
	}
	if (data.noise.length > 0) {
		section(
			'ignored',
			`Ignored (${data.noise.length})`,
			el(
				'p',
				{ class: 'muted' },
				'Recordings of the same version also differ there or in other repeated code, for example because a response took longer. So these differences can be noise.',
			),
			el(
				'details',
				{},
				el('summary', {}, 'Show the ignored differences'),
				data.noise.map((item) =>
					el('div', { class: 'ignored' }, el('p', {}, count(item.count, 'time')), path(item.path)),
				),
			),
		);
	}
	const { unmatched } = data;
	const oneSided = [
		unmatched.a.length > 0 && [el('h3', {}, 'Scripts that only A loaded'), linkList(unmatched.a)],
		unmatched.b.length > 0 && [el('h3', {}, 'Scripts that only B loaded'), linkList(unmatched.b)],
		unmatched.functionsOnlyInA + unmatched.functionsOnlyInB > 0 &&
			el(
				'p',
				{},
				`${count(unmatched.functionsOnlyInA, 'function')} of A and ${unmatched.functionsOnlyInB} of B have no counterpart in the other version.`,
			),
		data.transparent.length > 0 && [
			el('h3', {}, 'Scripts that were left out on request, completely or in part'),
			linkList(data.transparent),
		],
	].filter((item) => item !== false);
	if (oneSided.length > 0) section('unmatched', "Code that wasn't compared", oneSided);

	// The headline has the first reason already.
	const notesInHeader = data.verdict === 'inconclusive' ? data.notes.slice(1) : [];
	const notes = [
		...(data.verdict === 'inconclusive' ? [] : data.notes).map((note) => el('li', {}, note)),
		...(['a', 'b'] as const).flatMap((name) =>
			data.modes[name].warnings.map((warning) => el('li', {}, badge(name), ' ', warning)),
		),
	];
	if (notes.length > 0) section('notes', 'Notes', el('ul', {}, notes));
	if (data.files.length > 0) {
		section(
			'files',
			'Source files',
			data.files.map((_, index) => sourceFile(index)),
		);
	}

	const verdicts = { equivalent: 'No difference', diverged: 'Different', inconclusive: 'No clear answer' };
	document.title = plainText(data.headline);
	document
		.querySelector('header')!
		.append(
			el('p', { class: `verdict ${data.verdict}` }, verdicts[data.verdict]),
			el('h1', {}, sentence(data.headline)),
			...notesInHeader.map((note) => el('p', {}, note)),
			el('p', {}, data.details),
		);
	document.querySelector('main')!.append(
		el('div', { class: 'sides' }, modeSummary('a'), modeSummary('b')),
		...(sections.length > 2
			? [
					el(
						'nav',
						{ 'aria-label': 'On this page' },
						el(
							'ul',
							{},
							sections.map(({ id, title }) => el('li', {}, el('a', { href: `#${id}` }, title))),
						),
					),
				]
			: []),
		...sections.map(({ element }) => element),
	);

	addEventListener('hashchange', followHash);
	// Following the same link twice doesn't change the hash, but it should still show the place.
	document.addEventListener('click', (event) => {
		const target = event.target instanceof Element ? event.target.closest('a') : null;
		if (target?.getAttribute('href') === location.hash) followHash();
	});
	followHash();
}
