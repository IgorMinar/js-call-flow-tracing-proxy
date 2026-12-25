import { TRUSTED_TYPES_POLICY } from '../protocol.ts';
import type { RealmGlobal } from './agent.ts';
import { isObject, weakMapGet, weakMapSet } from './intrinsics.ts';

/** Turns the runtime's own strings into values that a page with Trusted Types accepts. */
export interface Trust {
	/** Whether a value is a `TrustedScript`, which stands for the text that it converts to. */
	isScript(value: unknown): boolean;
	script(text: string): string;
	/**
	 * Returns changed code in the same form as the original, so that the browser treats it in the same way: it can refuse
	 * a string and accept a `TrustedScript`. In Chromium it's also the other way around, for code that DevTools or
	 * Playwright evaluate on a page whose policy forbids `eval()`.
	 */
	scriptLike(original: unknown, text: string): string;
	scriptUrl(url: string): string;
	html(text: string): string;
	/** Whether a value is a `TrustedHTML`. */
	isHtml(value: unknown): boolean;
	/** Like `scriptLike()`, for HTML. */
	htmlLike(original: unknown, text: string): string;
	/** Called when the window has a new document. In WebKit, policies don't outlive the document that created them. */
	renew(): void;
}

/** @param policies See `Agent.policies`. */
export function createTrust(global: RealmGlobal, policies: WeakMap<object, any>): Trust {
	const { trustedTypes, TrustedScript, TrustedHTML } = global;
	const createPolicy: ((name: string, rules: object) => any) | undefined =
		trustedTypes && global.TrustedTypePolicyFactory.prototype.createPolicy.bind(trustedTypes);

	/** The policy is only created once it's needed. If the page doesn't allow it, the browser would report the attempt. */
	function getPolicy(): any {
		if (!createPolicy) return undefined;
		let policy = weakMapGet(policies, trustedTypes);
		if (!policy) {
			const keep = (text: string): string => text;
			const rules = { createScript: keep, createScriptURL: keep, createHTML: keep };
			weakMapSet(policies, trustedTypes, (policy = createPolicy(TRUSTED_TYPES_POLICY, rules)));
		}
		return policy;
	}

	const isScript = (value: unknown): boolean =>
		TrustedScript !== undefined && isObject(value) && value instanceof TrustedScript;
	const isHtml = (value: unknown): boolean =>
		TrustedHTML !== undefined && isObject(value) && value instanceof TrustedHTML;
	const html = (text: string): string => getPolicy()?.createHTML(text) ?? text;
	const script = (text: string): string => getPolicy()?.createScript(text) ?? text;
	return {
		isScript,
		script,
		scriptLike: (original, text) => (isScript(original) ? script(text) : text),
		scriptUrl: (url) => getPolicy()?.createScriptURL(url) ?? url,
		isHtml,
		html,
		htmlLike: (original, text) => (isHtml(original) ? html(text) : text),
		renew() {
			const policy = createPolicy && weakMapGet(policies, trustedTypes);
			try {
				policy?.createScript('');
			} catch {
				weakMapSet(policies, trustedTypes, undefined);
			}
		},
	};
}
