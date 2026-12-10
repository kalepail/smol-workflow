import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { serialize } from 'hono/utils/cookie'
import { HTTPException } from 'hono/http-exception'
import { sign } from 'hono/jwt'
import type { HonoEnv, JWTPayload } from '../types'

export type WebJWTPayload = JWTPayload & { sid: string }

export const WEB_SESSION_COOKIE_NAME = 'smol_token'
export const WEB_SESSION_SECONDS = 30 * 24 * 60 * 60
export const WEB_SESSION_RENEW_WINDOW_SECONDS = 7 * 24 * 60 * 60

export const WEB_SESSION_COOKIE_OPTIONS = {
	path: '/',
	httpOnly: true,
	secure: true,
	sameSite: 'Lax' as const,
	domain: '.smol.xyz',
}

export async function signWebSessionToken(
	params: { sid: string; sub: string; key: string; usr?: string | null },
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000),
) {
	const exp = nowSeconds + WEB_SESSION_SECONDS
	const payload: Record<string, unknown> = {
		iat: nowSeconds,
		sid: params.sid,
		sub: params.sub,
		key: params.key,
		exp,
	}
	if (typeof params.usr === 'string' && params.usr) {
		payload.usr = params.usr
	}
	const token = await sign(payload, secret, 'HS256')
	return { token, iat: nowSeconds, exp, expiresAt: new Date(exp * 1000).toISOString() }
}

export async function createWebSession(
	db: D1Database,
	params: { address: string; keyId: string; username?: string | null },
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000),
) {
	const sid = crypto.randomUUID()
	const signed = await signWebSessionToken(
		{ sid, sub: params.address, key: params.keyId, usr: params.username },
		secret,
		nowSeconds,
	)
	const createdAt = new Date(nowSeconds * 1000).toISOString()
	const inserted = await db.prepare(`
		INSERT INTO WebSessions (sid, address, key_id, created_at, expires_at)
		SELECT ?1, ?2, ?3, ?4, ?5
		WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?2 AND status <> 'active')
	`).bind(sid, params.address, params.keyId, createdAt, signed.expiresAt).run()
	if (inserted.meta.changes !== 1) {
		throw new HTTPException(403, { message: 'Account unavailable' })
	}
	return { sid, ...signed }
}

export async function revokeWebSession(db: D1Database, sid: string, address: string, nowMs = Date.now()) {
	await db.prepare(`
		UPDATE WebSessions SET revoked_at = ?1
		WHERE sid = ?2 AND address = ?3 AND revoked_at IS NULL
	`).bind(new Date(nowMs).toISOString(), sid, address).run()
}

export type WebSessionCheckResult =
	| { ok: true; expiresAt: string }
	| { ok: false; reason: 'invalid_session' | 'account_unavailable' }

export async function verifyWebSessionInD1(
	db: D1Database,
	payload: WebJWTPayload,
	nowMs = Date.now(),
): Promise<WebSessionCheckResult> {
	const row = await db.prepare(`
		SELECT ws.key_id AS keyId, ws.expires_at AS expiresAt, ws.revoked_at AS revokedAt,
			COALESCE(a.status, 'active') AS accountStatus
		FROM WebSessions ws
		LEFT JOIN AccountStatus a ON a.address = ws.address
		WHERE ws.sid = ?1 AND ws.address = ?2
	`).bind(payload.sid, payload.sub).first<{
		keyId: string
		expiresAt: string
		revokedAt: string | null
		accountStatus: string
	}>()

	if (!row) return { ok: false, reason: 'invalid_session' }
	if (row.accountStatus !== 'active') return { ok: false, reason: 'account_unavailable' }
	if (row.revokedAt !== null || row.expiresAt <= new Date(nowMs).toISOString() || row.keyId !== payload.key) {
		return { ok: false, reason: 'invalid_session' }
	}
	return { ok: true, expiresAt: row.expiresAt }
}

/**
 * True only inside the trailing 7-day renewal window (on either the presented JWT or the D1 row).
 * Requests outside the window never touch D1 for writes or re-issue the cookie.
 */
export function shouldRenewWebSession(
	payload: Pick<JWTPayload, 'exp'>,
	sessionExpiresAt: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
	const tokenRemaining = payload.exp - nowSeconds
	const rowExpMs = Date.parse(sessionExpiresAt)
	const rowRemaining = Number.isFinite(rowExpMs) ? Math.floor(rowExpMs / 1000) - nowSeconds : tokenRemaining
	return Math.min(tokenRemaining, rowRemaining) < WEB_SESSION_RENEW_WINDOW_SECONDS
}

/**
 * Extend the existing `WebSessions` row in place to 30 days from now, atomically guarded against
 * revocation, expiry, and account deletion/suspension. Reusing `sid` avoids invalidating parallel
 * browser or SSR requests while still letting sign-out or account deletion revoke every copy at once.
 */
export async function renewWebSession(
	db: D1Database,
	payload: WebJWTPayload,
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string | null> {
	const signed = await signWebSessionToken(
		{ sid: payload.sid, sub: payload.sub, key: payload.key, usr: payload.usr },
		secret,
		nowSeconds,
	)
	const nowIso = new Date(nowSeconds * 1000).toISOString()
	const updated = await db.prepare(`
		UPDATE WebSessions
		SET expires_at = ?1
		WHERE sid = ?2 AND address = ?3 AND key_id = ?4 AND revoked_at IS NULL AND expires_at > ?5
			AND NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?3 AND status <> 'active')
	`).bind(signed.expiresAt, payload.sid, payload.sub, payload.key, nowIso).run()
	if (updated.meta.changes !== 1) return null
	return signed.token
}

export function setWebSessionCookie(c: Context<HonoEnv>, token: string) {
	setCookie(c, WEB_SESSION_COOKIE_NAME, token, {
		...WEB_SESSION_COOKIE_OPTIONS,
		maxAge: WEB_SESSION_SECONDS,
	})
}

export function clearWebSessionCookie(c: Context<HonoEnv>) {
	setCookie(c, WEB_SESSION_COOKIE_NAME, 'noop', {
		...WEB_SESSION_COOKIE_OPTIONS,
		maxAge: 0,
	})
}

/**
 * Attach a renewed `Set-Cookie` onto an already-built `c.res` (after `await next()`), guaranteeing
 * the response is never stored in a shared cache.
 */
export function attachRenewedWebSessionCookie(c: Context<HonoEnv>, token: string) {
	if (!c.res) return
	const cookie = serialize(WEB_SESSION_COOKIE_NAME, token, {
		...WEB_SESSION_COOKIE_OPTIONS,
		maxAge: WEB_SESSION_SECONDS,
	})
	const apply = (headers: Headers) => {
		headers.append('Set-Cookie', cookie)
		const cc = headers.get('Cache-Control') ?? ''
		if (!cc || /\bpublic\b/i.test(cc)) {
			headers.set('Cache-Control', 'private, no-store')
		}
		headers.set('CDN-Cache-Control', 'no-store')
	}
	try {
		apply(c.res.headers)
	} catch {
		const headers = new Headers(c.res.headers)
		apply(headers)
		const updated = new Response(c.res.body, {
			status: c.res.status,
			statusText: c.res.statusText,
			headers,
		})
		c.res = undefined
		c.res = updated
	}
}
