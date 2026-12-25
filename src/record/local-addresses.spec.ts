import { expect, it } from 'vitest';
import { isLocalAddress } from './local-addresses.ts';

it.each([
	'127.0.0.1',
	'127.8.8.8',
	'0.0.0.0',
	'10.1.2.3',
	'172.16.0.1',
	'192.168.1.1',
	'169.254.169.254',
	'::1',
	'::',
	'fe80::1',
	'fd00::1',
	// The same as 127.0.0.1.
	'::ffff:7f00:1',
	'::ffff:192.168.1.1',
])('%s is local', (address) => {
	expect(isLocalAddress(address)).toBe(true);
});

it.each(['93.184.216.34', '172.32.0.1', '2606:4700::1111', '::ffff:93.184.216.34', 'localhost'])(
	'%s is not a local address',
	(address) => {
		expect(isLocalAddress(address)).toBe(false);
	},
);
