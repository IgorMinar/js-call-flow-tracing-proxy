/**
 * Hashes for trees with millions of nodes.
 *
 * Structure hashes have 64 bits, in two 32-bit lanes that JavaScript can compute with integer operations. 32 bits
 * wouldn't be enough: they collide among about a hundred thousand nodes, and a collision hides a difference.
 */

/** Bases of the sequence hashes. They are odd, so that no information is lost when they are multiplied. */
export const LANE_1 = 0x9e3779b1;
export const LANE_2 = 0x85ebca77;

/** Adds a value to a hash. The two lanes use different bases. */
export function mix(hash: number, value: number, lane: number): number {
	const mixed = Math.imul(hash ^ value, lane);
	return mixed ^ (mixed >>> 15);
}

/** Spreads the bits of a finished hash, so that hashes can be added up. */
export function finish(hash: number): number {
	let mixed = Math.imul(hash ^ (hash >>> 16), 0xc2b2ae3d);
	mixed = Math.imul(mixed ^ (mixed >>> 13), 0x27d4eb2f);
	return mixed ^ (mixed >>> 16);
}

/**
 * The hash of a sequence is a polynomial of the hashes of its elements. So the hash of two joined sequences follows from
 * their own hashes, and a call that is stored once with a count has the same hash as the same call stored many times.
 */
export function joinSequences(first: number, second: number, secondLength: number, lane: number): number {
	return (Math.imul(first, secondLength === 1 ? lane : power(lane, secondLength)) + second) | 0;
}

/** The hash of a sequence that has the same element `count` times. */
export function repeatElement(element: number, count: number, lane: number): number {
	if (count === 1) return element;
	let result = 0;
	let block = element;
	let blockPower = lane;
	for (let remaining = count; remaining > 0; remaining = Math.floor(remaining / 2)) {
		if (remaining % 2 === 1) result = (Math.imul(result, blockPower) + block) | 0;
		block = (Math.imul(block, blockPower) + block) | 0;
		blockPower = Math.imul(blockPower, blockPower);
	}
	return result;
}

function power(base: number, exponent: number): number {
	let result = 1;
	let factor = base;
	for (let remaining = exponent; remaining > 0; remaining = Math.floor(remaining / 2)) {
		if (remaining % 2 === 1) result = Math.imul(result, factor);
		factor = Math.imul(factor, factor);
	}
	return result;
}

/** Combines two lanes into one number, to use as a key. It keeps 53 of the 64 bits, which a number holds exactly. */
export function hashKey(lane1: number, lane2: number): number {
	return (lane1 & 0x1fffff) * 0x100000000 + (lane2 >>> 0);
}

export function hashText(text: string, lane: number): number {
	let hash = text.length;
	for (let index = 0; index < text.length; index++) hash = mix(hash, text.charCodeAt(index), lane);
	return finish(hash);
}
