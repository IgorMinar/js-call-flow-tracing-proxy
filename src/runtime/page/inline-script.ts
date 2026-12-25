import type { RealmGlobal } from './agent.ts';
import type { Trust } from './trusted-types.ts';

/**
 * Runs code as a classic script in a window, right away.
 *
 * @param nonce Allows the script when the page has a content security policy.
 */
export function runInlineScript({ document }: RealmGlobal, code: string, trust: Trust, nonce: string): void {
	const script = document.createElement('script');
	script.nonce = nonce;
	script.text = trust.script(code);
	(document.head ?? document.documentElement).appendChild(script);
	script.remove();
}
