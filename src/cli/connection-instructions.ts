import type { ProxyHandle } from '../proxy/types.ts';
import { TOOL_NAME } from '../tool.ts';

/** How to start Google Chrome, and where its temporary profile goes. */
const CHROME: Partial<Record<NodeJS.Platform, { command: string; profile: string }>> = {
	darwin: { command: 'open -na "Google Chrome" --args', profile: '"$(mktemp -d)"' },
	linux: { command: 'google-chrome', profile: '"$(mktemp -d)"' },
	win32: { command: 'start chrome', profile: `"%TEMP%\\${TOOL_NAME}"` },
};

/**
 * Tells people how to connect a browser. Chrome can trust the proxy's certificate for one run, and only in a temporary
 * profile. Other browsers would need the certificate in their settings, so they get the address of the target instead.
 */
export function connectionInstructions(
	{ port, url, caSpkiHash }: Pick<ProxyHandle, 'port' | 'url' | 'caSpkiHash'>,
	target: string | undefined,
	platform: NodeJS.Platform = process.platform,
): string {
	const { command, profile } = CHROME[platform] ?? CHROME.linux!;
	const flags = [
		`--user-data-dir=${profile}`,
		'--no-first-run',
		`--proxy-server=${url}`,
		// Otherwise Chrome goes to applications on this computer directly.
		'--proxy-bypass-list="<-loopback>"',
		`--ignore-certificate-errors-spki-list=${caSpkiHash}`,
	];
	const chrome = `${command} ${flags.join(' ')}`;
	if (target === undefined) {
		return `The proxy runs at ${url}. To record Chrome with a temporary profile, start it with:

  ${chrome}

For another browser, start this command with the address of your application:

  ${TOOL_NAME} proxy http://localhost:3000

Press Ctrl+C to finish the recording.
`;
	}
	const { pathname, search } = new URL(target);
	return `To record ${target}, open this address in any browser:

  http://localhost:${port}${pathname}${search}

Press Ctrl+C to finish the recording.
`;
}
