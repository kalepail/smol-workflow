import { type Context, Hono, type Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { sign } from 'hono/jwt'
import { getCookie, setCookie } from 'hono/cookie'
import { StrKey } from '@stellar/stellar-sdk/base'
import type { HonoEnv } from '../types'
import { parseAuth, verifyWebJwt } from '../middleware/auth'
import { updateUsername } from './account'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import {
	assertContractUndeployed,
	derivePasskeyKitContractId,
	normalizeBase64UrlId,
	verifyRegistration,
	verifyAuthentication,
	type Protocol,
} from '../passkey'
import { bytesEqual } from '../utils/bytes'
import { AUTH_ORIGIN, issueAuthChallenge, prepareAuthChallenge } from '../utils/auth-challenges'
import { parseExtraSmolOrigins } from '../utils/cors'
import { assertActiveAccount } from '../utils/account-status'
import { privateNoStore, readJsonBody } from '../utils/http'
import { verifyStoredPasskey } from '../utils/stored-passkey'
import { displayUsername, parseUsername, USERNAME_HELP_MESSAGE } from '../utils/username'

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

auth.post('/auth/challenge', enforceAuthNoStore, async (c) => {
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
auth.patch('/account/username', privateNoStore, parseAuth, updateUsername)

auth.get('/session', async (c) => {
	const authHeader = c.req.header('Authorization')
	const token = authHeader
		? /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1]?.trim()
		: getCookie(c, 'smol_token')
	const payload = token ? await verifyWebJwt(token, c.env.SECRET) : null
	const contractId = payload?.sub && StrKey.isValidContract(payload.sub) ? payload.sub : null
	const keyId = payload?.key ?? null

	if (contractId && keyId) {
		let row: { username: string | null } | null
		try {
			row = await c.env.SMOL_D1.prepare(`
				SELECT (SELECT NULLIF(TRIM(Username), '') FROM Users WHERE "Address" = ?1) AS username
				WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status <> 'active')
			`).bind(contractId).first<{ username: string | null }>()
		} catch {
			return c.json({ error: 'Session temporarily unavailable' }, 503)
		}
		if (row) {
			return c.json({
				authenticated: true,
				contractId,
				keyId,
				username: displayUsername(row.username),
			})
		}
	}

	// Self-heal stale/expired/post-secret-rotation/deleted-account cookies on first verified check.
	if (getCookie(c, 'smol_token')) {
		setCookie(c, 'smol_token', 'noop', {
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'Lax',
			maxAge: 0,
			domain: '.smol.xyz',
		})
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
	const allowedBoundOrigins = [AUTH_ORIGIN, ...extraSmolOrigins]
	async function prepareLoginChallenge(purpose: 'signup' | 'signin', subject: string) {
		const proof = await prepareAuthChallenge(env.SMOL_D1, response, { purpose, channel: 'web', subject }, {
			challengeId: body.challengeId,
			allowLegacy: env.LOGIN_CHALLENGE_MODE !== 'enforce',
		})
		const originAllowed = allowedBoundOrigins.some(
			(allowed) => host === allowed || host?.startsWith(allowed + '/'),
		)
		if (proof.bound && !originAllowed) {
			throw new HTTPException(400, { message: 'Passkey origin does not match this domain' })
		}
		return proof
	}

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
				if (!proof.bound || !canonical || canonical !== user.Key_Id || derivePasskeyKitContractId(canonical) !== contractId) {
					throw new HTTPException(400, { message: 'A bound challenge for the original passkey is required' })
				}
				await verifyStoredPasskey(canonical, user.Passkey_Public_Key, response, proof.challenge, allowedBoundOrigins)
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

	const payload: Record<string, unknown> = {
		iat: Math.floor(Date.now() / 1000),
		sub: verifiedContractId,
		key: verifiedKeyId,
		exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30, // Token expires in 30 days
	}
	if (typeof username === 'string' && username) {
		payload.usr = username
	}
	const token = await sign(payload, env.SECRET)

	setCookie(c, 'smol_token', token, {
		path: '/',
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		maxAge: 60 * 60 * 24 * 30,
		domain: '.smol.xyz',
	})

	c.header('Cache-Control', 'no-store')
	return c.json({
		ok: true,
		contractId: verifiedContractId,
		keyId: verifiedKeyId,
		username: typeof username === 'string' ? username : null,
	})
})

auth.post('/logout', async (c) => {
	setCookie(c, 'smol_token', 'noop', {
		path: '/',
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		maxAge: 0,
		domain: '.smol.xyz',
	})

	c.header('Cache-Control', 'no-store')
	return c.body(null, 204)
})

export default auth
