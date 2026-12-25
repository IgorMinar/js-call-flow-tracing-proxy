/**
 * Hashes for scripts, functions and syntax. The proxy and the page both compute them, so this is plain JavaScript
 * without `node:crypto` or `crypto.subtle`. The hash isn't cryptographic. It's 64 bits long, which makes an accidental
 * collision between the functions of a few recordings very unlikely.
 *
 * The algorithm is cyrb53, with its full 64 bits of output (https://github.com/bryc/code, public domain).
 */
export class Hash {
	#low = 0xdeadbeef;
	#high = 0x41c6ce57;

	/** Adds a part of a text. `add('ab').add('c')` and `add('a').add('bc')` give different hashes. */
	add(text: string, start = 0, end: number = text.length): this {
		let low = this.#low;
		let high = this.#high;
		for (let i = start; i < end; i++) {
			const unit = text.charCodeAt(i);
			low = Math.imul(low ^ unit, 0x9e3779b1);
			high = Math.imul(high ^ unit, 0x5f356495);
		}
		this.#low = low;
		this.#high = high;
		return this.addNumber(end - start);
	}

	/** Adds a 32-bit integer. */
	addNumber(value: number): this {
		this.#low = Math.imul(this.#low ^ value, 0x9e3779b1);
		this.#high = Math.imul(this.#high ^ value, 0x5f356495);
		return this;
	}

	/** The hash as 16 hexadecimal digits. */
	digest(): string {
		let low = this.#low;
		let high = this.#high;
		low = Math.imul(low ^ (low >>> 16), 0x85ebca6b) ^ Math.imul(high ^ (high >>> 13), 0xc2b2ae35);
		high = Math.imul(high ^ (high >>> 16), 0x85ebca6b) ^ Math.imul(low ^ (low >>> 13), 0xc2b2ae35);
		return toHex(high) + toHex(low);
	}
}

/** Hash of a script's text. It names the script in a recording. */
export function hashText(text: string): string {
	return new Hash().add(text).digest();
}

function toHex(value: number): string {
	return (value >>> 0).toString(16).padStart(8, '0');
}
