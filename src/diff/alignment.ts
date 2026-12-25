/** Aligns two sequences: finds the pairs of elements that belong together, without changing the order of either side. */

export interface AlignmentProblem {
	lengthA: number;
	lengthB: number;
	isEqual(a: number, b: number): boolean;
	/** How good a pair is, or a negative number if the two must not be paired. */
	score(a: number, b: number, isLarge: boolean): number;
	/** The same for equal elements, and with high probability different for others. */
	keyA(a: number): number;
	keyB(b: number): number;
}

/** Up to this many combinations are compared exhaustively. */
const MAX_CELLS = 250_000;
/** Above this many combinations, a score has to be cheap. */
const LARGE_PROBLEM = 4_000;
/** How far ahead the last resort looks for a partner. */
const SEARCH_WINDOW = 256;

const Step = { Pair: 1, SkipA: 2, SkipB: 3 } as const;

/** Returns the pairs `[a, b]` in ascending order. */
export function align(problem: AlignmentProblem): [number, number][] {
	const pairs: [number, number][] = [];
	const ranges: [number, number, number, number][] = [[0, problem.lengthA, 0, problem.lengthB]];
	while (ranges.length > 0) {
		let [startA, endA, startB, endB] = ranges.pop()!;
		while (startA < endA && startB < endB && problem.isEqual(startA, startB)) pairs.push([startA++, startB++]);
		while (startA < endA && startB < endB && problem.isEqual(endA - 1, endB - 1)) pairs.push([--endA, --endB]);
		if (startA === endA || startB === endB) continue;
		if ((endA - startA) * (endB - startB) <= MAX_CELLS) {
			alignExhaustively(problem, startA, endA, startB, endB, pairs);
			continue;
		}
		const anchors = findAnchors(problem, startA, endA, startB, endB);
		if (anchors.length === 0) {
			alignGreedily(problem, startA, endA, startB, endB, pairs);
			continue;
		}
		for (const [a, b] of anchors) {
			ranges.push([startA, a, startB, b]);
			pairs.push([a, b]);
			startA = a + 1;
			startB = b + 1;
		}
		ranges.push([startA, endA, startB, endB]);
	}
	return pairs.sort((x, y) => x[0] - y[0]);
}

/** Finds the pairs with the highest total score, with dynamic programming. */
function alignExhaustively(
	problem: AlignmentProblem,
	startA: number,
	endA: number,
	startB: number,
	endB: number,
	pairs: [number, number][],
): void {
	const lengthA = endA - startA;
	const lengthB = endB - startB;
	const isLarge = lengthA * lengthB > LARGE_PROBLEM;
	const width = lengthB + 1;
	const best = new Float64Array((lengthA + 1) * width);
	const steps = new Uint8Array((lengthA + 1) * width);
	for (let a = lengthA - 1; a >= 0; a--) {
		for (let b = lengthB - 1; b >= 0; b--) {
			const cell = a * width + b;
			const score = problem.score(startA + a, startB + b, isLarge);
			const pair = score < 0 ? -1 : score + best[cell + width + 1]!;
			const skipA = best[cell + width]!;
			const skipB = best[cell + 1]!;
			if (pair >= skipA && pair >= skipB) {
				best[cell] = pair;
				steps[cell] = Step.Pair;
			} else if (skipA >= skipB) {
				best[cell] = skipA;
				steps[cell] = Step.SkipA;
			} else {
				best[cell] = skipB;
				steps[cell] = Step.SkipB;
			}
		}
	}
	for (let a = 0, b = 0; a < lengthA && b < lengthB;) {
		const step = steps[a * width + b];
		if (step === Step.Pair) pairs.push([startA + a++, startB + b++]);
		else if (step === Step.SkipA) a++;
		else b++;
	}
}

/** Finds elements that appear exactly once on both sides, and keeps the longest series that has the same order. */
function findAnchors(
	problem: AlignmentProblem,
	startA: number,
	endA: number,
	startB: number,
	endB: number,
): [number, number][] {
	const Missing = -1;
	const Repeated = -2;
	const positions = new Map<number, { a: number; b: number }>();
	for (let a = startA; a < endA; a++) {
		const key = problem.keyA(a);
		const entry = positions.get(key);
		if (entry) entry.a = Repeated;
		else positions.set(key, { a, b: Missing });
	}
	for (let b = startB; b < endB; b++) {
		const entry = positions.get(problem.keyB(b));
		if (entry) entry.b = entry.b === Missing ? b : Repeated;
	}
	const candidates = [...positions.values()].filter(({ a, b }) => a >= 0 && b >= 0);

	// The longest increasing subsequence. `ends[n]` is the last candidate of the best series of length n + 1.
	const ends: number[] = [];
	const previous = new Int32Array(candidates.length).fill(-1);
	candidates.forEach(({ b }, index) => {
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (candidates[ends[middle]!]!.b < b) low = middle + 1;
			else high = middle;
		}
		if (low > 0) previous[index] = ends[low - 1]!;
		ends[low] = index;
	});
	const anchors: [number, number][] = [];
	for (let index = ends.at(-1) ?? -1; index !== -1; index = previous[index]!) {
		anchors.push([candidates[index]!.a, candidates[index]!.b]);
	}
	return anchors.reverse();
}

/** The last resort for long sequences without anything unique: takes the next partner that fits. */
function alignGreedily(
	problem: AlignmentProblem,
	startA: number,
	endA: number,
	startB: number,
	endB: number,
	pairs: [number, number][],
): void {
	let nextB = startB;
	for (let a = startA; a < endA && nextB < endB; a++) {
		const limit = Math.min(endB, nextB + SEARCH_WINDOW);
		for (let b = nextB; b < limit; b++) {
			if (problem.score(a, b, true) < 0) continue;
			pairs.push([a, b]);
			nextB = b + 1;
			break;
		}
	}
}
