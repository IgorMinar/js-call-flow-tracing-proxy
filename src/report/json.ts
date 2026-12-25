import type { DiffReport } from '../diff/types.ts';

/**
 * The whole report as JSON, for tools. The format is `DiffReport`, and its `version` changes when the format does.
 *
 * It has names from the traced application, and people print it in terminals. JSON only escapes some of the characters
 * that change how a terminal behaves, so this escapes the others.
 */
export function formatJson(report: DiffReport): string {
	const json = JSON.stringify(report, null, 2).replaceAll(/[\x7F-\x9F\p{Cf}\p{Zl}\p{Zp}]/gu, escapeCharacter);
	return `${json}\n`;
}

function escapeCharacter(character: string): string {
	return character
		.split('')
		.map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
		.join('');
}
