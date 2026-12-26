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
	/** The same for places with little room, without quotes. */
	readonly short: { readonly a: string; readonly b: string };
}

/** Splits a label such as `web fragment (wf)` into the name and the shortcut for it. */
export function parseLabel(label: string): { name: string; shortcut?: string } {
	const [, name, shortcut] = /^(.*\S)\s*\(([^()\s]{1,12})\)$/su.exec(label) ?? [];
	return name && shortcut ? { name, shortcut } : { name: label };
}

/**
 * What to call two versions. `A` and `B`, unless the user has chosen a label. That one is in quotes, because it can be
 * several words, such as `"web fragment"`.
 */
export function versionNames(a: LabeledVersion, b: LabeledVersion): VersionNames {
	const [labelA, labelB] = [parseLabel(a.label), parseLabel(b.label)];
	const isSame = labelA.name === labelB.name;
	const isChosen = ({ label, url }: LabeledVersion): boolean => !isSame && label !== '' && label !== defaultLabel(url);
	const hasShortcuts = labelA.shortcut !== labelB.shortcut;
	const [nameA, nameB] = [isChosen(a) ? labelA.name : 'A', isChosen(b) ? labelB.name : 'B'];
	return {
		a: isChosen(a) ? `"${nameA}"` : nameA,
		b: isChosen(b) ? `"${nameB}"` : nameB,
		short: {
			a: (isChosen(a) && hasShortcuts && labelA.shortcut) || nameA,
			b: (isChosen(b) && hasShortcuts && labelB.shortcut) || nameB,
		},
	};
}
