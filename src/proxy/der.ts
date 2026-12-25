/** The few DER (ASN.1) encoders that a certificate needs. */

type Bytes = Uint8Array | readonly number[];

const Tag = {
	Boolean: 0x01,
	Integer: 0x02,
	BitString: 0x03,
	OctetString: 0x04,
	ObjectIdentifier: 0x06,
	Utf8String: 0x0c,
	UtcTime: 0x17,
	Sequence: 0x30,
	Set: 0x31,
} as const;

function encodeLength(length: number): number[] {
	if (length < 0x80) return [length];
	if (length < 0x100) return [0x81, length];
	return [0x82, length >> 8, length & 0xff];
}

/** Encodes a value with any tag, such as the context-specific tags of X.509. */
export function tagged(tag: number, ...contents: Bytes[]): Buffer {
	const content = Buffer.concat(contents.map((part) => Buffer.from(part)));
	return Buffer.concat([Buffer.from([tag, ...encodeLength(content.length)]), content]);
}

export const sequence = (...items: Bytes[]): Buffer => tagged(Tag.Sequence, ...items);
export const setOf = (...items: Bytes[]): Buffer => tagged(Tag.Set, ...items);
export const octetString = (content: Bytes): Buffer => tagged(Tag.OctetString, content);
export const boolean = (value: boolean): Buffer => tagged(Tag.Boolean, [value ? 0xff : 0]);
export const utf8String = (text: string): Buffer => tagged(Tag.Utf8String, Buffer.from(text));

export function bitString(content: Bytes, unusedBits = 0): Buffer {
	return tagged(Tag.BitString, [unusedBits], content);
}

/** Encodes a positive integer from its big-endian bytes. */
export function integer(bytes: Bytes): Buffer {
	const isNegativeWithoutPadding = ((bytes[0] ?? 0) & 0x80) !== 0;
	return tagged(Tag.Integer, isNegativeWithoutPadding ? [0] : [], bytes);
}

export function objectIdentifier(dotted: string): Buffer {
	const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
	const bytes = [first * 40 + second];
	for (const arc of rest) {
		const base128 = [arc & 0x7f];
		for (let remaining = arc >>> 7; remaining > 0; remaining >>>= 7) base128.unshift((remaining & 0x7f) | 0x80);
		bytes.push(...base128);
	}
	return tagged(Tag.ObjectIdentifier, bytes);
}

/** Encodes a date as UTCTime, which has a two-digit year and works until 2049. */
export function utcTime(date: Date): Buffer {
	const digits = date.toISOString().replace(/[-:T]/g, '').slice(2, 14);
	return tagged(Tag.UtcTime, Buffer.from(`${digits}Z`));
}
