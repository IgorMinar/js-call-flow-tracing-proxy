/** Where text was inserted into a script. Each insertion has the same index in both lists. */
export interface OffsetTable {
	/** Offsets in the original source, in ascending order. */
	positions: number[];
	/** Length of all the text inserted up to and including this position. */
	inserted: number[];
}

/**
 * Maps an offset in instrumented code to the original source, for example to show a position from an error's stack.
 * An offset inside inserted text maps to the place where it was inserted.
 */
export function toOriginalOffset({ positions, inserted }: OffsetTable, offset: number): number {
	// Find the first insertion that starts after the offset.
	let low = 0;
	let high = positions.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (positions[middle]! + (inserted[middle - 1] ?? 0) <= offset) low = middle + 1;
		else high = middle;
	}
	if (low === 0) return offset;
	return Math.max(positions[low - 1]!, offset - inserted[low - 1]!);
}
