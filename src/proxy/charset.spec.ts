import { expect, test } from 'vitest';
import {
	decodeUndeclared,
	encodeText,
	encodingFromByteOrderMark,
	encodingFromContentType,
	normalizeEncoding,
} from './charset.ts';

test.each([
	['windows-1252', Array.from({ length: 256 }, (_, byte) => byte)],
	['windows-1251', [0x22, 0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x22]],
	['koi8-r', [0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]],
	['shift_jis', [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0xb1, 0x41]],
	['gbk', [0xd6, 0xd0, 0xce, 0xc4, 0x41]],
	['big5', [0xa4, 0xa4, 0xa4, 0xe5]],
	['euc-kr', [0xc7, 0xd1, 0xb1, 0xdb]],
	['euc-jp', [0xc6, 0xfc, 0xcb, 0xdc]],
	['utf-8', [0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80]],
])('%s text is encoded back to the same bytes', (encoding, bytes) => {
	const text = new TextDecoder(encoding).decode(Uint8Array.from(bytes));
	expect([...(encodeText(text, encoding) ?? [])]).toEqual(bytes);
});

test('refuses text that the encoding cannot represent', () => {
	expect(encodeText('😀', 'windows-1252')).toBeUndefined();
	expect(encodeText('ж', 'windows-1252')).toBeUndefined();
	expect(encodeText('a', 'utf-16le')).toBeUndefined();
	expect(encodeText('a', 'iso-2022-jp')).toBeUndefined();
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

test('undeclared text is UTF-8 when it is valid, and keeps its bytes otherwise', () => {
	expect(decodeUndeclared(Buffer.from('é'))).toEqual({ text: 'é', encoding: 'utf-8' });
	expect(decodeUndeclared(Uint8Array.of(0xe9))).toEqual({ text: 'é', encoding: 'windows-1252' });
});
