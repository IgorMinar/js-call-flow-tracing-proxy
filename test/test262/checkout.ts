import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

const REPOSITORY = 'https://github.com/tc39/test262.git';
/** From 2026-12-20. */
const COMMIT = '3bdf15a6e251c469fea90cc613486b84272785a7';
const CACHE = path.join(import.meta.dirname, '../../node_modules/.cache/test262');

/**
 * Returns the folder of a test262 checkout at the pinned commit. The first call downloads it, about 50 MB. Set
 * `TEST262_DIR` to use a checkout that already exists.
 */
export function test262Checkout(): string {
	const existing = process.env['TEST262_DIR'];
	if (existing) {
		const commit = git(existing, 'rev-parse', 'HEAD').trim();
		if (commit !== COMMIT) throw new Error(`TEST262_DIR is at ${commit}, but the tests need ${COMMIT}`);
		return existing;
	}

	const checkout = path.join(CACHE, COMMIT);
	if (existsSync(checkout)) return checkout;
	console.log(`Downloading test262 to ${checkout}`);
	// An interrupted download must not look like a finished one.
	const download = `${checkout}.download`;
	rmSync(download, { recursive: true, force: true });
	mkdirSync(download, { recursive: true });
	git(download, 'init', '--quiet');
	git(download, 'sparse-checkout', 'set', 'harness', 'test/language', 'test/annexB');
	git(download, 'fetch', '--quiet', '--depth=1', REPOSITORY, COMMIT);
	git(download, 'checkout', '--quiet', 'FETCH_HEAD');
	renameSync(download, checkout);
	return checkout;
}

function git(directory: string, ...args: string[]): string {
	return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
}
