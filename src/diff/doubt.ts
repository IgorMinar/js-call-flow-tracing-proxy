/** Tells likely bugs from differences that are there for another reason. */

import type { DiffReport, Finding, FunctionRef, PathStep } from './types.ts';

/**
 * Marks the findings that are gone when the user waits before each step.
 *
 * @param paused Compares recordings of the same versions with such a user.
 */
export function markTiming(report: DiffReport, paused: DiffReport): void {
	if (paused.verdict === 'inconclusive') return;
	const { findings } = report;
	const isGone = findings.map((finding) => finding.doubt === undefined && !isStillThere(finding, paused));
	for (const [index, finding] of findings.entries()) {
		if (isGone[index]) finding.doubt = 'timing';
		// It happens without its supposed cause, too.
		else if (finding.consequenceOf !== undefined && isGone[finding.consequenceOf]) delete finding.consequenceOf;
	}
	report.findings = orderByDoubt(findings);
}

/** Likely bugs come first, and probable results of others last. Otherwise, the order stays. */
export function orderByDoubt(findings: readonly Finding[]): Finding[] {
	const rank = ({ doubt, consequenceOf }: Finding): number => {
		if (consequenceOf !== undefined) return 3;
		return doubt === undefined ? 0 : doubt === 'extra-code' ? 1 : 2;
	};
	const sorted = findings.toSorted((x, y) => rank(x) - rank(y));
	for (const finding of sorted) {
		if (finding.consequenceOf !== undefined) finding.consequenceOf = sorted.indexOf(findings[finding.consequenceOf]!);
	}
	return sorted;
}

/** In doubt, it's still there: it can look a bit different, or vary now, when other things happen at other times. */
function isStillThere(finding: Finding, { findings, repeats, noise }: DiffReport): boolean {
	const place = placeKey(finding.in);
	const functions = [finding.a, finding.b].flatMap((fn) => (fn ? [functionKey(fn)] : []));
	const isAboutThem = (...others: (FunctionRef | undefined)[]): boolean =>
		functions.length === 0 || others.some((fn) => fn && functions.includes(functionKey(fn)));
	return (
		findings.some((other) => placeKey(other.in) === place && isAboutThem(other.a, other.b)) ||
		repeats.some((other) => placeKey(other.in) === place && isAboutThem(other.fn)) ||
		noise.some(({ path }) => {
			const step = path.find(({ type }) => type === 'call') ?? path[0];
			return step !== undefined && placeKey(step) === place;
		})
	);
}

function placeKey(step: PathStep): string {
	if (step.type === 'call') return functionKey(step.fn);
	if (step.type === 'left-out') return '';
	return step.type === 'async' ? step.cause : step.label;
}

/** Without the position, because a server can write an inline script a bit differently for each request. */
function functionKey({ name, location }: FunctionRef): string {
	return `${name} ${location.url}`;
}
