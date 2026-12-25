import type { Agent, Realm } from './agent.ts';
import { getterOf, replaceConstructor, replaceMethod } from './patching.ts';
import {
	apply,
	charCodeAt,
	construct,
	encodeUri,
	includes,
	isArray,
	isObject,
	mapDelete,
	mapGet,
	mapSet,
	methodOf,
	startsWith,
	toLowerCase,
	weakMapGet,
	weakMapSet,
	type Constructor,
} from './intrinsics.ts';

/** The contents of a `blob:` or `data:` URL. */
export interface CodeUrlContent {
	text: string;
	/** The media type, in lower case. */
	type: string;
}

/**
 * Knows the code behind `blob:` and `data:` URLs. The proxy never sees it, and a page can only ask the browser for it
 * later. So this remembers the text that the application puts into a blob.
 */
export interface CodeUrls {
	/** Returns undefined for any other URL, and for blobs whose text isn't known. */
	read(url: string): CodeUrlContent | undefined;
	/**
	 * Returns another URL for the same script, because the application can revoke its own at any time. The media type of
	 * a worker's script doesn't matter to browsers, but the one of an imported script does.
	 */
	copyScript(url: string): string;
	/** Returns the URL of the instrumented module, for `import()`. */
	importUrl(url: string): string;
	/** Creates a URL for other code, of the same type as the original URL. */
	create(originalUrl: string, code: string, type: string): string;
}

/** Longer texts are not worth the memory. */
const MAX_LENGTH = 32 * 1024 * 1024;

export function isCodeUrl(url: string): boolean {
	return startsWith(url, 'blob:') || startsWith(url, 'data:');
}

export function installCodeUrls(agent: Agent, { global }: Realm): CodeUrls {
	const { blobTexts, blobUrls } = agent;
	const { Blob, URL, TextDecoder, Uint8Array, ArrayBuffer, atob, decodeURIComponent } = global;
	const createObjectUrl = methodOf(URL, 'createObjectURL');
	const typeOf = getterOf(Blob.prototype, 'type')!;
	const decode = methodOf(TextDecoder.prototype, 'decode');
	const isView = methodOf(ArrayBuffer, 'isView');

	/** The blob can also be from another realm. */
	function isBlob(value: unknown): value is Blob {
		try {
			return typeof typeOf(value) === 'string';
		} catch {
			return false;
		}
	}

	/** Returns undefined if the text isn't known without waiting for it. */
	function textOf(parts: unknown, type: string): string | undefined {
		if (!isArray(parts)) return undefined;
		let text = '';
		for (let i = 0; i < parts.length; i++) {
			const part: unknown = parts[i];
			if (typeof part === 'string') text += part;
			else if (isObject(part)) {
				const isCode = includes(type, 'script') || includes(type, 'html');
				const isBinary = isView(ArrayBuffer, part) || part instanceof ArrayBuffer;
				const known =
					weakMapGet(blobTexts, part) ??
					(isCode && isBinary ? decode(new TextDecoder(), part as ArrayBuffer) : undefined);
				if (known === undefined) return undefined;
				text += known;
			} else return undefined;
			if (text.length > MAX_LENGTH) return undefined;
		}
		return text;
	}

	replaceConstructor(agent.originals, global, 'Blob', {
		construct(native: Constructor, args: unknown[], newTarget: Constructor) {
			const blob: object = construct(native, args, newTarget);
			const text = agent.log.quietly(() => textOf(args[0], typeOf(blob)));
			if (text !== undefined) weakMapSet(blobTexts, blob, text);
			return blob;
		},
	});

	replaceMethod(agent.originals, URL, 'createObjectURL', (native) => ({
		createObjectURL(this: unknown, ...args: unknown[]) {
			const url: string = apply(native, this, args);
			if (isBlob(args[0])) mapSet(blobUrls, url, args[0]);
			return url;
		},
	}));

	replaceMethod(agent.originals, URL, 'revokeObjectURL', (native) => ({
		revokeObjectURL(this: unknown, ...args: unknown[]) {
			mapDelete(blobUrls, args[0] as string);
			return apply(native, this, args);
		},
	}));

	function readBlob(url: string): CodeUrlContent | undefined {
		const blob = mapGet(blobUrls, url);
		const text = blob && weakMapGet(blobTexts, blob);
		return text === undefined ? undefined : { text, type: typeOf(blob) };
	}

	/** Reads `data:text/javascript;base64,...`. */
	function readData(url: string): CodeUrlContent | undefined {
		const match = /^data:([^,]*?)(;\s*base64\s*)?,([^#]*)/i.exec(url);
		if (!match) return undefined;
		try {
			const data = decodeURIComponent(match[3]!);
			const type = toLowerCase(match[1]!);
			if (!match[2]) return { text: data, type };
			const binary: string = atob(data);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = charCodeAt(binary, i);
			return { text: decode(new TextDecoder(), bytes), type };
		} catch {
			return undefined;
		}
	}

	/** The browser recognizes a module by its URL, so the same URL must lead to the same result. */
	const importUrls = new Map<string, string>();

	const codeUrls: CodeUrls = {
		read: (url) => agent.log.quietly(() => (startsWith(url, 'data:') ? readData(url) : readBlob(url))),
		copyScript(url) {
			const blob = mapGet(blobUrls, url);
			return blob ? createObjectUrl(URL, new Blob([blob], { type: 'text/javascript' })) : url;
		},
		importUrl(url) {
			let newUrl = mapGet(importUrls, url);
			if (newUrl !== undefined) return newUrl;
			const content = codeUrls.read(url);
			const isScript = content && includes(content.type, 'script');
			newUrl = isScript
				? codeUrls.create(url, agent.dynamicCode.instrument(content.text, 'module'), content.type)
				: url;
			if (!content) {
				const message =
					"A module from a blob isn't recorded, because the application didn't create the blob from text.";
				agent.connection.sendMessage({ type: 'warning', message });
			}
			mapSet(importUrls, url, newUrl);
			return newUrl;
		},
		create(originalUrl, code, type) {
			// What comes from a `data:` URL has an origin of its own, so it has to stay one.
			if (startsWith(originalUrl, 'data:')) return `data:${type};charset=utf-8,${encodeUri(code)}`;
			return createObjectUrl(URL, new Blob([code], { type }));
		},
	};
	return codeUrls;
}
