/** Finds the code in HTML that the application creates as text. */

/** The attributes of a tag, between its name and the `>`. A quote only means something after a `=`. */
const ATTRIBUTES = `(?:[^>=]|=(?!\\s*["'])|=\\s*(?:"[^"]*"|'[^']*'))*`;

/** Scripts, iframes, and everything that can contain the same text without the same meaning. */
const TEXT_ELEMENTS = new RegExp(
	`<!--[^]*?(?:-->|$)|(<script(?=[\\s/>])(${ATTRIBUTES})>)([^]*?)(</script\\s*>|$)` +
		`|<(style|textarea|title|xmp|noembed|noframes)(?=[\\s/>])${ATTRIBUTES}>[^]*?(?:</\\5\\s*>|$)` +
		`|(<iframe(?=[\\s/>]))(${ATTRIBUTES})>|</?[a-z]${ATTRIBUTES}>`,
	'gi',
);
const TEMPLATE = /^<(\/?)template(?=[\s/>])/i;
const ATTRIBUTE_WITH_VALUE = /([^\s"'>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Something that looks like `onclick="..."`. It can also be text, so this only says where it's worth to look closer. */
const HANDLER = /[\s"'/]on[a-z]+\s*=/i;

const CLASSIC_SCRIPT_TYPE =
	/^[\t\n\f\r ]*(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))[\t\n\f\r ]*$/i;
const MODULE_TYPE = /^[\t\n\f\r ]*module[\t\n\f\r ]*$/i;
/** Of `<script for="window" event="onload">`, from Internet Explorer. Browsers skip a script for any other event. */
const LOAD_EVENT = /^[\t\n\f\r ]*window[\t\n\f\r ]*\|[\t\n\f\r ]*onload(?:\(\))?[\t\n\f\r ]*$/i;

/**
 * The kind of script in a `<script>` element, or undefined when the browser doesn't run it.
 *
 * @param attribute Returns the value of an attribute. Nullish and an empty string aren't the same.
 */
export function scriptKindOf(attribute: (name: string) => string | null | undefined): 'script' | 'module' | undefined {
	const language = attribute('language');
	const type = attribute('type') ?? (language ? `text/${language}` : '');
	if (MODULE_TYPE.test(type)) return 'module';
	if (type !== '' && !CLASSIC_SCRIPT_TYPE.test(type)) return undefined;
	const target = attribute('for');
	const event = attribute('event');
	const isForOtherEvent =
		typeof target === 'string' && typeof event === 'string' && !LOAD_EVENT.test(`${target}|${event}`);
	return isForOtherEvent || typeof attribute('nomodule') === 'string' ? undefined : 'script';
}

export function mayHaveHandlers(html: string): boolean {
	return HANDLER.test(html);
}

/** Is in every changed `srcdoc`. */
export const ORIGINAL = '__ftOriginal:';
const ORIGINAL_COMMENT = `/\\*${ORIGINAL}([\\w %]*)\\*/`;
const CHANGED_DOCUMENT = new RegExp(`^[^]*?<script[^>]*>${ORIGINAL_COMMENT}`);
const CHANGED_SRCDOC = new RegExp(`\\bsrcdoc="[^"]*?${ORIGINAL_COMMENT}[^"]*"`, 'g');
const CODE_URL = /\bsrc="((?:blob|data):[^"]*)"/g;

/**
 * Returns a comment for the start of the runtime, in a document that the tool changed for the `srcdoc` of an iframe. An
 * application can read such an attribute in many ways, and copy it. The browser would load the document again if the
 * runtime set the original back. So the attribute says itself what the application should see.
 */
export function describeOriginal(html: string): string {
	const hex = (character: string): string => character.charCodeAt(0).toString(16).padStart(4, '0');
	return `/*${ORIGINAL}${html.replace(/[^\w ]/g, (character) => `%${hex(character)}`)}*/`;
}

function readOriginal(description: string): string {
	return description.replace(/%(....)/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Returns the original of a changed `srcdoc`, and any other text as it is. */
export function originalDocumentOf(srcdoc: string): string {
	const description = srcdoc.includes(ORIGINAL) ? CHANGED_DOCUMENT.exec(srcdoc)?.[1] : undefined;
	return description === undefined ? srcdoc : readOriginal(description);
}

/** What `restoreFrames()` needs to know. */
export interface FrameOriginals {
	/** Escapes the value of an attribute like the browser does. */
	escape: (value: string) => string;
	/** The original URLs, by the ones of the changed documents. */
	urls: ReadonlyMap<string, string>;
}

/** Brings back the original attributes of iframes in HTML or XML from the browser. */
export function restoreFrames(markup: string, { escape, urls }: FrameOriginals): string {
	return markup
		.replace(CHANGED_SRCDOC, (_, description: string) => `srcdoc="${escape(readOriginal(description))}"`)
		.replace(CODE_URL, (all, url: string) => {
			const original = urls.get(url);
			return original === undefined ? all : `src="${escape(original)}"`;
		});
}

/** What to do with the code in HTML. */
export interface MarkupChanges {
	/** Returns the instrumented code. Without it, the scripts stay as they are. */
	instrument?: ((code: string, kind: 'script' | 'module') => string) | undefined;
	/** Returns a new value for the attribute of an iframe, if it needs one. The values are escaped, and have quotes. */
	changeFrame: (name: 'src' | 'srcdoc', value: string) => string | undefined;
}

/** See `instrumentMarkup()`. */
export interface InstrumentedMarkup {
	html: string;
	/** Whether the text ends inside of a script, so that the script isn't instrumented. */
	isCut: boolean;
}

/**
 * Instruments the inline scripts and the iframes in HTML.
 *
 * ```js
 * const changes = { instrument: (code) => `/* traced *\/${code}`, changeFrame: () => undefined };
 * instrumentMarkup('<p>1</p><script>f()</script>', changes).html;
 * // '<p>1</p><script>/* traced *\/f()</script>'
 * ```
 */
export function instrumentMarkup(html: string, { instrument, changeFrame }: MarkupChanges): InstrumentedMarkup {
	let isCut = false;
	/** Number of templates around the current position, apart from those that become a shadow root. */
	let templates = 0;
	const instrumented = html.replace(
		TEXT_ELEMENTS,
		(all: string, tag?: string, attributes = '', code = '', end = '', _name?: string, frame?: string, values = '') => {
			if (frame !== undefined) return `${frame}${changeFrameAttributes(values, changeFrame)}>`;
			if (tag === undefined) {
				const template = TEMPLATE.exec(all);
				if (!template) return all;
				if (template[1] === '') templates += templates > 0 || !/\sshadowrootmode\s*=/i.test(all) ? 1 : 0;
				else if (templates > 0) templates--;
				return all;
			}
			// A script in a template only runs once the application copies it to a document. Then the runtime sees it.
			if (!instrument || templates > 0) return all;
			const parsed = readAttributes(attributes);
			const kind = scriptKindOf((name) => parsed.get(name));
			if (!kind || parsed.has('src')) return all;
			if (end === '') isCut = true;
			if (end === '' || code.trim() === '') return all;
			// The added code never ends the element, because it's the same as in any other script.
			return tag + instrument(code, kind) + end;
		},
	);
	return { html: instrumented, isCut };
}

function readAttributes(text: string): Map<string, string> {
	const attributes = new Map<string, string>();
	text.replace(ATTRIBUTE, (all, name: string, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
		const key = name.toLowerCase();
		// Browsers ignore the others with the same name.
		if (!attributes.has(key)) attributes.set(key, doubleQuoted ?? singleQuoted ?? unquoted ?? '');
		return all;
	});
	return attributes;
}

function changeFrameAttributes(attributes: string, change: MarkupChanges['changeFrame']): string {
	return attributes.replace(ATTRIBUTE_WITH_VALUE, (all, name: string, separator: string, value: string) => {
		const lowerName = name.toLowerCase();
		if (lowerName !== 'src' && lowerName !== 'srcdoc') return all;
		const newValue = change(lowerName, value);
		return newValue === undefined ? all : name + separator + newValue;
	});
}

/** White space, comments, what browsers read as a comment, such as `<?xml ...>`, and end tags that they ignore. */
const SPACE =
	'(?:[\\t\\n\\f\\r ]|<!--(?:-?>|[^]*?--!?>)|<(?:\\?|!(?!--|doctype)|/(?!(?:head|body|html|br)[\\s/>]))[^>]*>)*';
/** What a document can have before the first element in its `<head>`. After a script, browsers would ignore these tags. */
const DOCUMENT_START = new RegExp(
	`^${SPACE}(?:<!doctype[^>]*>${SPACE})?` +
		`(?:<html(?=[\\s/>])${ATTRIBUTES}>${SPACE})?(?:<head(?=[\\s/>])${ATTRIBUTES}>)?`,
	'i',
);

/** Puts a script in front of the content of a document. */
export function prependScript(html: string, code: string, nonce: string): string {
	const attribute = nonce && ` nonce="${nonce}"`;
	const [start] = DOCUMENT_START.exec(html)!;
	return `${start}<script${attribute}>${code}</script>${html.slice(start.length)}`;
}
