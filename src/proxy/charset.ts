/**
 * Text decoding, and encoding back to the same bytes.
 *
 * Scripts and documents keep their original encoding. Most of the time that means the proxy doesn't have to be right
 * about the encoding: the bytes it didn't change are the same, so the browser reads them as it would have anyway.
 */
import { isAscii, isUtf8 } from 'node:buffer';

/** Decodes any bytes, and leaves ASCII alone. It's what browsers use as a last resort. */
const FALLBACK_ENCODING = 'windows-1252';

const REPLACEMENT = '\ufffd';

/** Returns the encoding's canonical name, or undefined when browsers don't know the label either. */
export function normalizeEncoding(label: string | undefined): string | undefined {
	if (!label) return undefined;
	try {
		return new TextDecoder(label.trim()).encoding;
	} catch {
		return undefined;
	}
}

export function encodingFromByteOrderMark(bytes: Uint8Array): string | undefined {
	const [first, second, third] = bytes;
	if (first === 0xef && second === 0xbb && third === 0xbf) return 'utf-8';
	if (first === 0xfe && second === 0xff) return 'utf-16be';
	if (first === 0xff && second === 0xfe) return 'utf-16le';
	return undefined;
}

export function encodingFromContentType(contentType: string | undefined): string | undefined {
	return normalizeEncoding(/;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? '')?.[1]);
}

/** True when ASCII characters are always one byte, and that byte never means anything else to an HTML parser. */
export function isAsciiCompatible(encoding: string): boolean {
	return !/^(utf-16|iso-2022-jp|replacement)/.test(encoding);
}

/** Text with the bytes that it was read from. */
export interface DecodedText {
	text: string;
	bytes: Buffer;
	encoding: string;
}

/** A byte order mark is a character like any other. */
function decoderFor(encoding: string): TextDecoder {
	// With this option, Node.js 22 loses the first `ÿ` of a text in windows-1252, which has no byte order mark.
	return new TextDecoder(encoding, { ignoreBOM: encoding.startsWith('utf-') });
}

/** Decodes a part of a file. If it starts with a byte order mark, that's a character like any other. */
export function decodeText(bytes: Buffer, encoding: string | undefined): DecodedText {
	if (encoding) return { text: decoderFor(encoding).decode(bytes), bytes, encoding };
	return decodeText(bytes, isUtf8(bytes) ? 'utf-8' : FALLBACK_ENCODING);
}

/**
 * Returns the bytes of code that was made from the original by inserting ASCII text. All characters of the original keep
 * their bytes, so the browser reads them as it would have anyway: when they're invalid, when the encoding was only a
 * guess, and when Node.js decodes them differently, as it does for some characters in the encodings of East Asia.
 *
 * Returns undefined when the bytes can't stay, because ASCII text would have other bytes in this encoding.
 */
export function encodeChanged(code: string, { text, bytes, encoding }: DecodedText): Buffer | undefined {
	if (!isAsciiCompatible(encoding)) return undefined;
	if (encoding === 'utf-8' && isUtf8(bytes)) return Buffer.from(code);

	const decoder = decoderFor(encoding);
	const chunks: Buffer[] = [];
	let position = 0; // in the text
	let copied = 0; // in the code
	for (let offset = 0; offset < bytes.length;) {
		if (bytes[offset]! < 0x80) {
			if (text.charCodeAt(position++) !== bytes[offset++]) return undefined;
			continue;
		}
		const { character, length } = readCharacter(decoder, bytes, offset);
		let end = copied;
		while (code.charCodeAt(end) < 0x80) end++;
		if (!text.startsWith(character, position) || !code.startsWith(character, end)) return undefined;
		chunks.push(Buffer.from(code.slice(copied, end), 'latin1'), bytes.subarray(offset, offset + length));
		copied = end + character.length;
		position += character.length;
		offset += length;
	}
	const rest = Buffer.from(code.slice(copied));
	return position === text.length && isAscii(rest) ? Buffer.concat([...chunks, rest]) : undefined;
}

/** Reads a character that isn't ASCII. For invalid bytes, it's the replacement character. */
function readCharacter(decoder: TextDecoder, bytes: Buffer, offset: number): { character: string; length: number } {
	const decode = (start: number, end: number): string => decoder.decode(bytes.subarray(offset + start, offset + end));
	const available = Math.min(4, bytes.length - offset);
	for (let end = 1; end <= available; end++) {
		const text = decode(0, end);
		if (text === REPLACEMENT) continue; // Maybe there are more bytes.
		if (!text.startsWith(REPLACEMENT)) return { character: text, length: end };
		// Decoders go back, and read some of the bytes again.
		let length = 1;
		while (length < end - 1 && decode(length, end) !== text.slice(1)) length++;
		return { character: REPLACEMENT, length };
	}
	return { character: REPLACEMENT, length: available };
}

/**
 * Whether text can be written with character references instead of its bytes, so that a browser reads the same. It can't
 * when the text has characters that Node.js decodes differently than browsers, or control characters that references have
 * another meaning for: `&#x80;` is `€`.
 */
export function canBeEscaped({ text, encoding }: DecodedText): boolean {
	return !(encoding === 'utf-8' ? /[\x80-\x9f]/ : /[\x80-\x9f\ue000-\uf8ff\ufffd]/).test(text);
}
