import { createHash } from 'node:crypto';

/**
 * Names a version that has no label: its address without what is the same everywhere, such as `localhost:3000` or
 * `example.com/shop`. Queries often contain tokens, and labels are in the names of folders. So of a query, there's only
 * a short hash, such as `localhost:3000 (query 3f2a)`. That is enough to tell two versions apart that only differ in
 * their query.
 */
export function defaultLabel(url: string): string {
	const { host = '', pathname = '', search = '' } = URL.parse(url) ?? {};
	const query = search && ` (query ${createHash('sha256').update(search).digest('hex').slice(0, 4)})`;
	return host + pathname.replace(/^\/$/, '') + query;
}

interface LabeledVersion {
	label: string;
	url: string;
}

export interface VersionNames {
	readonly a: string;
	readonly b: string;
}

/**
 * What to call two versions in a sentence. `A` and `B`, unless the user has chosen a label. That one is in quotes,
 * because it can be several words, such as `"as a web fragment"`.
 */
export function versionNames(a: LabeledVersion, b: LabeledVersion): VersionNames {
	const name = (letter: string, { label, url }: LabeledVersion): string => {
		const isChosen = label !== '' && label !== defaultLabel(url) && a.label !== b.label;
		return isChosen ? `"${label}"` : letter;
	};
	return { a: name('A', a), b: name('B', b) };
}
