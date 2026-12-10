import { type Context, Hono, type Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { getCookie } from 'hono/cookie'
import { StrKey } from '@stellar/stellar-sdk/base'
import type { HonoEnv } from '../types'
import { extractWebToken, parseAuth, verifyWebJwt } from '../middleware/auth'
import { updateUsername } from './account'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import {
	assertContractUndeployed,
	derivePasskeyKitContractId,
	normalizeBase64UrlId,
	resolvePasskeyVerificationTarget,
	verifyRegistration,
	verifyAuthentication,
	type Protocol,
} from '../passkey'
import { bytesEqual } from '../utils/bytes'
import { issueAuthChallenge, limitChallengeIssuance, prepareAuthChallenge } from '../utils/auth-challenges'
import { limitUsernameChange } from '../utils/rate-limit'
import { parseExtraSmolOrigins } from '../utils/cors'
import { assertActiveAccount } from '../utils/account-status'
import { privateNoStore, readJsonBody } from '../utils/http'
import { verifyStoredPasskey } from '../utils/stored-passkey'
import { displayUsername, parseUsername, USERNAME_HELP_MESSAGE } from '../utils/username'
import {
	clearWebSessionCookie,
	createWebSession,
	renewWebSession,
	revokeWebSession,
	setWebSessionCookie,
	shouldRenewWebSession,
	WEB_SESSION_COOKIE_NAME,
} from '../utils/web-sessions'

const auth = new Hono<HonoEnv>()

function withNoStore(response: Response, cacheControl = 'no-store', addVary = false): Response {
	const headers = new Headers(response.headers)
	headers.set('Cache-Control', cacheControl)
	headers.set('CDN-Cache-Control', 'no-store')
	if (addVary) headers.set('Vary', 'Cookie, Authorization')
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

async function enforceAuthNoStore(c: Context<HonoEnv, string>, next: Next) {
	const isSession = c.req.path === '/session'
	const cacheControl = isSession ? 'private, no-store' : 'no-store'
	try {
		await next()
	} catch (err) {
		if (err instanceof HTTPException) {
			c.res = withNoStore(err.getResponse(), cacheControl, isSession)
			return
		}
		if (isSession) {
			c.res = withNoStore(
				Response.json({ error: 'Session temporarily unavailable' }, { status: 503 }),
				cacheControl,
				true,
			)
			return
		}
		throw err
	}

	if (c.res) {
		c.res = withNoStore(c.res, cacheControl, isSession)
	}
}

auth.post('/auth/challenge', enforceAuthNoStore, limitChallengeIssuance, async (c) => {
	const { purpose, subject } = await readJsonBody(c)
	if (purpose !== 'signin' && purpose !== 'signup') {
		throw new HTTPException(400, { message: 'Invalid passkey challenge purpose' })
	}
	if (subject !== undefined && (typeof subject !== 'string' || !StrKey.isValidContract(subject))) {
		throw new HTTPException(400, { message: 'Invalid challenge subject' })
	}
	return c.json(await issueAuthChallenge(c.env.SMOL_D1, { purpose, channel: 'web', subject }))
})

auth.use('/login', enforceAuthNoStore)
auth.use('/logout', enforceAuthNoStore)
auth.use('/session', enforceAuthNoStore)
auth.patch('/account/username', privateNoStore, parseAuth, limitUsernameChange, updateUsername)

auth.get('/session', async (c) => {
	const extracted = extractWebToken(c)
	const payload = extracted ? await verifyWebJwt(extracted.token, c.env.SECRET) : null
	const contractId = payload?.sub && StrKey.isValidContract(payload.sub) ? payload.sub : null
	const keyId = payload?.key ?? null

	if (payload && contractId && keyId) {
		let row: {
			username: string | null
			keyId: string
			expiresAt: string
			revokedAt: string | null
			accountStatus: string
		} | null
		try {
			row = await c.env.SMOL_D1.prepare(`
				SELECT
					(SELECT NULLIF(TRIM(Username), '') FROM Users WHERE "Address" = ?1) AS username,
					ws.key_id AS keyId,
					ws.expires_at AS expiresAt,
					ws.revoked_at AS revokedAt,
					COALESCE(a.status, 'active') AS accountStatus
				FROM WebSessions ws
				LEFT JOIN AccountStatus a ON a.address = ws.address
				WHERE ws.sid = ?2 AND ws.address = ?1
			`).bind(contractId, payload.sid).first()
		} catch {
			return c.json({ error: 'Session temporarily unavailable' }, 503)
		}
		const nowMs = Date.now()
		const nowIso = new Date(nowMs).toISOString()
		if (
			row
			&& row.accountStatus === 'active'
			&& row.revokedAt === null
			&& row.expiresAt > nowIso
			&& row.keyId === keyId
		) {
			const nowSeconds = Math.floor(nowMs / 1000)
			if (extracted?.source === 'cookie' && shouldRenewWebSession(payload, row.expiresAt, nowSeconds)) {
				const renewed = await renewWebSession(c.env.SMOL_D1, payload, c.env.SECRET, nowSeconds).catch((err) => {
					console.warn('Web session renewal failed:', err instanceof Error ? err.name : 'UnknownError')
					return null
				})
				if (renewed) setWebSessionCookie(c, renewed)
			}
			return c.json({
				authenticated: true,
				contractId,
				keyId,
				username: displayUsername(row.username),
			})
		}
	}

	// Self-heal stale/expired/revoked/post-secret-rotation/deleted-account cookies on first verified check.
	if (getCookie(c, WEB_SESSION_COOKIE_NAME)) {
		clearWebSessionCookie(c)
	}
	return c.json({ authenticated: false, contractId: null, keyId: null, username: null })
})

function isResponseLike(value: unknown): value is RegistrationResponseJSON | AuthenticationResponseJSON {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

auth.post('/login', async (c) => {
	const { env, req } = c
	let parsedBody: unknown
	try {
		parsedBody = await req.json()
	} catch {
		throw new HTTPException(400, { message: 'Invalid JSON body' })
	}
	if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
		throw new HTTPException(400, { message: 'Invalid JSON body' })
	}
	const body = parsedBody as Record<string, unknown>

	const host = req.header('origin') ?? req.header('referer')
	const { type, keyId, contractId, response, network, protocol } = body as {
		type?: unknown
		keyId?: unknown
		contractId?: unknown
		response?: unknown
		network?: unknown
		protocol?: Protocol
	}

	let { username } = body as { username?: unknown }

	if (!host) {
		throw new HTTPException(400, { message: 'Missing origin and referer' })
	}

	if (network !== undefined && network !== 'mainnet') {
		throw new HTTPException(400, { message: 'Only mainnet login is supported' })
	}

	const allowLocalhost = env.ALLOW_LOCALHOST_ORIGINS === 'true'
	const extraSmolOrigins = parseExtraSmolOrigins(env.EXTRA_CORS_ORIGINS)
	// One origin policy for every passkey check on this request. Rejects any other origin with a 400.
	const target = resolvePasskeyVerificationTarget(host, { allowLocalhost, extraOrigins: extraSmolOrigins })
	const prepareLoginChallenge = (purpose: 'signup' | 'signin', subject: string) =>
		prepareAuthChallenge(env.SMOL_D1, response, { purpose, channel: 'web', subject }, { challengeId: body.challengeId })

	let verifiedKeyId: string
	let verifiedContractId: string

	switch (type) {
		case 'create': {
			if (
				typeof keyId !== 'string'
				|| !keyId
				|| typeof contractId !== 'string'
				|| !contractId
				|| !StrKey.isValidContract(contractId)
				|| !isResponseLike(response)
			) {
				throw new HTTPException(400, { message: 'Missing or invalid registration fields' })
			}
			const parsedUsername = parseUsername(username)
			if (!parsedUsername.ok) {
				throw new HTTPException(400, { message: USERNAME_HELP_MESSAGE })
			}
			username = parsedUsername.username

			const normalizedKeyId = normalizeBase64UrlId(keyId)
			const normalizedResponseId = normalizeBase64UrlId(response.id)
			if (!normalizedKeyId || !normalizedResponseId || !bytesEqual(normalizedKeyId.buffer, normalizedResponseId.buffer)) {
				throw new HTTPException(400, { message: 'Passkey credential ID mismatch' })
			}

			const expectedContractId = derivePasskeyKitContractId(normalizedKeyId.buffer)
			if (contractId !== expectedContractId) {
				throw new HTTPException(403, { message: 'Contract ID does not match passkey credential' })
			}

			const proof = await prepareLoginChallenge('signup', contractId)
			await verifyRegistration(host, response as RegistrationResponseJSON, {
				allowLocalhost,
				extraOrigins: extraSmolOrigins,
				expectedKeyId: normalizedKeyId.canonical,
				expectedChallenge: proof.challenge,
			})

			await proof.consume()
			await assertActiveAccount(env.SMOL_D1, contractId)

			const existingUser = await env.SMOL_D1.prepare(`SELECT 1 FROM Users WHERE "Address" = ?1 LIMIT 1`)
				.bind(contractId)
				.first()
			if (existingUser) {
				throw new HTTPException(409, { message: 'Account already exists; please sign in instead' })
			}

			await assertContractUndeployed(contractId, env.KALE_WORKER)

			try {
				const inserted = await env.SMOL_D1.prepare(`
					INSERT INTO Users ("Address", Username)
					SELECT ?1, ?2
					WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status <> 'active')
				`)
					.bind(contractId, username)
					.run()
				if (inserted.meta.changes === 0) {
					throw new HTTPException(403, { message: 'Account unavailable' })
				}
			} catch (err) {
				if (err instanceof HTTPException) throw err
				const message = err instanceof Error ? err.message : String(err)
				if (/UNIQUE constraint failed/i.test(message)) {
					throw new HTTPException(409, { message: 'Account already exists; please sign in instead' })
				}
				throw err
			}

			verifiedKeyId = keyId
			verifiedContractId = contractId
			break
		}
		case 'connect': {
			if (
				typeof keyId !== 'string'
				|| !keyId
				|| typeof contractId !== 'string'
				|| !contractId
				|| !StrKey.isValidContract(contractId)
				|| !isResponseLike(response)
			) {
				throw new HTTPException(400, { message: 'Missing required login fields' })
			}
			const proof = await prepareLoginChallenge('signin', contractId)
			const user = await env.SMOL_D1.prepare('SELECT Username, Key_Id, Passkey_Public_Key FROM Users WHERE Address = ?')
				.bind(contractId).first<{ Username: string; Key_Id: string | null; Passkey_Public_Key: string | null }>()
			if (user?.Passkey_Public_Key) {
				const canonical = normalizeBase64UrlId(keyId)?.canonical
				if (!canonical || canonical !== user.Key_Id || derivePasskeyKitContractId(canonical) !== contractId) {
					throw new HTTPException(400, { message: 'Sign in with the passkey that created this account' })
				}
				await verifyStoredPasskey(canonical, user.Passkey_Public_Key, response, proof.challenge,
					[target.expectedOrigin], target.expectedRPID)
				verifiedKeyId = canonical
			} else {
				await verifyAuthentication(
					host, keyId, contractId, response as AuthenticationResponseJSON, env.RPC_URL, protocol, env.KALE_WORKER,
					{ allowLocalhost, extraOrigins: extraSmolOrigins, expectedChallenge: proof.challenge },
				)
				verifiedKeyId = keyId
			}
			await proof.consume()
			await assertActiveAccount(env.SMOL_D1, contractId)
			username = displayUsername(user?.Username)
			verifiedContractId = contractId
			break
		}
		default:
			throw new HTTPException(400, { message: 'Invalid type' })
	}

	const session = await createWebSession(env.SMOL_D1, {
		address: verifiedContractId,
		keyId: verifiedKeyId,
		username: typeof username === 'string' && username ? username : null,
	}, env.SECRET)

	setWebSessionCookie(c, session.token)

	c.header('Cache-Control', 'no-store')
	return c.json({
		ok: true,
		contractId: verifiedContractId,
		keyId: verifiedKeyId,
		username: typeof username === 'string' ? username : null,
	})
})

auth.post('/logout', async (c) => {
	const extracted = extractWebToken(c)
	if (extracted) {
		const payload = await verifyWebJwt(extracted.token, c.env.SECRET)
		if (payload) {
			await revokeWebSession(c.env.SMOL_D1, payload.sid, payload.sub)
		}
	}
	clearWebSessionCookie(c)

	c.header('Cache-Control', 'no-store')
	return c.body(null, 204)
})

export default auth
