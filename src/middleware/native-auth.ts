import type { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { sign, verify } from 'hono/jwt'
import type { HonoEnv, Variables } from '../types'

export const NATIVE_AUDIENCE = 'smol-ios'
export const NATIVE_ISSUER = 'https://api.smol.xyz'
export const NATIVE_SESSION_SECONDS = 30 * 24 * 60 * 60
export const NATIVE_SESSION_RENEW_WINDOW_SECONDS = 7 * 24 * 60 * 60

export function nativeSigningKey(env: Env) {
	const secret = env.NATIVE_JWT_SECRET?.trim()
	if (secret && secret !== env.SECRET?.trim() && secret !== env.ADMIN_SECRET?.trim()) return secret
}

export function nativeAuthUnavailable(c: Context<HonoEnv>) {
	return c.json({ error: 'Native sign-in unavailable', code: 'NATIVE_AUTH_UNAVAILABLE' }, 503)
}

export async function signNativeToken(
	params: { sub: string; sid: string },
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000),
) {
	const exp = nowSeconds + NATIVE_SESSION_SECONDS
	const expiresAt = new Date(exp * 1000).toISOString()
	const token = await sign(
		{ aud: NATIVE_AUDIENCE, iss: NATIVE_ISSUER, sub: params.sub, sid: params.sid, iat: nowSeconds, exp },
		secret,
		'HS256',
	)
	return { token, iat: nowSeconds, exp, expiresAt }
}

/**
 * True only inside the trailing 7-day renewal window (on either the presented JWT or the D1 row).
 * Outside the window, `POST /v1/ios/auth/refresh` performs zero D1 writes.
 */
export function shouldRenewNativeSession(
	claimsExp: number,
	sessionExpiresAt: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
	const tokenRemaining = claimsExp - nowSeconds
	const rowExpMs = Date.parse(sessionExpiresAt)
	const rowRemaining = Number.isFinite(rowExpMs) ? Math.floor(rowExpMs / 1000) - nowSeconds : tokenRemaining
	return Math.min(tokenRemaining, rowRemaining) < NATIVE_SESSION_RENEW_WINDOW_SECONDS
}

export async function verifyNativeToken(token: string, secret: string) {
	const claims = await verify(token, secret, 'HS256').catch(() => null)
	if (!claims || claims.aud !== NATIVE_AUDIENCE || claims.iss !== NATIVE_ISSUER
		|| typeof claims.sid !== 'string' || typeof claims.sub !== 'string' || typeof claims.exp !== 'number') return null
	return { sid: claims.sid, sub: claims.sub, exp: claims.exp }
}

export async function requireNativeAuth(c: Context<HonoEnv>, next: Next) {
	const unauthorized = () => c.json({ error: 'Invalid or missing native session' }, 401)
	const token = /^Bearer\s+(\S+)$/i.exec(c.req.header('Authorization')?.trim() ?? '')?.[1]
	const secret = nativeSigningKey(c.env)
	if (!token) return unauthorized()
	if (!secret) return nativeAuthUnavailable(c)
	const claims = await verifyNativeToken(token, secret)
	if (!claims) return unauthorized()

	const session = await c.env.SMOL_D1.prepare(`
		SELECT ns.sid, ns.address, ns.key_id AS keyId,
			COALESCE(NULLIF(TRIM(u.Username), ''), ns.username) AS username,
			ns.expires_at AS expiresAt
		FROM NativeSessions ns
		LEFT JOIN AccountStatus a ON a.address = ns.address
		LEFT JOIN Users u ON u."Address" = ns.address
		WHERE ns.sid = ? AND ns.address = ? AND ns.revoked_at IS NULL AND ns.expires_at > ?
			AND (a.address IS NULL OR a.status = 'active')
	`).bind(claims.sid, claims.sub, new Date().toISOString()).first<NonNullable<Variables['nativeSession']>>()
	if (!session) return unauthorized()

	c.set('nativeSession', session)
	c.set('jwtPayload', { sub: session.address, key: session.keyId, usr: session.username, exp: claims.exp })
	return next()
}

export async function optionalNativeAuth(c: Context<HonoEnv>, next: Next) {
	if (c.req.header('Authorization') === undefined) return next()
	return requireNativeAuth(c, next)
}

export function nativeSession(c: Context<HonoEnv>) {
	const session = c.get('nativeSession')
	if (!session) throw new HTTPException(401, { message: 'Native session required' })
	return session
}
