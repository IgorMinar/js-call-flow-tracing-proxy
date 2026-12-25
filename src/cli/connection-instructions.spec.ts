import { expect, it } from 'vitest';
import { connectionInstructions } from './connection-instructions.ts';

const proxy = { port: 5000, url: 'http://127.0.0.1:5000', caSpkiHash: 'aGFzaA==' };

it.each([
	['darwin', 'open -na "Google Chrome" --args --user-data-dir="$(mktemp -d)" '],
	['linux', 'google-chrome --user-data-dir="$(mktemp -d)" '],
	['win32', 'start chrome --user-data-dir="%TEMP%\\'],
] as const)('starts Chrome with a temporary profile on %s', (platform, command) => {
	const text = connectionInstructions(proxy, undefined, platform);
	expect(text).toContain(`\n  ${command}`);
	expect(text).toContain(' --proxy-server=http://127.0.0.1:5000 ');
	expect(text).toContain(' --proxy-bypass-list="<-loopback>" ');
	expect(text).toContain(' --ignore-certificate-errors-spki-list=aGFzaA==\n');
});

it('opens the same page of an application that is the target', () => {
	const text = connectionInstructions(proxy, 'https://app.test/shop?item=1#top');
	expect(text).toContain('\n  http://localhost:5000/shop?item=1\n');
	expect(text).not.toContain('Chrome');
});
