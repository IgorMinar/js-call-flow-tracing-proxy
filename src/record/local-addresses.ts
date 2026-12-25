/** Tells which addresses only this computer or its network can reach. */

import { BlockList, isIP, isIPv6 } from 'node:net';

const LOCAL_SUBNETS: readonly (readonly [address: string, prefix: number])[] = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.168.0.0', 16],
	// Multicast, and everything after it.
	['224.0.0.0', 3],
	['::', 128],
	['::1', 128],
	['fc00::', 7],
	['fe80::', 10],
	['ff00::', 8],
	// IPv4 addresses behind a gateway from IPv6.
	['64:ff9b::', 96],
];

const localAddresses = new BlockList();
for (const [address, prefix] of LOCAL_SUBNETS) {
	localAddresses.addSubnet(address, prefix, isIPv6(address) ? 'ipv6' : 'ipv4');
}

/** Whether an IP address belongs to this computer or to a private network. */
export function isLocalAddress(address: string): boolean {
	return isIP(address) !== 0 && localAddresses.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');
}
