import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { verifyAuthenticationResponse } from '@simplewebauthn/server'
import {
	APPROVED_SMOL_RP_HOSTS,
	isValidChallenge,
	normalizeBase64UrlId,
	resolvePasskeyVerificationTarget,
	verifyRegistration,
} from '../src/passkey'
import { parseExtraSmolOrigins } from '../src/utils/cors'

import { buildCosePublicKeyFromSpki, buildMockRegistrationResponse, buildMockAuthenticationResponse } from './helpers/passkeys'

test('native base64url: normalizeBase64UrlId and isValidChallenge stay strict and canonical', () => {
	const bytes = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
	const canonical = bytes.toString('base64url')
	assert.deepEqual(normalizeBase64UrlId(canonical), { canonical, buffer: bytes })
	assert.equal(normalizeBase64UrlId(`${canonical}==`)?.canonical, canonical, 'up to 2 trailing = are stripped')
	for (const bad of [undefined, 42, '', '==', `${canonical}===`, 'ab+c', 'ab/c', 'ab c', 'abc=d', 'AB', 'A', 'Ab$c']) {
		assert.equal(normalizeBase64UrlId(bad), null, `normalizeBase64UrlId(${JSON.stringify(bad)})`)
	}

	assert.equal(isValidChallenge(Buffer.from('stellaristhebetterblockchain').toString('base64url')), true, 'passkey-kit static challenge')
	assert.equal(isValidChallenge(Buffer.alloc(32, 7).toString('base64url')), true, 'smart-account-kit random challenge')
	assert.equal(isValidChallenge(Buffer.alloc(16, 1).toString('base64url')), true, '16 bytes is the minimum')
	assert.equal(isValidChallenge(Buffer.alloc(15, 1).toString('base64url')), false, '15 bytes is too short')
	for (const bad of ['', '!!!!!!!!!!!!!!!!!!!!!!!!!!!!', `${'A'.repeat(24)}$`, `${'A'.repeat(23)}+/`, `${'A'.repeat(22)}B`, 42, null]) {
		assert.equal(isValidChallenge(bad), false, `isValidChallenge(${JSON.stringify(bad)})`)
	}
})

test('resolvePasskeyVerificationTarget maps approved smol.xyz hosts and local dev origins accurately', () => {
	assert.deepEqual(APPROVED_SMOL_RP_HOSTS, ['smol.xyz', 'noot.smol.xyz'])

	assert.deepEqual(resolvePasskeyVerificationTarget('https://smol.xyz'), {
		expectedOrigin: 'https://smol.xyz',
		expectedRPID: ['smol.xyz'],
	})
	assert.deepEqual(resolvePasskeyVerificationTarget('https://noot.smol.xyz/login'), {
		expectedOrigin: 'https://noot.smol.xyz',
		expectedRPID: ['smol.xyz', 'noot.smol.xyz'],
	})
	assert.deepEqual(resolvePasskeyVerificationTarget('http://localhost:4321', { allowLocalhost: true }), {
		expectedOrigin: 'http://localhost:4321',
		expectedRPID: ['localhost'],
	})
	assert.deepEqual(resolvePasskeyVerificationTarget('https://localhost:5173', { allowLocalhost: true }), {
		expectedOrigin: 'https://localhost:5173',
		expectedRPID: ['localhost'],
	})
	assert.deepEqual(resolvePasskeyVerificationTarget('http://127.0.0.1:3000', { allowLocalhost: true }), {
		expectedOrigin: 'http://127.0.0.1:3000',
		expectedRPID: ['127.0.0.1'],
	})
	for (const localOrigin of ['http://localhost:4321', 'https://localhost:5173', 'http://127.0.0.1:3000']) {
		assert.throws(
			() => resolvePasskeyVerificationTarget(localOrigin),
			(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400,
			`Expected localhost origin to be rejected when allowLocalhost is unset: ${localOrigin}`
		)
	}
})

test('resolvePasskeyVerificationTarget rejects disallowed origins, non-HTTPS prod hosts, and malformed URLs', () => {
	const rejected = [
		'https://evil.com',
		'https://evil.smol.xyz',
		'https://app.smol.xyz',
		'https://next.smol.xyz',
		'https://sub.next.smol.xyz',
		'http://smol.xyz',
		'http://next.smol.xyz',
		'https://smol.xyz:8443',
		'not-a-url',
		'',
	]

	for (const origin of rejected) {
		assert.throws(
			() => resolvePasskeyVerificationTarget(origin),
			(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400,
			`Expected 400 rejection for origin: ${origin}`
		)
	}
})

test('verifyRegistration and WebAuthn authentication accept smol.xyz RP ID on noot.smol.xyz, root smol.xyz, and reject mismatches', async () => {
	const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
	const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
	const cosePublicKey = buildCosePublicKeyFromSpki(spkiDer)
	const credentialId = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
	const challenge = Buffer.from('challenge-at-least-16-bytes-long').toString('base64url')

	// 1. Fresh registration on https://noot.smol.xyz with shared RP ID 'smol.xyz' succeeds
	const nootReg = buildMockRegistrationResponse({
		origin: 'https://noot.smol.xyz',
		rpId: 'smol.xyz',
		challenge,
		credentialId,
		cosePublicKey,
	})
	await verifyRegistration('https://noot.smol.xyz', nootReg)

	// 2. Host-scoped registration on https://noot.smol.xyz with RP ID 'noot.smol.xyz' succeeds
	const nootHostReg = buildMockRegistrationResponse({
		origin: 'https://noot.smol.xyz',
		rpId: 'noot.smol.xyz',
		challenge,
		credentialId,
		cosePublicKey,
	})
	await verifyRegistration('https://noot.smol.xyz', nootHostReg)

	// 3. Root / native registration on https://smol.xyz with RP ID 'smol.xyz' succeeds
	const rootReg = buildMockRegistrationResponse({
		origin: 'https://smol.xyz',
		rpId: 'smol.xyz',
		challenge,
		credentialId,
		cosePublicKey,
	})
	await verifyRegistration('https://smol.xyz', rootReg)

	// 4. Root-registered credential (RP ID 'smol.xyz') authenticates cleanly on https://noot.smol.xyz
	const nootAuth = buildMockAuthenticationResponse({
		origin: 'https://noot.smol.xyz',
		rpId: 'smol.xyz',
		challenge,
		credentialId,
		privateKey,
	})
	const target = resolvePasskeyVerificationTarget('https://noot.smol.xyz')
	const verified = await verifyAuthenticationResponse({
		response: nootAuth,
		expectedChallenge: challenge,
		expectedOrigin: target.expectedOrigin,
		expectedRPID: target.expectedRPID,
		credential: {
			id: credentialId.toString('base64url'),
			publicKey: new Uint8Array(cosePublicKey),
			counter: 0,
		},
		requireUserVerification: false,
	})
	assert.equal(verified.verified, true)

	// 5. Wrong RP ID ('next.smol.xyz') presented on https://noot.smol.xyz is rejected with 400
	const wrongRpReg = buildMockRegistrationResponse({
		origin: 'https://noot.smol.xyz',
		rpId: 'next.smol.xyz',
		challenge,
		credentialId,
		cosePublicKey,
	})
	await assert.rejects(
		() => verifyRegistration('https://noot.smol.xyz', wrongRpReg),
		(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400
	)

	// 6. Disallowed origin ('https://evil.smol.xyz') is rejected with 400 even with RP ID 'smol.xyz'
	const evilOriginReg = buildMockRegistrationResponse({
		origin: 'https://evil.smol.xyz',
		rpId: 'smol.xyz',
		challenge,
		credentialId,
		cosePublicKey,
	})
	await assert.rejects(
		() => verifyRegistration('https://evil.smol.xyz', evilOriginReg),
		(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400
	)
})

test('extraOrigins allows configured *.smol.xyz preview subdomains with smol.xyz RP ID and rejects non-smol hosts', () => {
	const parsed = parseExtraSmolOrigins(
		'https://radio.smol.xyz, https://evil.com, https://smol.xyz.evil.com, http://radio.smol.xyz, https://radio.smol.xyz:8443',
	)
	assert.deepEqual(parsed, ['https://radio.smol.xyz'])

	assert.deepEqual(
		resolvePasskeyVerificationTarget('https://radio.smol.xyz', { extraOrigins: parsed }),
		{
			expectedOrigin: 'https://radio.smol.xyz',
			expectedRPID: ['smol.xyz', 'radio.smol.xyz'],
		},
	)

	// Unlisted subdomain remains rejected even when extraOrigins is provided
	assert.throws(
		() => resolvePasskeyVerificationTarget('https://evil.smol.xyz', { extraOrigins: parsed }),
		(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400,
	)

	// Non-smol origin passed directly into extraOrigins is still rejected
	assert.throws(
		() => resolvePasskeyVerificationTarget('https://evil.com', { extraOrigins: ['https://evil.com'] }),
		(err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 400,
	)
})
