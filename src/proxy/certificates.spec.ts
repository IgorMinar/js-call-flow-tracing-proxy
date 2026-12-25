import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, test } from 'vitest';
import { createCertificateAuthority } from './certificates.ts';

test('signs certificates for names and IP addresses', () => {
	const authority = createCertificateAuthority();
	const issuer = new X509Certificate(authority.certificate);
	expect(issuer.ca).toBe(true);

	const named = new X509Certificate(authority.certificateFor('app.test').cert);
	expect(named.checkHost('app.test')).toBe('app.test');
	expect(named.checkHost('other.test')).toBeUndefined();
	expect(named.verify(issuer.publicKey)).toBe(true);
	expect(named.checkIssued(issuer)).toBe(true);

	for (const address of ['127.0.0.1', '::1', '2001:db8::ff00:42:8329']) {
		const certificate = new X509Certificate(authority.certificateFor(address).cert);
		expect(certificate.checkIP(address)).toBe(address);
	}
});

test('creates a new authority for each proxy', () => {
	expect(createCertificateAuthority().spkiHash).not.toBe(createCertificateAuthority().spkiHash);
});

test('sends the authority with the certificate, so that Chromium can match its key', async () => {
	const authority = createCertificateAuthority();
	const server = tls.createServer(authority.certificateFor('app.test')).listen(0, '127.0.0.1');
	await once(server, 'listening');

	const socket = tls.connect({
		port: (server.address() as AddressInfo).port,
		host: '127.0.0.1',
		servername: 'app.test',
		ca: authority.certificate,
	});
	await once(socket, 'secureConnect');
	expect(socket.authorized).toBe(true);
	const { issuerCertificate } = socket.getPeerCertificate(true);
	expect(issuerCertificate.fingerprint256).toBe(new X509Certificate(authority.certificate).fingerprint256);

	socket.destroy();
	server.close();
});
