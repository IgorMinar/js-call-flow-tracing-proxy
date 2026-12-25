import { afterEach, expect, it, vi } from 'vitest';
import { formatLocalTime } from './local-time.ts';

afterEach(() => void vi.unstubAllEnvs());

it.each([
	['UTC', '2026-12-25T01-13-33'],
	['America/Los_Angeles', '2026-12-24T17-13-33'],
	['Australia/Adelaide', '2026-12-25T11-43-33'],
])('writes the time in %s', (zone, expected) => {
	vi.stubEnv('TZ', zone);
	expect(formatLocalTime(new Date('2026-12-25T01:13:33.456Z'))).toBe(expected);
});

it('knows about daylight saving time', () => {
	vi.stubEnv('TZ', 'America/Los_Angeles');
	expect(formatLocalTime(new Date('2026-07-01T01:00:00Z'))).toBe('2026-06-30T18-00-00');
});
