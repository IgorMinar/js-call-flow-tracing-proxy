import { expect, it } from 'vitest';
import { formatJson } from './json.ts';
import { equivalentReport } from './test-fixtures.ts';

it('escapes characters that change how a terminal behaves', () => {
	const report = equivalentReport();
	// ESC, CSI, a right-to-left override, and an invisible tag that takes two UTF-16 code units.
	const name = 'a\u001B[2J\u009B2J\u202Eb\u{E0041}é';
	report.a.label = name;
	const json = formatJson(report);
	expect(json).not.toMatch(/[^\P{C}\n]/u);
	expect(json).toContain('é');
	expect(JSON.parse(json)).toEqual(report);
});
