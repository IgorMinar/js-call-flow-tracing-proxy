/** Servers that only this computer can reach, at both addresses of `localhost`. */
import { once } from 'node:events';
import net, { type AddressInfo } from 'node:net';

/**
 * Starts a server, and returns its port. For `localhost`, Firefox connects to 127.0.0.1, but the other browsers and
 * Node.js prefer ::1. If another program had the same port there, it would answer instead. So this takes the port on both
 * addresses, or fails with `EADDRINUSE`.
 *
 * @param port A free one by default.
 */
export async function listenOnLocalhost(server: net.Server, port: number = 0): Promise<number> {
	await listen(server, port, '127.0.0.1');
	const { port: actualPort } = server.address() as AddressInfo;
	// The settings are different for HTTP and TLS, and not in the types.
	const { allowHalfOpen, noDelay } = server as net.ServerOpts;
	const ipv6Server = net.createServer({ allowHalfOpen, noDelay }, (socket) => {
		if (server.listening) server.emit('connection', socket);
		else socket.destroy();
	});
	try {
		await listen(ipv6Server, actualPort, '::1');
		server.once('close', () => ipv6Server.close());
	} catch (error) {
		// Any other error means that this computer has no IPv6, so no program can answer there.
		if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
			server.close();
			await once(server, 'close');
			if (port !== 0) throw error;
			return listenOnLocalhost(server);
		}
	}
	return actualPort;
}

async function listen(server: net.Server, port: number, address: string): Promise<void> {
	server.listen(port, address);
	await once(server, 'listening');
}
