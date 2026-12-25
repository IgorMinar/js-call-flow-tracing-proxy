import { charCodeAt, imul, isArray, toText } from './intrinsics.ts';

/** Longer strings are only compared up to here, and by their length. */
const MAX_HASHED_LENGTH = 1024;

/**
 * Describes a value without revealing it, and without calling code of the application: the type of an object, or a type
 * and a hash for primitive values.
 */
export function describeValue(value: unknown): string {
	switch (typeof value) {
		case 'undefined':
		case 'function':
		case 'symbol':
			return typeof value;
		case 'object':
			return value === null ? 'null' : isArray(value) ? 'array' : 'object';
		default:
			return `${typeof value}#${hash(toText(value))}`;
	}
}

/** FNV-1a. */
function hash(text: string): number {
	let result = 0x811c9dc5 ^ text.length;
	for (let i = 0; i < text.length && i < MAX_HASHED_LENGTH; i++) {
		result = imul(result ^ charCodeAt(text, i), 0x01000193);
	}
	return result >>> 0;
}
