/** Finds the code in HTML that the application creates as text. */

/** The attributes of a tag, between its name and the `>`. */
const ATTRIBUTES = `(?:[^>"']|"[^"]*"|'[^']*')*`;

/** Comments, and elements whose contents are only text to the browser. The first group is the script's attributes. */
const TEXT_ELEMENTS = new RegExp(
	`<!--[^]*?(?:-->|$)|(<script(?=[\\s/>])(${ATTRIBUTES})>)([^]*?)(</script\\s*>|$)` +
		`|<(style|textarea|title|xmp|noembed|noframes)(?=[\\s/>])${ATTRIBUTES}>[^]*?(?:</\\5\\s*>|$)`,
	'gi',
);

/** Finds an attribute in the text of a tag. The value is in one of the groups. */
function attribute(name: string): RegExp {
	return new RegExp(`(?:^|[\\s"'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
}
const TYPE = attribute('type');
const SOURCE = attribute('(?:src|(?:xlink:)?href)');

/** Something that looks like `onclick="..."`. It can also be text, so this only says where it's worth to look closer. */
const HANDLER = /[\s"'/]on[a-z]+\s*=/i;

const CLASSIC_SCRIPT_TYPE =
	/^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;

/**
 * The kind of script in a `<script>` element, or undefined when the browser doesn't run it.
 *
 * @param type The attribute, or null without one.
 */
export function scriptKindOf(type: string | null | undefined): 'script' | 'module' | undefined {
	const value = (type ?? '').trim();
	if (value === '' || CLASSIC_SCRIPT_TYPE.test(value)) return 'script';
	return /^module$/i.test(value) ? 'module' : undefined;
}

export function mayHaveHandlers(html: string): boolean {
	return HANDLER.test(html);
}

/** See `instrumentMarkup()`. */
export interface InstrumentedMarkup {
	html: string;
	/** Whether the text ends inside of a script, so that the script isn't instrumented. */
	isCut: boolean;
}

/**
 * Instruments the inline scripts in HTML.
 *
 * ```js
 * instrumentMarkup('<p>1</p><script>f()</script>', (code) => `/* traced *\/${code}`).html;
 * // '<p>1</p><script>/* traced *\/f()</script>'
 * ```
 */
export function instrumentMarkup(
	html: string,
	instrument: (code: string, kind: 'script' | 'module') => string,
): InstrumentedMarkup {
	let isCut = false;
	const instrumented = html.replace(
		TEXT_ELEMENTS,
		(all: string, tag: string | undefined, attributes = '', code = '', end = '') => {
			if (tag === undefined) return all;
			const type = TYPE.exec(attributes);
			const kind = scriptKindOf(type && (type[1] ?? type[2] ?? type[3]));
			if (!kind || SOURCE.test(attributes)) return all;
			if (end === '') isCut = true;
			if (end === '' || code.trim() === '') return all;
			// The added code never ends the element, because it's the same as in any other script.
			return tag + instrument(code, kind) + end;
		},
	);
	return { html: instrumented, isCut };
}

/** Puts a script in front of everything else in a document. */
export function prependScript(html: string, code: string, nonce: string): string {
	const attribute = nonce && ` nonce="${nonce}"`;
	// A doctype only counts at the start.
	const start = /^(?:\s|<!--[^]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
	return `${start}<script${attribute}>${code}</script>${html.slice(start.length)}`;
}
