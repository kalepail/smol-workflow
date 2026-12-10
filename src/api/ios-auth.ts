import {
	verifyRegistrationResponse,
	type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { assertContractUndeployed, derivePasskeyKitContractId, normalizeBase64UrlId, verifyAuthenticationForTarget } from '../passkey'
import { parseAndroidOrigins } from '../utils/android-origins'
import { AUTH_ORIGIN, AUTH_RP_ID, issueAuthChallenge, limitChallengeIssuance, prepareAuthChallenge } from '../utils/auth-challenges'
import { privateNoStore, readJsonBody } from '../utils/http'
import { verifyStoredPasskey } from '../utils/stored-passkey'
import { parseUsername } from '../utils/username'
import {
	nativeAuthUnavailable, nativeSession, nativeSigningKey, requireNativeAuth,
	shouldRenewNativeSession, signNativeToken, verifyNativeToken,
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

function nativeExpectedOrigins(env: Env): string[] {
	try {
		return [AUTH_ORIGIN, ...parseAndroidOrigins(env.ANDROID_APK_KEY_HASHES)]
	} catch (error) {
		console.error(error)
		return [AUTH_ORIGIN]
	}
}

async function verifyNativeAssertion(
	env: Env, user: User, keyId: string, rawResponse: unknown, challenge: string,
) {
	const response = rawResponse as AuthenticationResponseJSON
	if (response?.id !== keyId || response.rawId !== keyId) invalidProof()
	const expectedOrigins = nativeExpectedOrigins(env)
	if (!user.publicKey) {
		// Historical web accounts have no local key. The original credential controls its derived wallet.
		const target = { expectedOrigin: expectedOrigins, expectedRPID: [AUTH_RP_ID] }
		for (const protocol of ['passkey-kit', 'smart-account-kit'] as const) {
			try {
				await verifyAuthenticationForTarget(target, keyId, user.address, response, env.RPC_URL, protocol,
					env.KALE_WORKER, { expectedChallenge: challenge, requireUserVerification: true })
				return
			} catch (error) {
				if (!(error instanceof HTTPException) || error.status !== 400) throw error
			}
		}
		return invalidProof()
	}
	await verifyStoredPasskey(keyId, user.publicKey, response, challenge, expectedOrigins)
}

iosAuth.post('/auth/challenge', limitChallengeIssuance, async (c, next) => {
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
	if (!secret) return nativeAuthUnavailable(c)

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
	const conflict = () => c.json({ error: 'Account already exists', code: 'ACCOUNT_EXISTS' }, 409)

	let user: User
	if (type === 'signup') {
		const parsedUsername = parseUsername(username)
		if (!parsedUsername.ok) {
			return c.json({ error: 'Invalid username', code: 'INVALID_USERNAME' }, 400)
		}
		const name = parsedUsername.username
		const verification = await checked(() => verifyRegistrationResponse({
			response: response as RegistrationResponseJSON, expectedChallenge: proof.challenge,
			expectedOrigin: nativeExpectedOrigins(env), expectedRPID: AUTH_RP_ID,
			requireUserVerification: true, supportedAlgorithmIDs: [-7],
		}))
		const credential = verification.registrationInfo?.credential
		if (!verification.verified || !credential || credential.id !== keyId) return invalidProof()
		if (await findByAddress()) return conflict()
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
		user = found
	}

	const now = Math.floor(Date.now() / 1000)
	const sid = crypto.randomUUID()
	const { token, expiresAt } = await signNativeToken({ sub: user.address, sid }, secret, now)
	const db = env.SMOL_D1
	const consumed = 'EXISTS (SELECT 1 FROM AuthChallenges WHERE id = ? AND consumption_id = ?)'
	const session = db.prepare(`
		INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at)
		SELECT ?, ?, ?, COALESCE((SELECT NULLIF(TRIM(Username), '') FROM Users WHERE "Address" = ?), ?), ?, ?
		WHERE ${consumed} AND EXISTS (SELECT 1 FROM Users WHERE Address = ?) AND NOT EXISTS (
			SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active'
		)
	`).bind(sid, user.address, keyId, user.address, user.username, new Date(now * 1000).toISOString(), expiresAt,
		challengeId, sid, user.address, user.address)
	const results = await db.batch([
		proof.claim(sid),
		...(type === 'signup' ? [
			db.prepare(`INSERT INTO Users (Address, Username, Key_Id, Passkey_Public_Key)
				SELECT ?, ?, ?, ? WHERE ${consumed}
					AND NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active')`)
				.bind(user.address, user.username, keyId, user.publicKey, challengeId, sid, user.address),
		] : []),
		session,
		db.prepare(`SELECT NULLIF(TRIM(Username), '') AS username FROM Users WHERE "Address" = ?`).bind(user.address),
	]).catch((error: unknown) => {
		if (type === 'signup' && /UNIQUE constraint failed/.test(String(error))) return null
		throw error
	})

	if (!results) return conflict()
	if (results[0].meta.changes !== 1) invalidProof()
	if (results[results.length - 2]?.meta.changes !== 1) return c.json({ error: 'Account unavailable', code: 'ACCOUNT_UNAVAILABLE' }, 403)
	const liveUsername = (results[results.length - 1]?.results[0] as { username?: string | null } | undefined)?.username ?? user.username
	return c.json({ token, expiresAt, user: { address: user.address, keyId, username: liveUsername } })
})

async function revokeNativeSession(db: D1Database, sid: string, address: string) {
	await db.batch([
		db.prepare('UPDATE NativeSessions SET revoked_at = ? WHERE sid = ? AND address = ? AND revoked_at IS NULL')
			.bind(new Date().toISOString(), sid, address),
		db.prepare('DELETE FROM DevicePushTokens WHERE address = ? AND session_id = ?').bind(address, sid),
	])
}

iosAuth.post('/auth/refresh', privateNoStore, requireNativeAuth, async (c) => {
	const secret = nativeSigningKey(c.env)
	if (!secret) return nativeAuthUnavailable(c)
	const session = nativeSession(c)
	const claimsExp = c.get('jwtPayload')?.exp
	if (typeof claimsExp !== 'number') {
		return c.json({ error: 'Invalid or missing native session' }, 401)
	}

	const nowMs = Date.now()
	const now = Math.floor(nowMs / 1000)
	if (!shouldRenewNativeSession(claimsExp, session.expiresAt, now)) {
		return c.json({ renewed: false, expiresAt: session.expiresAt })
	}

	const signed = await signNativeToken({ sub: session.address, sid: session.sid }, secret, now)
	const updated = await c.env.SMOL_D1.prepare(`
		UPDATE NativeSessions
		SET expires_at = ?1
		WHERE sid = ?2 AND address = ?3 AND revoked_at IS NULL AND expires_at > ?4
			AND NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?3 AND status <> 'active')
	`).bind(signed.expiresAt, session.sid, session.address, new Date(nowMs).toISOString()).run()
	if (updated.meta.changes !== 1) {
		return c.json({ error: 'Invalid or missing native session' }, 401)
	}

	return c.json({ renewed: true, token: signed.token, expiresAt: signed.expiresAt })
})

iosAuth.post('/auth/logout', requireNativeAuth, async (c) => {
	const { sid, address } = nativeSession(c)
	await revokeNativeSession(c.env.SMOL_D1, sid, address)
	return c.body(null, 204)
})

// Offline sign-out retries carry the old opaque token itself, scoped exclusively to revocation.
iosAuth.post('/auth/revoke', async (c) => {
	const { ticket } = await readJsonBody(c)
	const secret = nativeSigningKey(c.env)
	if (!secret) return nativeAuthUnavailable(c)
	const claims = typeof ticket === 'string' && ticket.length <= 4096 ? await verifyNativeToken(ticket, secret) : null
	if (!claims) return c.json({ error: 'Invalid or expired native revocation ticket' }, 401)
	await revokeNativeSession(c.env.SMOL_D1, claims.sid, claims.sub)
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
	if (!user || (user.keyId !== null && user.keyId !== keyId)) invalidProof()
	await verifyNativeAssertion(c.env, user, keyId, response, proof.challenge)
	return { ...proof, challengeId }
}

export default iosAuth
