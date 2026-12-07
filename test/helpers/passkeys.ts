import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { derivePasskeyKitContractId } from '../../src/passkey'

export function createPasskeyFixture() {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
	const credentialId = randomBytes(32)
	const keyId = credentialId.toString('base64url')
	const spki = publicKey.export({ type: 'spki', format: 'der' })
	const cosePublicKey = buildCosePublicKeyFromSpki(spki)
	const defaults = { origin: 'https://smol.xyz', rpId: 'smol.xyz', credentialId, userVerified: true }
	return {
		address: derivePasskeyKitContractId(keyId), keyId, cosePublicKey, credentialId, publicPoint: spki.subarray(-65),
		registration: (challenge: string, options: Partial<typeof defaults> = {}) =>
			buildMockRegistrationResponse({ ...defaults, ...options, challenge, cosePublicKey }),
		assertion: (challenge: string, options: Partial<typeof defaults> = {}) =>
			buildMockAuthenticationResponse({ ...defaults, ...options, challenge, privateKey }),
	}
}

function encodeCborUint(majorType: number, value: number): Buffer {
	const prefix = majorType << 5
	if (value < 24) return Buffer.from([prefix | value])
	if (value < 256) return Buffer.from([prefix | 24, value])
	const buf = Buffer.alloc(3)
	buf[0] = prefix | 25
	buf.writeUInt16BE(value, 1)
	return buf
}

function encodeCborBytes(bytes: Buffer): Buffer {
	return Buffer.concat([encodeCborUint(2, bytes.length), bytes])
}

function encodeCborText(text: string): Buffer {
	const raw = Buffer.from(text, 'utf8')
	return Buffer.concat([encodeCborUint(3, raw.length), raw])
}

function encodeCborNegInt(n: number): Buffer {
	// CBOR negative integer encodes (-1 - n)
	return encodeCborUint(1, -1 - n)
}

export function buildCosePublicKeyFromSpki(spkiDer: Buffer): Buffer {
	// Uncompressed P-256 point is the final 65 bytes of standard SPKI DER (0x04 || X || Y)
	const uncompressed = spkiDer.subarray(spkiDer.length - 65)
	assert.equal(uncompressed[0], 0x04)
	const x = uncompressed.subarray(1, 33)
	const y = uncompressed.subarray(33, 65)
	return Buffer.concat([
		Buffer.from([0xa5]), // map(5)
		encodeCborUint(0, 1), encodeCborUint(0, 2), // 1 (kty): 2 (EC2)
		encodeCborUint(0, 3), encodeCborNegInt(-7), // 3 (alg): -7 (ES256)
		encodeCborNegInt(-1), encodeCborUint(0, 1), // -1 (crv): 1 (P-256)
		encodeCborNegInt(-2), encodeCborBytes(x),   // -2 (x): bstr(32)
		encodeCborNegInt(-3), encodeCborBytes(y),   // -3 (y): bstr(32)
	])
}

export function buildMockRegistrationResponse(params: {
	origin: string
	rpId: string
	challenge: string
	credentialId: Buffer
	userVerified?: boolean
	cosePublicKey: Buffer
}) {
	const rpIdHash = createHash('sha256').update(params.rpId).digest()
	const flags = Buffer.from([params.userVerified ? 0x45 : 0x41]) // UP | AT, with optional UV
	const signCount = Buffer.alloc(4, 0)
	const aaguid = Buffer.alloc(16, 0)
	const credIdLen = Buffer.alloc(2)
	credIdLen.writeUInt16BE(params.credentialId.length, 0)
	const authData = Buffer.concat([rpIdHash, flags, signCount, aaguid, credIdLen, params.credentialId, params.cosePublicKey])

	// CBOR attestationObject: { "fmt": "none", "attStmt": {}, "authData": bstr }
	const attestationObject = Buffer.concat([
		Buffer.from([0xa3]),
		encodeCborText('fmt'), encodeCborText('none'),
		encodeCborText('attStmt'), Buffer.from([0xa0]),
		encodeCborText('authData'), encodeCborBytes(authData),
	])

	const clientDataJSON = Buffer.from(JSON.stringify({
		type: 'webauthn.create',
		challenge: params.challenge,
		origin: params.origin,
		crossOrigin: false,
	}))

	const id = params.credentialId.toString('base64url')
	return {
		id,
		rawId: id,
		type: 'public-key' as const,
		response: {
			clientDataJSON: clientDataJSON.toString('base64url'),
			attestationObject: attestationObject.toString('base64url'),
		},
		clientExtensionResults: {},
	}
}

export function buildMockAuthenticationResponse(params: {
	origin: string
	rpId: string
	challenge: string
	credentialId: Buffer
	userVerified?: boolean
	privateKey: KeyObject
}) {
	const rpIdHash = createHash('sha256').update(params.rpId).digest()
	const flags = Buffer.from([params.userVerified ? 0x05 : 0x01]) // UP, with optional UV
	const signCount = Buffer.alloc(4, 0)
	const authenticatorData = Buffer.concat([rpIdHash, flags, signCount])

	const clientDataJSON = Buffer.from(JSON.stringify({
		type: 'webauthn.get',
		challenge: params.challenge,
		origin: params.origin,
		crossOrigin: false,
	}))
	const clientDataHash = createHash('sha256').update(clientDataJSON).digest()
	const signedPayload = Buffer.concat([authenticatorData, clientDataHash])
	const signature = cryptoSign('sha256', signedPayload, params.privateKey)

	const id = params.credentialId.toString('base64url')
	return {
		id,
		rawId: id,
		type: 'public-key' as const,
		response: {
			clientDataJSON: clientDataJSON.toString('base64url'),
			authenticatorData: authenticatorData.toString('base64url'),
			signature: signature.toString('base64url'),
		},
		clientExtensionResults: {},
	}
}
