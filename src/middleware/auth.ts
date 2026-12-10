import { Context, Next } from 'hono'
import { verify } from 'hono/jwt'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import {
	attachRenewedWebSessionCookie,
	renewWebSession,
	shouldRenewWebSession,
	verifyWebSessionInD1,
	WEB_SESSION_COOKIE_NAME,
	type WebJWTPayload,
} from '../utils/web-sessions'

export async function verifyWebJwt(token: string, secret: string): Promise<WebJWTPayload | null> {
	try {
		const payload = await verify(token, secret, 'HS256')
		// Web tokens carry no `aud` claim at all. Reject native, foreign, null, or array audiences.
		if ('aud' in payload && payload.aud !== undefined) return null
		if (typeof payload.sid !== 'string' || !payload.sid.trim()) return null
		if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null
		if (typeof payload.key !== 'string' || !payload.key.trim()) return null
		if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null
		if (payload.exp <= Math.floor(Date.now() / 1000)) return null
		return payload as unknown as WebJWTPayload
	} catch {
		return null
	}
}

async function verifyJwtOrThrow(token: string, secret: string): Promise<WebJWTPayload> {
	const payload = await verifyWebJwt(token, secret)
	if (!payload) throw new HTTPException(401, { message: 'Invalid token' })
	return payload
}

export function extractWebToken(c: Context<HonoEnv>): { token: string; source: 'bearer' | 'cookie' } | null {
	const authHeader = c.req.header('Authorization')
	if (authHeader !== undefined) {
		const token = /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1]?.trim()
		return token ? { token, source: 'bearer' } : null
	}
	const cookie = getCookie(c, WEB_SESSION_COOKIE_NAME)
	return cookie ? { token: cookie, source: 'cookie' } : null
}

async function maybeRenewCookieSession(
	c: Context<HonoEnv>,
	payload: WebJWTPayload,
	expiresAt: string,
): Promise<void> {
	if (!c.res || c.res.status === 401 || c.res.status === 403) return
	const nowSeconds = Math.floor(Date.now() / 1000)
	if (!shouldRenewWebSession(payload, expiresAt, nowSeconds)) return
	try {
		const renewed = await renewWebSession(c.env.SMOL_D1, payload, c.env.SECRET, nowSeconds)
		if (renewed) attachRenewedWebSessionCookie(c, renewed)
	} catch (error) {
		console.warn('Web session renewal failed:', error instanceof Error ? error.name : 'UnknownError')
	}
}

function extractAdminSecret(c: Context<HonoEnv>): string | null {
	const headerSecret = c.req.header('x-admin-secret')
	if (headerSecret && headerSecret.trim().length > 0) {
		return headerSecret.trim()
	}

	const authHeader = c.req.header('Authorization')
	if (authHeader) {
		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
		if (match && match[1].trim().length > 0) {
			return match[1].trim()
		}
	}

	return null
}

async function timingSafeSecretEqual(provided: string, expected: string): Promise<boolean> {
	const encoder = new TextEncoder()
	const [providedDigest, expectedDigest] = await Promise.all([
		crypto.subtle.digest('SHA-256', encoder.encode(provided)),
		crypto.subtle.digest('SHA-256', encoder.encode(expected)),
	])

	const subtle = crypto.subtle as SubtleCrypto & {
		timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean
	}
	if (typeof subtle.timingSafeEqual === 'function') {
		return subtle.timingSafeEqual(providedDigest, expectedDigest)
	}

	// Constant-time fallback for non-Workers test runtimes (e.g. Node)
	const a = new Uint8Array(providedDigest)
	const b = new Uint8Array(expectedDigest)
	let diff = 0
	for (let i = 0; i < a.length; i += 1) {
		diff |= a[i] ^ b[i]
	}
	return diff === 0
}

/**
 * Required admin authentication middleware.
 * Fails closed with 404 when ADMIN_SECRET is unset, blank, or identical to the JWT signing SECRET.
 * Validates x-admin-secret or Authorization: Bearer <token> against ADMIN_SECRET
 * using SHA-256 + timing-safe comparison. Never accepts the JWT signing SECRET.
 */
export async function requireAdmin(c: Context<HonoEnv, string>, next: Next) {
	const expectedSecret = c.env.ADMIN_SECRET?.trim()
	if (!expectedSecret) {
		throw new HTTPException(404, { message: 'Not Found' })
	}

	const signingSecret = c.env.SECRET?.trim()
	if ((signingSecret && await timingSafeSecretEqual(expectedSecret, signingSecret))
		|| (c.env.NATIVE_JWT_SECRET && await timingSafeSecretEqual(expectedSecret, c.env.NATIVE_JWT_SECRET.trim()))) {
		throw new HTTPException(404, { message: 'Not Found' })
	}

	const providedSecret = extractAdminSecret(c)
	if (!providedSecret || !(await timingSafeSecretEqual(providedSecret, expectedSecret))) {
		throw new HTTPException(401, { message: 'Unauthorized' })
	}

	return next()
}

/**
 * Required authentication middleware
 * Throws 401 if no valid unrevoked web session is found, or 403 for inactive accounts.
 * Slides cookie sessions inside the trailing 7-day renewal window.
 */
export async function parseAuth(c: Context<HonoEnv, string>, next: Next) {
	const authHeader = c.req.header('Authorization')
	let token: string
	let source: 'bearer' | 'cookie'

	if (authHeader) {
		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
		const bearer = match?.[1]?.trim()
		if (!bearer) throw new HTTPException(401, { message: 'Invalid "Authorization" header' })
		token = bearer
		source = 'bearer'
	} else {
		const cookie = getCookie(c, WEB_SESSION_COOKIE_NAME)
		if (!cookie) throw new HTTPException(401, { message: 'Invalid "Cookie" token' })
		token = cookie
		source = 'cookie'
	}

	const payload = await verifyJwtOrThrow(token, c.env.SECRET)
	const session = await verifyWebSessionInD1(c.env.SMOL_D1, payload)
	if (!session.ok) {
		if (session.reason === 'account_unavailable') {
			throw new HTTPException(403, { message: 'Account unavailable' })
		}
		throw new HTTPException(401, { message: 'Invalid session' })
	}

	c.set('jwtPayload', payload)
	await next()
	if (source === 'cookie') {
		await maybeRenewCookieSession(c, payload, session.expiresAt)
	}
}

/**
 * Optional authentication middleware
 * Sets jwtPayload if a valid unrevoked web session is present; does not throw on missing/invalid tokens.
 * Slides cookie sessions inside the trailing 7-day renewal window.
 */
export async function optionalAuth(c: Context<HonoEnv, string>, next: Next) {
	const extracted = extractWebToken(c)
	let authenticated: { payload: WebJWTPayload; expiresAt: string } | null = null

	if (extracted) {
		try {
			const payload = await verifyWebJwt(extracted.token, c.env.SECRET)
			if (payload && typeof payload.sub === 'string' && payload.sub) {
				const session = await verifyWebSessionInD1(c.env.SMOL_D1, payload)
				if (session.ok) {
					c.set('jwtPayload', payload)
					authenticated = { payload, expiresAt: session.expiresAt }
				}
			}
		} catch (error) {
			if (!(error instanceof HTTPException)) throw error
		}
	}

	await next()
	if (authenticated && extracted?.source === 'cookie') {
		await maybeRenewCookieSession(c, authenticated.payload, authenticated.expiresAt)
	}
}
