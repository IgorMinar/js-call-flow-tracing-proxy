import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';

/** Creates a folder for the tests of a group, and deletes it afterwards. Returns a function that joins paths to it. */
export function useTemporaryFolder(): (...names: string[]) => string {
	let folder: string;
	beforeAll(async () => {
		folder = await mkdtemp(path.join(tmpdir(), 'e2e-'));
	});
	afterAll(() => rm(folder, { recursive: true, force: true }));
	return (...names) => path.join(folder, ...names);
}
