import type { Agent, Realm } from './agent.ts';
import { isCodeUrl, type CodeUrls } from './code-urls.ts';
import { serialize } from './connection.ts';
import type { Dom } from './dom.ts';
import {
	describeOriginal,
	instrumentMarkup,
	mayHaveHandlers,
	originalDocumentOf,
	prependScript,
	restoreFrames,
	ORIGINAL,
	type InstrumentedMarkup,
} from './markup.ts';
import { getterOf, replaceGetter, replaceMethod, setterOf } from './patching.ts';
import { apply, includes, mapGet, mapSet, slice, type Callable } from './intrinsics.ts';

/**
 * Instruments the documents that the application writes into an iframe itself, with its `srcdoc`, or with a `blob:` or
 * `data:` URL. The proxy only sees documents that the browser requests.
 *
 * Browsers load the document again whenever one of these attributes changes. So unlike in other elements, the attribute
 * keeps the changed value, and only looks like the original.
 */
export interface FrameElements {
	/** Returns what `srcdoc` or `src` should be instead of a value. */
	instrument(name: string, value: string): string;
	/**
	 * Instruments the iframes in HTML.
	 *
	 * @param instrument Instruments the scripts. Without it, they stay as they are.
	 */
	instrumentIn(html: string, instrument?: (code: string, kind: 'script' | 'module') => string): InstrumentedMarkup;
}

/** Matches URLs without code that does something, such as `javascript:void(0)`, which many links have. */
const EMPTY_CODE = /^\s*javascript:\s*(?:void\s*\(?\s*0\s*\)?)?\s*;?\s*$/i;

/** The browser runs the code of such a URL itself, without anything in between that could instrument it. */
export function warnAboutJavaScriptUrl({ log, connection }: Agent, url: string): void {
	if (!log.quietly(() => /^\s*javascript:/i.test(url) && !EMPTY_CODE.test(url))) return;
	connection.sendMessage({
		type: 'warning',
		message: `The code in a javascript: URL isn't recorded: ${slice(url, 0, 100)}`,
	});
}

/** Creates the functions, and makes everything that reads the attributes return the originals. */
export function installFrameElements(agent: Agent, realm: Realm, dom: Dom, codeUrls: CodeUrls): FrameElements {
	const { originals, dynamicCode, log, changedUrls } = agent;
	const { global, nonce, trust } = realm;
	const outerHtmlOf = getterOf(global.Element.prototype, 'outerHTML')!;
	const setInnerHtml = setterOf(global.Element.prototype, 'innerHTML')!;
	const firstElementOf = getterOf(global.Element.prototype, 'firstElementChild')!;
	/** These are in a document of their own, where nothing loads. */
	const { body: box } = global.document.implementation.createHTMLDocument();
	const sample = global.document.createElement('i');

	const frames: FrameElements = {
		instrument(name, value) {
			// The application can move an attribute node from one iframe to another.
			if (originalValueOf(value) !== value) return value;
			if (name === 'srcdoc') return instrumentDocument(value);
			warnAboutJavaScriptUrl(agent, value);
			const content = isCodeUrl(value) ? codeUrls.read(value) : undefined;
			if (!content || !includes(content.type, 'html')) return value;
			const url = codeUrls.create(value, instrumentDocument(content.text), content.type);
			mapSet(changedUrls, url, value);
			return url;
		},
		instrumentIn: (html, instrument) => instrumentMarkup(html, { instrument, changeFrame }),
	};
	installReaders();
	return frames;

	function instrumentDocument(html: string): string {
		return log.quietly(() => {
			const { script: _, ...config } = agent.config;
			const settings = serialize({ ...config, hasHandlers: mayHaveHandlers(html) });
			const runtime = `globalThis.__ftConfig=${settings};${agent.runtimeSource};document.currentScript.remove()`;
			const { html: instrumented } = frames.instrumentIn(html, dynamicCode.instrumentInline);
			return prependScript(instrumented, describeOriginal(html) + runtime, nonce);
		});
	}

	/** @param source The value as it is in the HTML, with its quotes. */
	function changeFrame(name: 'src' | 'srcdoc', source: string): string | undefined {
		const value = unescape(source);
		const changed = frames.instrument(name, value);
		return changed === value ? undefined : `"${escape(changed, outerHtmlOf)}"`;
	}

	/** Browsers know many more names of characters than would fit here. */
	function unescape(source: string): string {
		setInnerHtml(box, trust.html(`<i title=${source}></i>`));
		return dom.getAttribute(firstElementOf(box), 'title')!;
	}

	function escape(value: string, serializeElement: (element: Element) => string): string {
		dom.setAttribute(sample, 'title', value);
		const text = serializeElement(sample);
		return text.slice(text.indexOf(' title="') + ' title="'.length, text.lastIndexOf('"'));
	}

	function originalValueOf(value: unknown): unknown {
		if (typeof value !== 'string') return value;
		if (includes(value, ORIGINAL)) return log.quietly(() => originalDocumentOf(value));
		return mapGet(changedUrls, value) ?? value;
	}

	function originalMarkupOf(markup: string, serializeElement: (element: Element) => string): string {
		if (!includes(markup, ORIGINAL) && changedUrls.size === 0) return markup;
		const escapeValue = (value: string): string => escape(value, serializeElement);
		return log.quietly(() => restoreFrames(markup, { escape: escapeValue, urls: changedUrls }));
	}

	function installReaders(): void {
		const { Attr, Element, HTMLIFrameElement, MutationRecord, ShadowRoot, XMLSerializer } = global;
		const original = (native: Callable): Record<string, Callable> => ({
			read(this: unknown, ...args: unknown[]) {
				return originalValueOf(apply(native, this, args));
			},
		});
		const originalHtml = (native: Callable): Record<string, Callable> => ({
			read(this: unknown, ...args: unknown[]) {
				return originalMarkupOf(apply(native, this, args), outerHtmlOf);
			},
		});
		for (const name of ['src', 'srcdoc']) replaceGetter(originals, HTMLIFrameElement.prototype, name, original);
		for (const name of ['getAttribute', 'getAttributeNS']) replaceMethod(originals, Element.prototype, name, original);
		replaceGetter(originals, Attr.prototype, 'value', original);
		replaceGetter(originals, MutationRecord.prototype, 'oldValue', original);
		replaceGetter(originals, Element.prototype, 'outerHTML', originalHtml);
		for (const { prototype } of [Element, ShadowRoot]) {
			replaceGetter(originals, prototype, 'innerHTML', originalHtml);
			replaceMethod(originals, prototype, 'getHTML', originalHtml);
		}
		replaceMethod(originals, XMLSerializer.prototype, 'serializeToString', (native) => ({
			serializeToString(this: unknown, ...args: unknown[]) {
				return originalMarkupOf(apply(native, this, args), (element) => apply(native, this, [element]));
			},
		}));
	}
}
