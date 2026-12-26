/**
 * Records how a web application executes, and finds the place where two versions of it diverge.
 *
 * ```ts
 * import { compareRecordings, formatText, readRecording, recordBoth } from 'callamity';
 *
 * const folders = await recordBoth({ a: 'http://localhost:3000', b: 'http://localhost:4000', out: 'recordings' });
 * const a = folders.a.map(readRecording);
 * const b = folders.b.map(readRecording);
 *
 * const report = compareRecordings(a, b);
 * if (report.verdict !== 'equivalent') console.log(formatText(report, { recordings: [...a, ...b] }));
 * ```
 *
 * @packageDocumentation
 */

import { compareRecordings as compare, type CompareOptions } from './diff/compare.ts';
import type { DiffReport } from './diff/types.ts';
import { enrichReport } from './report/source-maps.ts';
import type { Recording } from './trace/types.ts';

export type { CompareOptions, RecordedCode, TransparentRule } from './diff/compare.ts';
export { webFragments } from './diff/presets.ts';
export type {
	CallReason,
	CountRange,
	DiffReport,
	Finding,
	FindingKind,
	FunctionRef,
	ModeSummary,
	PathStep,
	Reordering,
	RepeatDifference,
	SourceLocation,
	UnrecordedFunction,
	Verdict,
} from './diff/types.ts';
export type { BrowserName } from './record/browsers.ts';
export {
	record,
	recordBoth,
	type RecordBothOptions,
	type RecordingOptions,
	type RecordingProgress,
	type RecordOptions,
} from './record/record.ts';
export type { Scenario } from './record/scenario.ts';
export { formatText, type TextReportOptions } from './report/text.ts';
export { findRecordings, readRecording } from './trace/recording.ts';
export type {
	AgentInfo,
	FunctionRecord,
	Recording,
	RecordingInfo,
	ScriptRecord,
	UncaughtError,
} from './trace/types.ts';

/**
 * Compares recordings of the same scenario in two versions of an application, and reports what it did differently. The
 * report is plain data, the same that `--json` prints, with authored positions where the application has source maps.
 *
 * Recordings of the same version are compared too, to learn what changes from run to run. So record each version at
 * least three times, and better five times.
 *
 * ```ts
 * const report = compareRecordings(without, withFragments, { transparent: webFragments() });
 * if (report.verdict === 'diverged') console.log(report.findings[0]);
 * ```
 */
export function compareRecordings(a: Recording[], b: Recording[], options: CompareOptions = {}): DiffReport {
	return enrichReport(compare(a, b, options), [...a, ...b]);
}
