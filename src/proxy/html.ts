/**
 * Rewrites HTML while it streams.
 *
 * The parser works on bytes, disguised as Latin-1 text: every byte is one character, so whatever isn't changed comes out
 * exactly as it came in, also when it's malformed or in an unknown encoding.
 */
import {
	defaultTreeAdapter,
	html,
	Parser,
	Tokenizer,
	TokenizerMode,
	type DefaultTreeAdapterMap,
	type Token,
	type TokenHandler,
} from 'parse5';
import { describeOriginal, scriptKindOf } from '../runtime/page/markup.ts';
import { MARKER_ATTRIBUTE } from '../runtime/protocol.ts';
import type { ScriptKind } from '../trace/types.ts';
import {
	canBeEscaped,
	decodeText,
	encodeChanged,
	encodingFromByteOrderMark,
	encodingFromContentType,
	isAsciiCompatible,
	normalizeEncoding,
	type DecodedText,
} from './charset.ts';
import {
	allowsChangedEventHandlers,
	judgeExternalScript,
	judgeInlineScript,
	relaxPolicy,
	splitPolicies,
	type Relaxation,
} from './csp.ts';
import type { DocumentRecord, ScriptHint, ScriptHints } from './documents.ts';
import { preloadsScript } from './headers.ts';
import { prependToScript } from './page-scripts.ts';

export interface InlineScript {
	source: string;
	kind: Extract<ScriptKind, 'script' | 'module' | 'handler'>;
	/** The document's URL. */
	url: string;
	inline: { line: number; column: number };
}

export interface HtmlContext {
	/** The document's URL, as the browser sees it. */
	url: string;
	/** `fragment` for HTML that a script fetches and puts into an existing document. */
	type: 'document' | 'fragment';
	/** From the `Content-Type` header. */
	encoding: string | undefined;
	/** The document that the scripts are going to run in, as far as it's known. */
	document: DocumentRecord;
	/** Hints for the scripts that run in another document than this one. */
	detachedScripts: ScriptHints;
	/** Policies that only report. The browser runs what they forbid, but their hashes still have to match. */
	reportOnlyPolicies: string[];
	relaxation: Relaxation;
	/** Contents of the script element that installs the runtime, escaped for HTML. */
	runtime: string;
	/** Goes in front of the scripts whose realm might not have a runtime. */
	guard: string;
	/** Returns the instrumented code, or undefined to keep the script as it is. Never rejects. */
	instrument: (script: InlineScript) => Promise<string | undefined>;
	isExcluded: (url: string) => boolean;
	warn: (message: string) => void;
}

/** A piece of the output, as Latin-1 text. A piece that waits for the instrumenter is a promise. */
type Segment = string | Promise<string>;

const BYTE_ORDER_MARK = Buffer.from('\ufeff');

/** An inline script has to be complete before it can be instrumented. A larger one stays as it is. */
const MAX_SCRIPT_SIZE = 32 * 1024 * 1024;

export async function* rewriteHtml(body: AsyncIterable<Buffer>, context: HtmlContext): AsyncGenerator<Buffer> {
	const chunks = body[Symbol.asyncIterator]();
	let start = Buffer.alloc(0);
	let ended = false;
	while (start.length < BYTE_ORDER_MARK.length && !ended) {
		const next = await chunks.next();
		if (next.done) ended = true;
		else start = Buffer.concat([start, next.value]);
	}

	const markedEncoding = encodingFromByteOrderMark(start);
	const encoding = markedEncoding ?? context.encoding;
	const needsTranscoding = encoding !== undefined && !isAsciiCompatible(encoding);
	const decoder = needsTranscoding ? new TextDecoder(encoding) : undefined;
	if (decoder) {
		context.warn(`${context.url} was converted from ${encoding} to UTF-8, which changes document.characterSet.`);
	}
	const convert = (chunk?: Buffer): Buffer => {
		if (!decoder) return chunk ?? Buffer.alloc(0);
		return Buffer.from(chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode());
	};

	// The mark has to stay the first thing in the document. It also overrides the charset in the Content-Type header.
	if (decoder || markedEncoding) yield BYTE_ORDER_MARK;
	if (markedEncoding === 'utf-8') start = start.subarray(BYTE_ORDER_MARK.length);

	const outputEncoding = decoder ? 'utf-8' : encoding;
	if (context.type === 'document') context.document.encoding = outputEncoding;
	const rewriter = new HtmlRewriter({ ...context, encoding: outputEncoding });
	yield* renderSegments(rewriter.write(convert(start)));
	while (!ended) {
		const next = await chunks.next();
		if (next.done) ended = true;
		else yield* renderSegments(rewriter.write(convert(next.value)));
	}
	yield* renderSegments(rewriter.write(convert()));
	yield* renderSegments(rewriter.end());
}

/** Sends what is ready before it waits for the instrumenter, so that the page keeps streaming. */
async function* renderSegments(segments: Segment[]): AsyncGenerator<Buffer> {
	let ready = '';
	for (const segment of segments) {
		if (typeof segment === 'string') {
			ready += segment;
			continue;
		}
		if (ready) yield Buffer.from(ready, 'latin1');
		ready = await segment;
	}
	if (ready) yield Buffer.from(ready, 'latin1');
}

interface TokenListener {
	onStartTag: (tag: Token.TagToken) => void;
	onEndTag?: (tag: Token.TagToken) => void;
	onText?: (text: Token.CharacterToken) => void;
	onComment?: (comment: Token.CommentToken | Token.DoctypeToken) => void;
}

/**
 * Tells what each tag means, and calls a listener for each token. What a tag means depends on the elements around it, for
 * example inside of `<svg>`, so it takes the whole parser to know it.
 */
class HtmlParser implements TokenHandler {
	readonly #listener: TokenListener;
	readonly #parser: Parser<DefaultTreeAdapterMap>;
	/** Text that the listener didn't get yet. The tokenizer splits it at white space, and only knows roughly where. */
	#text: Token.CharacterToken | undefined;
	#isFlushing = false;
	/** The namespace of the element that the last start tag created. */
	namespace: html.NS | undefined;

	constructor(listener: TokenListener) {
		this.#listener = listener;
		const treeAdapter: typeof defaultTreeAdapter = {
			...defaultTreeAdapter,
			createElement: (tagName, namespace, attributes) => {
				this.namespace = namespace;
				return defaultTreeAdapter.createElement(tagName, namespace, attributes);
			},
			// Only the elements are needed.
			insertText: () => {},
			insertTextBefore: () => {},
			getNodeSourceCodeLocation: () => null,
			setNodeSourceCodeLocation: () => {},
		};
		this.#parser = new Parser({ treeAdapter, sourceCodeLocationInfo: true });
		this.#parser.tokenizer = new Tokenizer(this.#parser.options, this);
	}

	/** Whether the last start tag began a script. Not every `<script>` tag does. */
	get isInScript(): boolean {
		return this.#parser.tokenizer.state === TokenizerMode.SCRIPT_DATA;
	}

	get isInTemplate(): boolean {
		return this.#parser.openElements.tmplCount > 0; // cspell:ignore tmpl
	}

	write(chunk: string): void {
		const { tokenizer } = this.#parser;
		tokenizer.write(chunk, false);
		// The tokenizer holds text back until the next tag, or until it has 64 KB. That would delay what users see.
		const { preprocessor } = tokenizer;
		const { bufferWaterline } = preprocessor;
		preprocessor.bufferWaterline = -1;
		this.#isFlushing = true;
		tokenizer.flushCurrentCharacterToken();
		this.#isFlushing = false;
		preprocessor.bufferWaterline = bufferWaterline;
	}

	end(): void {
		this.#parser.tokenizer.write('', true);
		this.#passText();
	}

	#addText(text: Token.CharacterToken): void {
		this.#text ??= { ...text, chars: '', location: { ...text.location! } };
		this.#text.chars += text.chars;
		this.#text.location!.endOffset = text.location!.endOffset;
		if (this.#isFlushing) this.#passText();
	}

	#passText(): void {
		if (this.#text) this.#listener.onText?.(this.#text);
		this.#text = undefined;
	}

	/** In browsers, a `<select>` can have any content now. parse5 leaves most of it out, unless the element is unknown. */
	#allowAnyContent(tag: Token.TagToken): void {
		if (tag.tagName !== 'select') return;
		tag.tagID = html.TAG_ID.UNKNOWN;
		this.#parser.framesetOk = false;
	}

	onStartTag(tag: Token.TagToken): void {
		this.#passText();
		this.#allowAnyContent(tag);
		this.namespace = undefined;
		this.#parser.onStartTag(tag);
		this.#listener.onStartTag(tag);
	}

	onEndTag(tag: Token.TagToken): void {
		this.#passText();
		this.#allowAnyContent(tag);
		this.#parser.onEndTag(tag);
		this.#listener.onEndTag?.(tag);
	}

	onCharacter(text: Token.CharacterToken): void {
		// After a flush, the tokenizer continues with an empty text. The parser would add a `<body>` for it.
		if (text.chars !== '') this.#parser.onCharacter(text);
		this.#addText(text);
	}

	onWhitespaceCharacter(text: Token.CharacterToken): void {
		this.#parser.onWhitespaceCharacter(text);
		this.#addText(text);
	}

	onNullCharacter(text: Token.CharacterToken): void {
		this.#parser.onNullCharacter(text);
		this.#addText(text);
	}

	onComment(comment: Token.CommentToken): void {
		this.#passText();
		this.#parser.onComment(comment);
		this.#listener.onComment?.(comment);
	}

	onDoctype(doctype: Token.DoctypeToken): void {
		this.#passText();
		this.#parser.onDoctype(doctype);
		this.#listener.onComment?.(doctype);
	}

	onEof(): void {}
}

interface PendingScript {
	tag: Token.TagToken;
	rawTag: string;
	attributes: Attributes;
	kind: 'script' | 'module' | 'importmap';
	isInert: boolean;
	body: string;
}

type Attributes = Partial<Record<string, string>>;

/** New attribute values. `null` removes the attribute. */
type AttributeEdits = Record<string, string | null>;

/** Tags that can load or contain code, or change what other tags mean. */
const CHANGED_TAGS = new Set(['base', 'iframe', 'link', 'meta', 'script']);

/** End tags that create an implied `<head>`. Before that, browsers ignore all others. */
const END_TAGS_THAT_IMPLY_HEAD = new Set(['head', 'body', 'html', 'br']);

class HtmlRewriter {
	readonly #context: HtmlContext;
	readonly #parser = new HtmlParser({
		onStartTag: (tag) => this.#handleStartTag(tag, this.#take(tag)),
		onEndTag: (tag) => this.#handleEndTag(tag, this.#take(tag)),
		onText: (text) => this.#handleText(text, this.#take(text)),
		onComment: (comment) => this.#handleComment(this.#take(comment)),
	});
	#segments: Segment[] = [];
	/** The end of the input, from the first character that isn't in the output yet. */
	#rest = '';
	/** Where `#rest` starts in the document. */
	#position = 0;
	/** The policies that apply at the current position. */
	readonly #policies: string[];
	/** The declared encoding. */
	#encoding: string | undefined;
	#baseUrl: string;
	#hasBaseElement = false;
	#needsRuntime: boolean;
	#script: PendingScript | undefined;

	constructor(context: HtmlContext, policies: string[] = context.document.policies) {
		this.#context = context;
		this.#policies = policies;
		this.#encoding = context.encoding;
		this.#baseUrl = context.url;
		this.#needsRuntime = context.type === 'document';
	}

	write(chunk: Buffer): Segment[] {
		if (chunk.length > 0) {
			const text = chunk.toString('latin1');
			this.#rest += text;
			this.#parser.write(text);
		}
		return this.#takeSegments();
	}

	end(): Segment[] {
		this.#parser.end();
		// Browsers don't run a script without an end tag.
		if (this.#script) this.#emit(this.#script.rawTag + this.#script.body);
		this.#addRuntime();
		this.#emit(this.#rest);
		return this.#takeSegments();
	}

	#takeSegments(): Segment[] {
		const segments = this.#segments;
		this.#segments = [];
		return segments;
	}

	#emit(segment: Segment): void {
		if (segment !== '') this.#segments.push(segment);
	}

	/**
	 * Returns the text of the next token. The parser has no tokens for some text that browsers ignore, such as `</>`. It
	 * stays where it is.
	 */
	#take({ location }: Token.Token): string {
		const start = location!.startOffset - this.#position;
		const end = location!.endOffset - this.#position;
		this.#emit(this.#rest.slice(0, start));
		const raw = this.#rest.slice(start, end);
		this.#rest = this.#rest.slice(end);
		this.#position += end;
		return raw;
	}

	/**
	 * Adds the runtime before anything that could run code. In a document without a `<head>` tag, that's before the first
	 * content, where the script element ends up in the implied `<head>`.
	 */
	#addRuntime(): void {
		if (!this.#needsRuntime) return;
		this.#needsRuntime = false;
		this.#emit(`<script nonce="${this.#context.document.nonce}">${this.#context.runtime}</script>`);
	}

	#handleText({ chars }: Token.CharacterToken, raw: string): void {
		if (this.#script) return this.#addToScript(this.#script, raw);
		if (!this.#needsRuntime || !/[^\t\n\f\r ]/.test(chars)) return this.#emit(raw);
		// Browsers ignore white space before the first content, but not after a script.
		const [space] = /^(?:[\t\n\f\r ]|<\/>)*/.exec(raw)!;
		this.#emit(space);
		this.#addRuntime();
		this.#emit(raw.slice(space.length));
	}

	#handleComment(raw: string): void {
		this.#emit(raw);
		// Text after a comment without an end would be a part of it. Such a document has no code.
		if (this.#needsRuntime && !/^<!--(-?>|[^]*--!?>)$|^<(?!!--)[^]*>$/.test(raw)) this.#needsRuntime = false;
	}

	#addToScript(script: PendingScript, raw: string): void {
		script.body += raw;
		if (script.body.length <= MAX_SCRIPT_SIZE) return;
		this.#context.warn(
			`An inline script in ${this.#context.url} runs without instrumentation: it's larger than ${MAX_SCRIPT_SIZE / 1024 / 1024} MB.`,
		);
		this.#script = undefined;
		this.#emit(script.rawTag + script.body);
	}

	#handleStartTag(tag: Token.TagToken, raw: string): void {
		const { tagName } = tag;
		if (tagName !== 'html' && tagName !== 'head') this.#addRuntime();
		this.#rewriteStartTag(tag, raw);
		if (tagName === 'head') this.#addRuntime();
	}

	#rewriteStartTag(tag: Token.TagToken, raw: string): void {
		const handlers = tag.attrs.filter(({ name, value }) => EVENT_HANDLERS.has(name) && value.trim() !== '');
		if (handlers.length === 0 && !CHANGED_TAGS.has(tag.tagName)) return this.#emit(raw);
		const attributes: Attributes = Object.fromEntries(
			tag.attrs.map((attribute) => [attribute.name, this.#attributeText(tag, raw, attribute)]),
		);
		const edits: AttributeEdits = {};
		switch (tag.tagName) {
			case 'base':
				this.#applyBase(attributes.href);
				break;
			case 'meta':
				this.#applyMeta(attributes, edits);
				break;
			case 'link':
				this.#applyLink(attributes, edits);
				break;
			case 'script':
				if (this.#applyScript(tag, raw, attributes, edits)) return;
				break;
		}

		const changes: Promise<AttributeEdits>[] = [];
		if (handlers.length > 0 && this.#policies.every(allowsChangedEventHandlers)) {
			for (const { name } of handlers) {
				if (this.#canChange(tag, raw, name)) changes.push(this.#instrumentHandler(tag, name, attributes[name]!));
			}
		}
		const { srcdoc } = attributes;
		if (tag.tagName === 'iframe' && srcdoc && this.#canChange(tag, raw, 'srcdoc')) {
			changes.push(this.#rewriteSrcdoc(srcdoc));
		}
		if (changes.length === 0) {
			this.#emit(editTag(tag, raw, edits));
		} else {
			this.#emit(Promise.all(changes).then((results) => editTag(tag, raw, Object.assign({}, ...results, edits))));
		}
	}

	#handleEndTag(tag: Token.TagToken, raw: string): void {
		const script = this.#script;
		if (script && tag.tagName === 'script') {
			this.#script = undefined;
			this.#emit(script.kind === 'importmap' ? this.#rewriteImportMap(script) : this.#instrumentInlineScript(script));
		}
		if (END_TAGS_THAT_IMPLY_HEAD.has(tag.tagName)) this.#addRuntime();
		this.#emit(raw);
	}

	#applyBase(href: string | undefined): void {
		if (href === undefined || this.#hasBaseElement) return;
		this.#hasBaseElement = true;
		this.#baseUrl = this.#resolve(href) ?? this.#baseUrl;
	}

	#applyMeta(attributes: Attributes, edits: AttributeEdits): void {
		const httpEquiv = attributes['http-equiv']?.toLowerCase();
		const content = attributes.content ?? '';
		if (httpEquiv === 'content-security-policy') {
			const policies = splitPolicies(content);
			this.#policies.push(...policies);
			edits.content = policies.map((policy) => relaxPolicy(policy, this.#context.relaxation)).join(', ');
			return;
		}
		const declared =
			attributes.charset ?? (httpEquiv === 'content-type' ? encodingFromContentType(content) : undefined);
		const encoding = normalizeEncoding(declared);
		// A document that says it's UTF-16 in ASCII can't be right, so browsers read UTF-8.
		if (!encoding || this.#encoding) return;
		this.#encoding = encoding.startsWith('utf-16') ? 'utf-8' : encoding;
		if (this.#context.type === 'document') this.#context.document.encoding = this.#encoding;
	}

	#applyLink({ rel, as, href, integrity }: Attributes, edits: AttributeEdits): void {
		if (!href || !preloadsScript(rel, as)) return;
		const url = this.#resolve(href);
		if (!url || this.#context.isExcluded(url)) return;
		const hint: ScriptHint = {};
		if (/modulepreload/i.test(rel ?? '')) hint.kind = 'module';
		if (integrity) {
			hint.integrity = integrity;
			this.#hideIntegrity(integrity, edits);
		}
		this.#hints(/^inert-/i.test(rel ?? '')).addPreload(url, hint);
	}

	/** The browser would refuse the instrumented script. The runtime brings the attribute back once it's loading. */
	#hideIntegrity(integrity: string, edits: AttributeEdits): void {
		edits.integrity = null;
		if (this.#context.type === 'document') edits[MARKER_ATTRIBUTE] = integrity;
	}

	/** Where to remember what an element says about a script. */
	#hints(isInert: boolean): ScriptHints {
		const isDetached = isInert || this.#context.type === 'fragment';
		return isDetached ? this.#context.detachedScripts : this.#context.document.scripts;
	}

	/** Returns true when it takes over the script element, until its end tag. */
	#applyScript(tag: Token.TagToken, rawTag: string, attributes: Attributes, edits: AttributeEdits): boolean {
		const kind = scriptElementKind(attributes);
		if (!kind) return false;
		const isInert = attributes.type === 'inert';
		if (this.#parser.namespace === html.NS.SVG && attributes.href === undefined && !tag.selfClosing) {
			this.#context.warn(`An inline script inside <svg> in ${this.#context.url} wasn't instrumented.`);
		}
		if (!this.#parser.isInScript) return false;
		if (attributes.src === undefined || kind === 'importmap') {
			this.#script = { tag, rawTag, attributes, kind, isInert, body: '' };
			return true;
		}

		const url = this.#resolve(attributes.src);
		if (!url || this.#context.isExcluded(url)) return false;
		const charset = normalizeEncoding(attributes.charset) ?? this.#encoding;
		const hint: ScriptHint = { kind };
		if (charset) hint.charset = charset;
		const { integrity } = attributes;
		if (integrity) {
			hint.integrity = integrity;
			this.#hideIntegrity(integrity, edits);
			// Without the attribute, the hashes in a policy don't allow the script anymore. A script that another policy
			// blocks must stay blocked.
			const documentUrl = this.#context.url;
			const script = { url, documentUrl, integrity, nonce: attributes.nonce };
			const verdicts = this.#policies.map((policy) => judgeExternalScript(policy, script));
			const needsNonce = verdicts.includes('hash') && !verdicts.includes('blocked');
			if (needsNonce) edits.nonce = this.#context.document.nonce;
		}
		this.#hints(isInert).addScript(url, hint);
		return false;
	}

	#instrumentInlineScript(script: PendingScript): Segment {
		const original = script.rawTag + script.body;
		const decoded = this.#decode(script.body);
		const { text } = decoded;
		if (text.trim() === '' || script.kind === 'importmap') return original;
		const verdicts = this.#policies.map((policy) => this.#judge(policy, script, text));
		// A script that the browser is going to block stays as it is, so that its violation report does, too. Web Fragments
		// runs inert scripts in another document, which has its own policies.
		if (!script.isInert && verdicts.includes('blocked')) return original;
		const reported = this.#context.reportOnlyPolicies.map((policy) => this.#judge(policy, script, text));
		const needsNonce = [...verdicts, ...reported].includes('hash');

		const { endLine: line, endCol: column } = script.tag.location ?? { endLine: 1, endCol: 1 };
		const { kind } = script;
		const isInTemplate = this.#parser.isInTemplate;
		return this.#context
			.instrument({ source: text, kind, url: this.#context.url, inline: { line, column } })
			.then((code) => {
				if (code === undefined) return original;
				const isRealmKnown = this.#context.type === 'document' && !script.isInert;
				const bytes = encodeChanged(isRealmKnown ? code : prependToScript(this.#context.guard, code, kind), decoded);
				if (!bytes) {
					this.#context.warn(`An inline script in ${this.#context.url} can't be changed in ${decoded.encoding}.`);
					return original;
				}
				// The runtime knows when a classic script runs, unless it's in a shadow root. It doesn't know it for modules.
				const needsMarker = isRealmKnown && (kind === 'module' || isInTemplate);
				const edits: AttributeEdits = needsMarker ? { [MARKER_ATTRIBUTE]: '' } : {};
				return this.#editScriptTag(script, needsNonce, edits) + bytes.toString('latin1');
			});
	}

	/** Removes the integrity hashes of an import map. The proxy checks them when it loads the modules. */
	#rewriteImportMap(script: PendingScript): string {
		const original = script.rawTag + script.body;
		const { text } = this.#decode(script.body);
		let importMap: { integrity?: Record<string, string> };
		try {
			importMap = JSON.parse(text);
		} catch {
			return original;
		}
		if (!importMap?.integrity || typeof importMap.integrity !== 'object') return original;

		const verdicts = this.#policies.map((policy) => this.#judge(policy, script, text));
		if (!script.isInert && verdicts.includes('blocked')) return original;
		for (const [specifier, integrity] of Object.entries(importMap.integrity)) {
			const url = this.#resolve(specifier);
			if (url) this.#hints(script.isInert).addPreload(url, { kind: 'module', integrity: String(integrity) });
		}
		delete importMap.integrity;
		// Escaped, the text doesn't depend on the document's encoding, and can't end the script element.
		const json = JSON.stringify(importMap).replace(/[^\0-\x7f]|</g, (character) => {
			return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
		});
		return this.#editScriptTag(script, verdicts.includes('hash')) + json;
	}

	#judge(policy: string, script: PendingScript, text: string): ReturnType<typeof judgeInlineScript> {
		const { nonce } = script.attributes;
		return judgeInlineScript(policy, nonce === undefined ? { text } : { text, nonce });
	}

	/** @param needsNonce Whether a policy allowed the original script by its hash. */
	#editScriptTag({ tag, rawTag }: PendingScript, needsNonce: boolean, edits: AttributeEdits = {}): string {
		return editTag(tag, rawTag, needsNonce ? { ...edits, nonce: this.#context.document.nonce } : edits);
	}

	async #instrumentHandler(tag: Token.TagToken, name: string, source: string): Promise<AttributeEdits> {
		const { startLine: line, startCol: column } = tag.location?.attrs?.[name] ?? { startLine: 1, startCol: 1 };
		const { url, type } = this.#context;
		const code = await this.#context.instrument({ source, kind: 'handler', url, inline: { line, column } });
		if (code === undefined) return {};
		return type === 'document' ? { [name]: code, [MARKER_ATTRIBUTE]: '' } : { [name]: code };
	}

	/** A `srcdoc` document inherits the policies of its parent, and needs its own runtime. */
	async #rewriteSrcdoc(html: string): Promise<AttributeEdits> {
		const runtime = describeOriginal(html) + this.#context.runtime;
		const context: HtmlContext = {
			...this.#context,
			url: 'about:srcdoc',
			type: 'document',
			encoding: 'utf-8',
			runtime,
		};
		const rewriter = new HtmlRewriter(context, [...this.#policies]);
		rewriter.#baseUrl = this.#baseUrl;
		let latin1 = '';
		for (const segment of [...rewriter.write(Buffer.from(html)), ...rewriter.end()]) latin1 += await segment;
		return { srcdoc: Buffer.from(latin1, 'latin1').toString() };
	}

	#decode(latin1: string): DecodedText {
		return decodeText(Buffer.from(latin1, 'latin1'), this.#encoding);
	}

	/** Returns the value of an attribute as text. The parser only sees bytes, so it's right about ASCII alone. */
	#attributeText(tag: Token.TagToken, raw: string, { name, value }: Token.Attribute): string {
		const source = attributeSource(tag, raw, name);
		if (/^[\0-\x7f]*$/.test(source)) return value;

		// Decode the bytes, and then parse the attribute again.
		let text = value;
		const parser = new HtmlParser({ onStartTag: ({ attrs }) => (text = attrs[0]?.value ?? text) });
		parser.write(`<a ${this.#decode(source).text}>`);
		return text;
	}

	/**
	 * Whether an attribute can get a new value. That doesn't depend on the document's encoding, so the text has to be what a
	 * browser reads.
	 */
	#canChange(tag: Token.TagToken, raw: string, name: string): boolean {
		const source = attributeSource(tag, raw, name);
		if (/^[\0-\x7f]*$/.test(source)) return true;
		if (this.#encoding && canBeEscaped(this.#decode(source))) return true;
		const reason = this.#encoding
			? `it can't be changed in ${this.#encoding}`
			: "the document doesn't declare its encoding";
		this.#context.warn(`An ${name} attribute in ${this.#context.url} isn't recorded, because ${reason}.`);
		return false;
	}

	#resolve(url: string): string | undefined {
		return URL.parse(url, this.#baseUrl)?.href;
	}
}

/** The kind of script in a `<script>` element, or undefined when the browser doesn't run it. */
function scriptElementKind(attributes: Attributes): PendingScript['kind'] | undefined {
	// The Web Fragments gateway makes the scripts of a fragment inert, and runs them later in the fragment's own realm.
	const typeAttribute = attributes.type === 'inert' ? 'data-script-type' : 'type';
	if (/^importmap$/i.test(attributes[typeAttribute] ?? '')) return 'importmap';
	return scriptKindOf((name) => attributes[name === 'type' ? typeAttribute : name]);
}

/** Where an attribute is in the raw tag. */
function attributeRange(tag: Token.TagToken, name: string): { start: number; end: number } | undefined {
	const tagStart = tag.location?.startOffset ?? 0;
	const location = tag.location?.attrs?.[name];
	return location && { start: location.startOffset - tagStart, end: location.endOffset - tagStart };
}

function attributeSource(tag: Token.TagToken, raw: string, name: string): string {
	const { start, end } = attributeRange(tag, name) ?? { start: 0, end: 0 };
	return raw.slice(start, end);
}

/** Changes attributes in the text of a tag, and leaves the rest of the text alone. */
function editTag(tag: Token.TagToken, raw: string, edits: AttributeEdits): string {
	let edited = raw;
	const existing = Object.entries(edits)
		.map(([name, value]) => ({ name, value, range: attributeRange(tag, name) }))
		.sort((a, b) => (b.range?.start ?? 0) - (a.range?.start ?? 0));
	for (const { name, value, range } of existing) {
		if (range) edited = edited.slice(0, range.start) + formatAttribute(name, value) + edited.slice(range.end);
	}
	const added = existing.filter(({ range, value }) => !range && value !== null);
	const text = added.map(({ name, value }) => ` ${formatAttribute(name, value)}`).join('');
	return text ? edited.replace(/^<[^\t\n\f\r />]+/, (start) => start + text) : edited;
}

function formatAttribute(name: string, value: string | null): string {
	if (value === null) return '';
	const escaped = value
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replace(/\r|[^\0-\x7f]/gu, (character) => `&#x${character.codePointAt(0)?.toString(16)};`);
	return `${name}="${escaped}"`;
}

// cspell:ignore onbeforematch onpagereveal onpageswap onpointerrawupdate onscrollsnapchange onscrollsnapchanging onsearch
/** The event handler attributes of HTML. Other attributes that start with `on` belong to the application. */
const EVENT_HANDLERS = new Set(
	`onabort onafterprint onanimationcancel onanimationend onanimationiteration onanimationstart onauxclick
	onbeforeinput onbeforematch onbeforeprint onbeforetoggle onbeforeunload onblur oncancel oncanplay oncanplaythrough
	onchange onclick onclose oncommand oncontextlost oncontextmenu oncontextrestored oncopy oncuechange oncut ondblclick
	ondrag ondragend ondragenter ondragleave ondragover ondragstart ondrop ondurationchange onemptied onended onerror
	onfocus onformdata ongotpointercapture onhashchange oninput oninvalid onkeydown onkeypress onkeyup onlanguagechange
	onload onloadeddata onloadedmetadata onloadstart onlostpointercapture onmessage onmessageerror onmousedown
	onmouseenter onmouseleave onmousemove onmouseout onmouseover onmouseup onmousewheel onoffline ononline onpagehide
	onpagereveal onpageshow onpageswap onpaste onpause onplay onplaying onpointercancel onpointerdown onpointerenter
	onpointerleave onpointermove onpointerout onpointerover onpointerrawupdate onpointerup onpopstate onprogress
	onratechange onrejectionhandled onreset onresize onscroll onscrollend onscrollsnapchange onscrollsnapchanging
	onsearch onsecuritypolicyviolation onseeked onseeking onselect onselectionchange onselectstart onslotchange onstalled
	onstorage onsubmit onsuspend ontimeupdate ontoggle ontouchcancel ontouchend ontouchmove ontouchstart
	ontransitioncancel ontransitionend ontransitionrun ontransitionstart onunhandledrejection onunload onvolumechange
	onwaiting onwebkitanimationend onwebkitanimationiteration onwebkitanimationstart onwebkittransitionend onwheel`.split(
		/\s+/,
	),
);
