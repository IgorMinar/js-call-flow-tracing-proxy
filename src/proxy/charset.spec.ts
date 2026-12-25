import { expect, test } from 'vitest';
import {
	canBeEscaped,
	decodeText,
	encodeChanged,
	encodingFromByteOrderMark,
	encodingFromContentType,
	normalizeEncoding,
} from './charset.ts';

test.each([
	['windows-1252', Array.from({ length: 256 }, (_, byte) => byte)],
	['windows-1252', [0xff, 0x41]],
	['windows-1251', [0x22, 0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x22]],
	['koi8-r', [0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]],
	['shift_jis', [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0xb1, 0x41]],
	['gbk', [0xd6, 0xd0, 0xce, 0xc4, 0x41]],
	['big5', [0xa4, 0xa4, 0xa4, 0xe5]],
	['euc-kr', [0xc7, 0xd1, 0xb1, 0xdb]],
	['euc-jp', [0xc6, 0xfc, 0xcb, 0xdc]],
	['utf-8', [0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80]],
	['gb18030', [0x81, 0x30, 0x81, 0x30, 0x94, 0x39, 0xda, 0x33, 0x41]],
	// Node.js has no characters for these, but browsers do.
	['euc-kr', [0x8c, 0x63, 0xb9, 0xe6, 0x41]],
	['big5', [0x87, 0x40, 0x88, 0x62, 0x41]],
	// Invalid
	['utf-8', [0xf0, 0x9f, 0x22, 0xe9, 0xe9, 0x41, 0xed, 0xa0, 0x80, 0xc3]],
	['shift_jis', [0x95, 0x22, 0x85, 0x40, 0xff, 0x41, 0x95]],
	['gbk', [0xd0, 0x33, 0x8e, 0x99, 0x38, 0x81]],
	['euc-jp', [0x8f, 0xa1, 0x22, 0x8e, 0x41]],
])('characters in %s keep their bytes when text is inserted', (encoding, bytes) => {
	const decoded = decodeText(Buffer.from(bytes), encoding);
	expect([...encodeChanged(decoded.text, decoded)!]).toEqual(bytes);
	const code = decoded.text.replace(/[^]/gu, '($&)');
	const changed = encodeChanged(code, decoded)!.toString('latin1');
	expect([...Buffer.from(changed.replace(/\(([^]+?)\)/g, '$1'), 'latin1')]).toEqual(bytes);
	expect(new TextDecoder(encoding).decode(Buffer.from(changed, 'latin1'))).toBe(code);
});

test('refuses changes that it cannot make', () => {
	const change = (code: string, bytes: number[], encoding: string) =>
		encodeChanged(code, decodeText(Buffer.from(bytes), encoding));
	expect(change('é😀', [0xe9], 'windows-1252')).toBeUndefined();
	expect(change('ж', [0xe9], 'windows-1252')).toBeUndefined();
	expect(change('a', [0x61, 0xe9], 'windows-1252')).toBeUndefined();
	expect(change('a', [0x61, 0], 'utf-16le')).toBeUndefined();
	expect(change('a', [0x61], 'iso-2022-jp')).toBeUndefined();
});

test('only escapes text that browsers read in the same way', () => {
	const isEscapable = (bytes: number[], encoding: string) => canBeEscaped(decodeText(Buffer.from(bytes), encoding));
	expect(isEscapable([0xc7, 0xd1], 'euc-kr')).toBe(true);
	expect(isEscapable([0x8c, 0x63], 'euc-kr')).toBe(false);
	expect(isEscapable([0xc3, 0xa9, 0xff], 'utf-8')).toBe(true);
	expect(isEscapable([0xc2, 0x80], 'utf-8')).toBe(false); // `&#x80;` is `€`.
});

test('finds the encoding of a resource', () => {
	expect(encodingFromByteOrderMark(Buffer.from('\ufeffa'))).toBe('utf-8');
	expect(encodingFromByteOrderMark(Buffer.from('\ufeffa', 'utf16le'))).toBe('utf-16le');
	expect(encodingFromByteOrderMark(Buffer.from('a'))).toBeUndefined();
	expect(encodingFromContentType('text/html; charset="ISO-8859-1"')).toBe('windows-1252');
	expect(encodingFromContentType('text/html;charset=UTF-8')).toBe('utf-8');
	expect(encodingFromContentType('text/html')).toBeUndefined();
	expect(normalizeEncoding('no-such-encoding')).toBeUndefined();
});

test('undeclared text is UTF-8 when it is valid', () => {
	expect(decodeText(Buffer.from('é'), undefined)).toMatchObject({ text: 'é', encoding: 'utf-8' });
	expect(decodeText(Buffer.of(0xe9), undefined)).toMatchObject({ text: 'é', encoding: 'windows-1252' });
});
