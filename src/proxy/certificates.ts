import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';
import { TOOL_NAME } from '../tool.ts';
import {
	bitString,
	boolean,
	integer,
	objectIdentifier,
	octetString,
	sequence,
	setOf,
	tagged,
	utcTime,
	utf8String,
} from './der.ts';

const DAY = 24 * 60 * 60 * 1000;
const CA_VALIDITY_DAYS = 7;
const LEAF_VALIDITY_DAYS = 6;

const ecdsaWithSha256 = sequence(objectIdentifier('1.2.840.10045.4.3.2'));

interface KeyPair {
	privateKey: KeyObject;
	/** The public key as a DER-encoded SubjectPublicKeyInfo. */
	publicKeyInfo: Buffer;
}

/** A TLS key and certificate chain, both in PEM format. */
export interface HostCertificate {
	key: string;
	cert: string;
}

/**
 * A certificate authority that only exists in this process, so its key can't leak from a file and nobody has to trust it
 * for longer than one run.
 */
export interface CertificateAuthority {
	/** The authority's certificate in PEM format. */
	certificate: string;
	/** Base64 SHA-256 hash of the authority's public key, for Chromium's `--ignore-certificate-errors-spki-list`. */
	spkiHash: string;
	/** Returns the certificate for a host name or IP address, and creates it the first time. */
	certificateFor(host: string): HostCertificate;
}

export function createCertificateAuthority(): CertificateAuthority {
	const name = distinguishedName(`${TOOL_NAME} (temporary)`);
	const authorityKey = createKeyPair();
	const certificate = createCertificate({
		issuer: name,
		subject: name,
		publicKeyInfo: authorityKey.publicKeyInfo,
		signingKey: authorityKey.privateKey,
		validityDays: CA_VALIDITY_DAYS,
		extensions: [
			extension('2.5.29.19', sequence(boolean(true), integer([0])), 'critical'), // basicConstraints: a CA, no sub-CAs
			extension('2.5.29.15', bitString([0x06], 1), 'critical'), // keyUsage: keyCertSign, cRLSign
			extension('2.5.29.14', octetString(keyIdentifier(authorityKey))), // subjectKeyIdentifier
		],
	});

	// All hosts share one key. It lives as long as the authority's own key, so separate keys wouldn't add protection.
	const hostKey = createKeyPair();
	const hostKeyPem = hostKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	const hostCertificates = new Map<string, HostCertificate>();

	function createHostCertificate(host: string): HostCertificate {
		const hostCertificate = createCertificate({
			issuer: name,
			subject: sequence(),
			publicKeyInfo: hostKey.publicKeyInfo,
			signingKey: authorityKey.privateKey,
			validityDays: LEAF_VALIDITY_DAYS,
			extensions: [
				extension('2.5.29.19', sequence(), 'critical'), // basicConstraints: not a CA
				extension('2.5.29.15', bitString([0x80], 7), 'critical'), // keyUsage: digitalSignature
				extension('2.5.29.37', sequence(objectIdentifier('1.3.6.1.5.5.7.3.1'))), // extKeyUsage: serverAuth
				extension('2.5.29.17', sequence(subjectAlternativeName(host)), 'critical'),
				extension('2.5.29.14', octetString(keyIdentifier(hostKey))), // subjectKeyIdentifier
				extension('2.5.29.35', sequence(tagged(0x80, keyIdentifier(authorityKey)))), // authorityKeyIdentifier
			],
		});
		// Chromium only finds the authority's SPKI hash when the authority's certificate is part of the chain we send.
		return { key: hostKeyPem, cert: hostCertificate + certificate };
	}

	return {
		certificate,
		spkiHash: createHash('sha256').update(authorityKey.publicKeyInfo).digest('base64'),
		certificateFor(host) {
			let hostCertificate = hostCertificates.get(host);
			if (!hostCertificate) hostCertificates.set(host, (hostCertificate = createHostCertificate(host)));
			return hostCertificate;
		},
	};
}

function createKeyPair(): KeyPair {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	return { privateKey, publicKeyInfo: publicKey.export({ type: 'spki', format: 'der' }) };
}

function createCertificate(fields: {
	issuer: Buffer;
	subject: Buffer;
	publicKeyInfo: Buffer;
	signingKey: KeyObject;
	validityDays: number;
	extensions: Buffer[];
}): string {
	const now = Date.now();
	// The start date is in the past, in case the browser runs on a device whose clock is behind.
	const validity = sequence(utcTime(new Date(now - DAY)), utcTime(new Date(now + fields.validityDays * DAY)));
	const version3 = tagged(0xa0, integer([2]));
	const toBeSigned = sequence(
		version3,
		integer(serialNumber()),
		ecdsaWithSha256,
		fields.issuer,
		validity,
		fields.subject,
		fields.publicKeyInfo,
		tagged(0xa3, sequence(...fields.extensions)),
	);
	const signature = createSign('sha256').update(toBeSigned).sign(fields.signingKey);
	const der = sequence(toBeSigned, ecdsaWithSha256, bitString(signature));
	const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
	return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function serialNumber(): Buffer {
	const bytes = randomBytes(16);
	bytes[0] = ((bytes[0] ?? 0) & 0x7f) | 1; // positive, and no leading zero byte
	return bytes;
}

function extension(id: string, value: Buffer, critical?: 'critical'): Buffer {
	return sequence(objectIdentifier(id), critical ? boolean(true) : [], octetString(value));
}

function distinguishedName(commonName: string): Buffer {
	return sequence(setOf(sequence(objectIdentifier('2.5.4.3'), utf8String(commonName))));
}

function subjectAlternativeName(host: string): Buffer {
	switch (isIP(host)) {
		case 4:
			return tagged(0x87, host.split('.').map(Number));
		case 6:
			return tagged(0x87, ipv6Bytes(host));
		default:
			return tagged(0x82, Buffer.from(host));
	}
}

function ipv6Bytes(address: string): number[] {
	const [head = '', tail] = address.split('::');
	const groups = (part: string | undefined): string[] => (part ? part.split(':') : []);
	const before = groups(head);
	const after = groups(tail);
	const zeros = Array<string>(8 - before.length - after.length).fill('0');
	return [...before, ...zeros, ...after].flatMap((group) => {
		const value = Number.parseInt(group, 16);
		return [value >> 8, value & 0xff];
	});
}

/** The SHA-1 hash of the key's uncompressed curve point, which is the last 65 bytes of a P-256 SubjectPublicKeyInfo. */
function keyIdentifier(key: KeyPair): Buffer {
	return createHash('sha1').update(key.publicKeyInfo.subarray(-65)).digest();
}
