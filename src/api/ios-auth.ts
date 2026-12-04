import {
	verifyAuthenticationResponse, verifyRegistrationResponse,
	type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { sign } from 'hono/jwt'
import type { HonoEnv } from '../types'
import { assertContractUndeployed, derivePasskeyKitContractId, normalizeBase64UrlId, verifyAuthentication } from '../passkey'
import { AUTH_ORIGIN, AUTH_RP_ID, issueAuthChallenge, prepareAuthChallenge } from '../utils/auth-challenges'
import { readJsonBody } from '../utils/http'
import {
	NATIVE_AUDIENCE, NATIVE_ISSUER, NATIVE_SESSION_SECONDS,
	nativeSession, nativeSigningKey, requireNativeAuth,
} from '../middleware/native-auth'

const iosAuth = new Hono<HonoEnv>()
type User = { address: string; username: string; publicKey: string | null; keyId: string | null; status: string }

const selectUser = `
	SELECT u.Address AS address, u.Username AS username, u.Passkey_Public_Key AS publicKey,
		u.Key_Id AS keyId, COALESCE(a.status, 'active') AS status
	FROM Users u LEFT JOIN AccountStatus a ON a.address = u.Address
`

function invalidProof(): never {
	throw new HTTPException(400, { message: 'Could not verify passkey' })
}

async function checked<T>(verifyProof: () => Promise<T>): Promise<T> {
	try {
		return await verifyProof()
	} catch {
		return invalidProof()
	}
}

async function verifyNativeAssertion(
	env: Env, user: User, keyId: string, rawResponse: unknown, challenge: string,
) {
	const response = rawResponse as AuthenticationResponseJSON
	if (!user.publicKey) {
		// Historical web accounts have no local key. The original credential controls its derived wallet.
		for (const protocol of ['passkey-kit', 'smart-account-kit'] as const) {
			try {
				await verifyAuthentication(AUTH_ORIGIN, keyId, user.address, response, env.RPC_URL, protocol,
					env.KALE_WORKER, { expectedChallenge: challenge, requireUserVerification: true })
				return
			} catch (error) {
				if (!(error instanceof HTTPException) || error.status !== 400) throw error
			}
		}
		return invalidProof()
	}
	const result = await checked(() => verifyAuthenticationResponse({
		response, expectedChallenge: challenge, expectedOrigin: [AUTH_ORIGIN], expectedRPID: AUTH_RP_ID,
		requireUserVerification: true,
		// Synced passkeys typically use a zero counter. The single-use server challenge prevents replay.
		credential: { id: keyId, publicKey: Buffer.from(user.publicKey!, 'base64url'), counter: 0 },
	}))
	if (!result.verified) invalidProof()
}

iosAuth.post('/auth/challenge', async (c, next) => {
	const { purpose } = await readJsonBody(c)
	if (purpose === 'delete-account') return requireNativeAuth(c, next)
	if (purpose !== 'signin' && purpose !== 'signup') {
		throw new HTTPException(400, { message: 'Invalid passkey challenge purpose' })
	}
	return c.json(await issueAuthChallenge(c.env.SMOL_D1, { purpose, channel: 'native' }))
}, async (c) => {
	return c.json(await issueAuthChallenge(c.env.SMOL_D1, {
		purpose: 'delete-account', channel: 'native', subject: nativeSession(c).address, operation: 'delete-account',
	}))
})

iosAuth.post('/auth/exchange', async (c) => {
	const { env } = c
	const secret = nativeSigningKey(env)
	if (!secret) return c.json({ error: 'Native sign-in unavailable' }, 503)

	const { type, challengeId, response, username } = await readJsonBody(c)
	if ((type !== 'signin' && type !== 'signup') || typeof challengeId !== 'string' || !challengeId) {
		throw new HTTPException(400, { message: 'Invalid passkey exchange' })
	}
	const rawId = (response as { id?: unknown } | null)?.id
	const keyId = normalizeBase64UrlId(rawId)?.canonical
	if (!keyId || rawId !== keyId) invalidProof()

	const candidate = derivePasskeyKitContractId(keyId)
	const proof = await prepareAuthChallenge(env.SMOL_D1, response, { purpose: type, channel: 'native' }, { challengeId })
	const findByAddress = () => env.SMOL_D1.prepare(`${selectUser} WHERE u.Address = ?`).bind(candidate).first<User>()

	let user: User
	if (type === 'signup') {
		const name = typeof username === 'string' ? username.trim() : ''
		if (!name || name.length > 80) throw new HTTPException(400, { message: 'Invalid username' })
		const verification = await checked(() => verifyRegistrationResponse({
			response: response as RegistrationResponseJSON, expectedChallenge: proof.challenge,
			expectedOrigin: [AUTH_ORIGIN], expectedRPID: AUTH_RP_ID,
			requireUserVerification: true, supportedAlgorithmIDs: [-7],
		}))
		const credential = verification.registrationInfo?.credential
		if (!verification.verified || !credential || credential.id !== keyId) return invalidProof()
		await proof.consume()
		if (await findByAddress()) return c.json({ error: 'Account already exists' }, 409)
		await assertContractUndeployed(candidate, env.KALE_WORKER)
		user = { address: candidate, keyId, username: name, publicKey: Buffer.from(credential.publicKey).toString('base64url'), status: 'active' }
	} else {
		const found = await env.SMOL_D1.prepare(`${selectUser} WHERE u.Key_Id = ?`).bind(keyId).first<User>()
			?? await findByAddress()
		if (!found || (found.keyId !== null && found.keyId !== keyId)) {
			return c.json({ error: 'Use the original passkey for your SMOL account', code: 'CREDENTIAL_NOT_FOUND' }, 404)
		}
		if (found.status !== 'active') {
			return c.json({ error: 'Account unavailable', code: found.status === 'deleted' ? 'REENROLLMENT_REQUIRED' : 'ACCOUNT_UNAVAILABLE' }, 403)
		}
		await verifyNativeAssertion(env, found, keyId, response, proof.challenge)
		await proof.consume()
		user = found
	}

	const now = Math.floor(Date.now() / 1000)
	const exp = now + NATIVE_SESSION_SECONDS
	const sid = crypto.randomUUID()
	const expiresAt = new Date(exp * 1000).toISOString()
	const token = await sign({ aud: NATIVE_AUDIENCE, iss: NATIVE_ISSUER, sub: user.address, sid, iat: now, exp }, secret)
	const db = env.SMOL_D1
	const session = db.prepare(`
		INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at)
		SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
			SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active'
		)
	`).bind(sid, user.address, keyId, user.username, new Date(now * 1000).toISOString(), expiresAt, user.address)
	const results = type === 'signup'
		? await db.batch([
			db.prepare(`INSERT INTO Users (Address, Username, Key_Id, Passkey_Public_Key)
				SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active')`)
				.bind(user.address, user.username, keyId, user.publicKey, user.address),
			session,
		]).catch((error: unknown) => {
			if (/UNIQUE constraint failed/.test(String(error))) return null
			throw error
		})
		: [await session.run()]

	if (!results) return c.json({ error: 'Account already exists' }, 409)
	if (results.at(-1)?.meta.changes !== 1) return c.json({ error: 'Account unavailable', code: 'ACCOUNT_UNAVAILABLE' }, 403)
	return c.json({ token, expiresAt, user: { address: user.address, keyId, username: user.username } })
})

iosAuth.post('/auth/logout', requireNativeAuth, async (c) => {
	const { sid, address } = nativeSession(c)
	const db = c.env.SMOL_D1
	await db.batch([
		db.prepare('UPDATE NativeSessions SET revoked_at = ? WHERE sid = ? AND revoked_at IS NULL')
			.bind(new Date().toISOString(), sid),
		db.prepare('DELETE FROM DevicePushTokens WHERE address = ? AND session_id = ?').bind(address, sid),
	])
	return c.body(null, 204)
})

iosAuth.get('/session', requireNativeAuth, (c) => {
	const { address, keyId, username, expiresAt } = nativeSession(c)
	return c.json({ authenticated: true, address, keyId, username, expiresAt })
})

export async function verifyAccountDeletionProof(c: Parameters<typeof nativeSession>[0], body: Record<string, unknown>) {
	const { address, keyId } = nativeSession(c)
	const { challengeId, response } = body
	if (typeof challengeId !== 'string' || !challengeId) invalidProof()
	const proof = await prepareAuthChallenge(c.env.SMOL_D1, response, {
		purpose: 'delete-account', channel: 'native', subject: address, operation: 'delete-account',
	}, { challengeId, requireSubject: true })
	const user = await c.env.SMOL_D1.prepare(`${selectUser} WHERE u.Address = ?`).bind(address).first<User>()
	if (!user) invalidProof()
	await verifyNativeAssertion(c.env, user, keyId, response, proof.challenge)
	await proof.consume()
}

export default iosAuth
