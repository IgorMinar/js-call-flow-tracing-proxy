/**
 * Text decoding, and encoding back to the same bytes.
 *
 * Scripts and documents keep their original encoding. Most of the time that means the proxy doesn't have to be right
 * about the encoding: the bytes it didn't change are the same, so the browser reads them as it would have anyway.
 */

/** Decodes any bytes without losing information, and leaves ASCII alone. It's what browsers use as a last resort. */
export const FALLBACK_ENCODING = 'windows-1252';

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

/** Decodes text whose encoding wasn't declared. */
export function decodeUndeclared(bytes: Uint8Array): { text: string; encoding: string } {
	try {
		return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
	} catch {
		return { text: new TextDecoder(FALLBACK_ENCODING).decode(bytes), encoding: FALLBACK_ENCODING };
	}
}

/**
 * Encodes text so that a browser that uses `encoding` reads exactly this text. Returns undefined when that isn't
 * possible. Unlike a form submission, it never replaces characters.
 */
export function encodeText(text: string, encoding: string): Buffer | undefined {
	if (encoding === 'utf-8') return Buffer.from(text);
	if (!isAsciiCompatible(encoding)) return undefined;
	if (/^[\0-\x7f]*$/.test(text)) return Buffer.from(text, 'latin1');

	const bytesByCharacter = encodingTable(encoding);
	const chunks: number[] = [];
	for (const character of text) {
		const code = character.charCodeAt(0);
		const bytes = code < 0x80 ? [code] : bytesByCharacter.get(character);
		if (!bytes) return undefined;
		for (const byte of bytes) chunks.push(byte);
	}
	const encoded = Buffer.from(chunks);
	return new TextDecoder(encoding).decode(encoded) === text ? encoded : undefined;
}

const encodingTables = new Map<string, Map<string, number[]>>();

/** The platform has decoders for all encodings, but only a UTF-8 encoder. So decode every byte sequence once. */
function encodingTable(encoding: string): Map<string, number[]> {
	const cached = encodingTables.get(encoding);
	if (cached) return cached;

	const table = new Map<string, number[]>();
	const decoder = new TextDecoder(encoding);
	for (let lead = 0x80; lead <= 0xff; lead++) {
		const pairs: number[] = [];
		for (let trail = 0x40; trail <= 0xff; trail++) pairs.push(lead, trail, 0x0a);
		const characters = decoder.decode(Uint8Array.from(pairs)).split('\n');
		for (const [index, decoded] of characters.entries()) {
			if (isOneCharacter(decoded) && !table.has(decoded)) table.set(decoded, [lead, 0x40 + index]);
		}
	}
	// Single bytes go last because they win over a longer sequence for the same character.
	for (let byte = 0x80; byte <= 0xff; byte++) {
		const decoded = decoder.decode(Uint8Array.of(byte));
		if (isOneCharacter(decoded) && (decoded !== '\ufffd' || !table.has(decoded))) table.set(decoded, [byte]);
	}
	encodingTables.set(encoding, table);
	return table;
}

function isOneCharacter(text: string): boolean {
	return /^.$/su.test(text);
}
