import { Context, Next } from 'hono'
import { verify } from 'hono/jwt'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv, JWTPayload } from '../types'
import { assertActiveAccount } from '../utils/account-status'

export async function verifyWebJwt(token: string, secret: string): Promise<JWTPayload | null> {
	try {
		const payload = await verify(token, secret, 'HS256')
		// Web tokens carry no `aud` claim at all. Reject native, foreign, null, or array audiences.
		if ('aud' in payload && payload.aud !== undefined) return null
		if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null
		if (typeof payload.key !== 'string' || !payload.key.trim()) return null
		if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null
		if (payload.exp <= Math.floor(Date.now() / 1000)) return null
		return payload as unknown as JWTPayload
	} catch {
		return null
	}
}

async function verifyJwtOrThrow(token: string, secret: string) {
	const payload = await verifyWebJwt(token, secret)
	if (!payload) throw new HTTPException(401, { message: 'Invalid token' })
	return payload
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
 * Throws 401 if no valid user JWT is found
 */
export async function parseAuth(c: Context<HonoEnv, string>, next: Next) {
	const authHeader = c.req.header('Authorization')

	if (authHeader) {
		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
		const token = match?.[1]?.trim()

		if (token) {
			c.set('jwtPayload', await verifyJwtOrThrow(token, c.env.SECRET))
		} else {
			throw new HTTPException(401, { message: 'Invalid "Authorization" header' })
		}
	} else {
		const token = getCookie(c, 'smol_token')

		if (token) {
			c.set('jwtPayload', await verifyJwtOrThrow(token, c.env.SECRET))
		} else {
			throw new HTTPException(401, { message: 'Invalid "Cookie" token' })
		}
	}

	const sub = c.get('jwtPayload')?.sub
	if (sub) await assertActiveAccount(c.env.SMOL_D1, sub)
	return next()
}

/**
 * Optional authentication middleware
 * Sets jwtPayload if token present but does not throw on missing/invalid tokens
 */
export async function optionalAuth(c: Context<HonoEnv, string>, next: Next) {
	const authHeader = c.req.header('Authorization')
	// Same scheme parsing as parseAuth: case-insensitive `Bearer`, any whitespace.
	const token = authHeader
		? /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1]?.trim()
		: getCookie(c, 'smol_token')

	if (token) {
		try {
			const payload = await verifyJwtOrThrow(token, c.env.SECRET)
			if (typeof payload.sub === 'string' && payload.sub) {
				await assertActiveAccount(c.env.SMOL_D1, payload.sub)
				c.set('jwtPayload', payload)
			}
		} catch (error) {
			if (!(error instanceof HTTPException)) throw error
		}
	}

	return next()
}
