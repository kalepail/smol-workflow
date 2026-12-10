import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { decode, sign } from 'hono/jwt'
import { StrKey } from '@stellar/stellar-sdk/base'
import {
	NATIVE_AUDIENCE,
	NATIVE_ISSUER,
	NATIVE_SESSION_RENEW_WINDOW_SECONDS,
	NATIVE_SESSION_SECONDS,
	verifyNativeToken,
} from '../src/middleware/native-auth'
import {
	createMockDoNamespace,
	createMockExecutionContext,
	createMockR2Bucket,
	createSqliteD1,
	installCloudflareStubs,
	openRateLimiter,
} from './helpers/harness'
import { createPasskeyFixture as passkey } from './helpers/passkeys'

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const SECRET = 'native-refresh-web-secret-32ch!'
const NATIVE_SECRET = 'native-refresh-ios-secret-32ch!'
const OWNER = StrKey.encodeContract(Buffer.alloc(32, 0x42))

let worker: typeof import('../src/index')
let stubs: ReturnType<typeof installCloudflareStubs>

before(async () => {
	stubs = installCloudflareStubs()
	worker = await import('../src/index')
})
after(() => stubs.cleanup())

function setup(t: TestContext) {
	const db = new DatabaseSync(':memory:')
	db.exec(schema)
	t.after(() => db.close())
	const { d1, hooks, stats } = createSqliteD1(db)
	const bucket = createMockR2Bucket()
	const durable = createMockDoNamespace(bucket.bucket)
	const env = {
		SMOL_D1: d1,
		SMOL_KV: {
			get: async () => null,
			put: async () => {},
			delete: async () => {},
		},
		SMOL_BUCKET: bucket.bucket,
		DURABLE_OBJECT: durable.namespace,
		RATE_LIMITER: openRateLimiter,
		NATIVE_API_ENABLED: 'true',
		SECRET,
		NATIVE_JWT_SECRET: NATIVE_SECRET,
		KALE_WORKER: { readEntries: async () => ({ latestLedger: 1000, archiveAware: true, entries: [] }) },
	} as unknown as Env

	const send = async (path: string, init: RequestInit = {}) => {
		const ctx = createMockExecutionContext()
		const res = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, init), env, ctx.ctx)
		await ctx.flush()
		return res
	}

	async function seedNativeSession(opts: {
		address?: string
		username?: string
		sid?: string
		tokenTtlSeconds: number
		rowTtlSeconds?: number
		revokedAt?: string | null
	}) {
		const address = opts.address ?? OWNER
		const username = opts.username ?? 'NativeUser'
		const sid = opts.sid ?? crypto.randomUUID()
		const now = Math.floor(Date.now() / 1000)
		const tokenExp = now + opts.tokenTtlSeconds
		const rowExp = now + (opts.rowTtlSeconds ?? opts.tokenTtlSeconds)
		const createdAt = new Date((now - 60) * 1000).toISOString()
		const expiresAt = new Date(rowExp * 1000).toISOString()
		db.prepare('INSERT OR IGNORE INTO Users ("Address", Username, Key_Id) VALUES (?, ?, ?)').run(address, username, `key-${sid}`)
		db.prepare(`
			INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at, revoked_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(sid, address, `key-${sid}`, username, createdAt, expiresAt, opts.revokedAt ?? null)
		const token = await sign(
			{ aud: NATIVE_AUDIENCE, iss: NATIVE_ISSUER, sub: address, sid, iat: now - 60, exp: tokenExp },
			NATIVE_SECRET,
			'HS256',
		)
		return { sid, address, token, expiresAt, tokenExp }
	}

	return { db, d1, hooks, stats, env, send, seedNativeSession }
}

test('POST /v1/ios/auth/refresh performs zero D1 writes outside the 7-day window', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12, 0, 0) })

	// Exactly 7 days remaining -> outside the renewal window (< 7 days).
	const atBoundary = await h.seedNativeSession({ tokenTtlSeconds: NATIVE_SESSION_RENEW_WINDOW_SECONDS })
	h.stats.statements.length = 0

	const res = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${atBoundary.token}` },
	})
	assert.equal(res.status, 200)
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(res.headers.get('CDN-Cache-Control'), 'no-store')
	assert.deepEqual(await res.json(), { renewed: false, expiresAt: atBoundary.expiresAt })

	assert.equal(
		h.stats.statements.filter((sql) => /\b(UPDATE|INSERT|DELETE)\b/i.test(sql)).length,
		0,
		'must perform zero D1 writes when 7 days or more remain',
	)
	assert.equal(
		(h.db.prepare('SELECT expires_at FROM NativeSessions WHERE sid = ?').get(atBoundary.sid) as { expires_at: string }).expires_at,
		atBoundary.expiresAt,
	)

	// Fresh 30-day session -> also zero D1 writes.
	const fresh = await h.seedNativeSession({ tokenTtlSeconds: NATIVE_SESSION_SECONDS })
	h.stats.statements.length = 0
	const freshRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${fresh.token}` },
	})
	assert.equal(freshRes.status, 200)
	assert.equal(freshRes.headers.get('Cache-Control'), 'private, no-store')
	assert.deepEqual(await freshRes.json(), { renewed: false, expiresAt: fresh.expiresAt })
	assert.equal(h.stats.statements.filter((sql) => /\b(UPDATE|INSERT|DELETE)\b/i.test(sql)).length, 0)
})

test('POST /v1/ios/auth/refresh renews inside 7-day window in place, preserves sid, and both tokens behave per contract', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12, 0, 0) })

	const initial = await h.seedNativeSession({ tokenTtlSeconds: NATIVE_SESSION_RENEW_WINDOW_SECONDS - 1 })
	h.db.prepare(`
		INSERT INTO DevicePushTokens (id, address, device_token, session_id, created_at, updated_at)
		VALUES ('push-1', ?, 'apns-device-token', ?, ?, ?)
	`).run(initial.address, initial.sid, new Date().toISOString(), new Date().toISOString())

	const nowBefore = Math.floor(Date.now() / 1000)
	const res = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${initial.token}` },
	})
	assert.equal(res.status, 200)
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(res.headers.get('CDN-Cache-Control'), 'no-store')

	const body = await res.json() as { renewed: boolean; token: string; expiresAt: string }
	assert.equal(body.renewed, true)
	assert.equal(typeof body.token, 'string')
	assert.notEqual(body.token, initial.token)

	const expectedExp = nowBefore + NATIVE_SESSION_SECONDS
	const expectedIso = new Date(expectedExp * 1000).toISOString()
	assert.equal(body.expiresAt, expectedIso)

	// New token verifies via verifyNativeToken and preserves the exact same sid.
	const verified = await verifyNativeToken(body.token, NATIVE_SECRET)
	assert.deepEqual(verified, { sid: initial.sid, sub: initial.address, exp: expectedExp })
	const { payload } = decode(body.token)
	assert.equal(payload.aud, NATIVE_AUDIENCE)
	assert.equal(payload.iss, NATIVE_ISSUER)
	assert.equal(payload.sid, initial.sid)
	assert.equal(payload.sub, initial.address)
	assert.equal(payload.exp, expectedExp)

	// D1 NativeSessions row was updated in place (still one row, same sid, extended expires_at).
	const rows = h.db.prepare('SELECT sid, expires_at, revoked_at FROM NativeSessions WHERE address = ?').all(initial.address) as Array<{
		sid: string
		expires_at: string
		revoked_at: string | null
	}>
	assert.equal(rows.length, 1)
	assert.equal(rows[0].sid, initial.sid)
	assert.equal(rows[0].expires_at, expectedIso)
	assert.equal(rows[0].revoked_at, null)

	// Push token binding stays attached to the same sid.
	const pushRow = h.db.prepare('SELECT session_id FROM DevicePushTokens WHERE id = ?').get('push-1') as { session_id: string }
	assert.equal(pushRow.session_id, initial.sid)

	// New token works on authenticated native endpoints and subsequent refresh is a no-write no-op.
	const newSess = await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${body.token}` } })
	assert.equal(newSess.status, 200)
	assert.equal((await newSess.json() as { expiresAt: string }).expiresAt, expectedIso)
	assert.equal((await h.send('/v1/ios/likes', { headers: { Authorization: `Bearer ${body.token}` } })).status, 200)

	h.stats.statements.length = 0
	const secondRefresh = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${body.token}` },
	})
	assert.equal(secondRefresh.status, 200)
	assert.deepEqual(await secondRefresh.json(), { renewed: false, expiresAt: expectedIso })
	assert.equal(h.stats.statements.filter((sql) => /\b(UPDATE|INSERT|DELETE)\b/i.test(sql)).length, 0)

	// Old token keeps working until its own exp expires.
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${initial.token}` } })).status, 200)
	assert.equal((await h.send('/v1/ios/likes', { headers: { Authorization: `Bearer ${initial.token}` } })).status, 200)

	// If client missed the response and retries refresh with the still-expiring old token, it still gets a fresh 30-day token.
	t.mock.timers.tick(60_000)
	const retryWithOld = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${initial.token}` },
	})
	assert.equal(retryWithOld.status, 200)
	const retryBody = await retryWithOld.json() as { renewed: boolean; token: string; expiresAt: string }
	assert.equal(retryBody.renewed, true)
	assert.equal((await verifyNativeToken(retryBody.token, NATIVE_SECRET))?.sid, initial.sid)

	// Advance past old token's exp (7 days): old token stops working while the new token continues working.
	t.mock.timers.tick(NATIVE_SESSION_RENEW_WINDOW_SECONDS * 1000)
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${initial.token}` } })).status, 401)
	assert.equal((await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${initial.token}` },
	})).status, 401)
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${body.token}` } })).status, 200)

	// Revocation ticket with the renewed token revokes the shared sid and removes push tokens.
	const revoke = await h.send('/v1/ios/auth/revoke', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ticket: body.token }),
	})
	assert.equal(revoke.status, 204)
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${body.token}` } })).status, 401)
	assert.equal(h.db.prepare('SELECT id FROM DevicePushTokens WHERE id = ?').get('push-1'), undefined)

	// Revocation ticket carrying the OLD (still-unexpired) token also revokes the shared sid and invalidates the NEW token.
	const second = await h.seedNativeSession({ tokenTtlSeconds: NATIVE_SESSION_RENEW_WINDOW_SECONDS - 60 })
	const secondRenew = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${second.token}` },
	}).then((r) => r.json() as Promise<{ renewed: boolean; token: string }>)
	assert.equal(secondRenew.renewed, true)
	const revokeByOld = await h.send('/v1/ios/auth/revoke', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ticket: second.token }),
	})
	assert.equal(revokeByOld.status, 204)
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${secondRenew.token}` } })).status, 401)
	assert.equal((await h.send('/v1/ios/session', { headers: { Authorization: `Bearer ${second.token}` } })).status, 401)

	// Renewal also triggers when the D1 row is inside the 7-day window even if the token exp is further out.
	const rowExpiring = await h.seedNativeSession({
		tokenTtlSeconds: NATIVE_SESSION_SECONDS,
		rowTtlSeconds: NATIVE_SESSION_RENEW_WINDOW_SECONDS - 60,
	})
	const rowRenewRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${rowExpiring.token}` },
	})
	assert.equal(rowRenewRes.status, 200)
	const rowRenewBody = await rowRenewRes.json() as { renewed: boolean; token: string }
	assert.equal(rowRenewBody.renewed, true)
	assert.equal((await verifyNativeToken(rowRenewBody.token, NATIVE_SECRET))?.sid, rowExpiring.sid)
})

test('POST /v1/ios/auth/refresh refuses revoked sessions and concurrent mid-request revocation', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12, 0, 0) })

	// 1. Explicitly logged-out session.
	const loggedOut = await h.seedNativeSession({ tokenTtlSeconds: 3600 })
	assert.equal(
		(await h.send('/v1/ios/auth/logout', {
			method: 'POST',
			headers: { Authorization: `Bearer ${loggedOut.token}` },
		})).status,
		204,
	)

	h.stats.statements.length = 0
	const res = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${loggedOut.token}` },
	})
	assert.equal(res.status, 401)
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+NativeSessions/i.test(sql)).length, 0)

	// 2. Concurrent revocation racing between requireNativeAuth SELECT and guarded UPDATE.
	const raced = await h.seedNativeSession({ tokenTtlSeconds: 3600 })
	const beforeExpires = raced.expiresAt
	h.hooks.onStatement = (sql) => {
		if (/UPDATE\s+NativeSessions\s+SET\s+expires_at/i.test(sql)) {
			h.hooks.onStatement = undefined
			h.db.prepare('UPDATE NativeSessions SET revoked_at = ? WHERE sid = ?')
				.run(new Date().toISOString(), raced.sid)
		}
	}
	const racedRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${raced.token}` },
	})
	assert.equal(racedRes.status, 401)
	assert.equal(racedRes.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(
		(h.db.prepare('SELECT expires_at FROM NativeSessions WHERE sid = ?').get(raced.sid) as { expires_at: string }).expires_at,
		beforeExpires,
	)
})

test('POST /v1/ios/auth/refresh refuses expired sessions (expired JWT and expired D1 row)', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12, 0, 0) })

	// 1. Expired JWT (even if D1 row is still in the future).
	const expiredJwt = await h.seedNativeSession({ tokenTtlSeconds: -10, rowTtlSeconds: 3600 })
	h.stats.statements.length = 0
	const res1 = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${expiredJwt.token}` },
	})
	assert.equal(res1.status, 401)
	assert.equal(res1.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+NativeSessions/i.test(sql)).length, 0)

	// 2. Expired D1 row (even if JWT exp is still in the future).
	const expiredRow = await h.seedNativeSession({ tokenTtlSeconds: 3600, rowTtlSeconds: -10 })
	h.stats.statements.length = 0
	const res2 = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${expiredRow.token}` },
	})
	assert.equal(res2.status, 401)
	assert.equal(res2.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+NativeSessions/i.test(sql)).length, 0)

	// 3. Missing / invalid bearer token.
	const res3 = await h.send('/v1/ios/auth/refresh', { method: 'POST' })
	assert.equal(res3.status, 401)
	assert.equal(res3.headers.get('Cache-Control'), 'private, no-store')
})

test('POST /v1/ios/auth/refresh refuses deleted and suspended accounts (including mid-request race)', async (t) => {
	const h = setup(t)

	// 1. Full account deletion via native passkey flow.
	const key = passkey()
	const ch = await h.send('/v1/ios/auth/challenge', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ purpose: 'signup' }),
	}).then((r) => r.json() as Promise<{ challengeId: string; challenge: string }>)
	const ex = await h.send('/v1/ios/auth/exchange', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			type: 'signup',
			challengeId: ch.challengeId,
			username: 'DeleteMe',
			response: key.registration(ch.challenge),
		}),
	}).then((r) => r.json() as Promise<{ token: string; user: { address: string } }>)

	// Issue a short-lived sibling session inside the 7-day window before deleting the account.
	const expiring = await h.seedNativeSession({ address: ex.user.address, username: 'DeleteMe', tokenTtlSeconds: 3600 })

	const delCh = await h.send('/v1/ios/auth/challenge', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ex.token}` },
		body: JSON.stringify({ purpose: 'delete-account' }),
	}).then((r) => r.json() as Promise<{ challengeId: string; challenge: string }>)
	const delRes = await h.send('/v1/ios/account', {
		method: 'DELETE',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ex.token}` },
		body: JSON.stringify({ challengeId: delCh.challengeId, response: key.assertion(delCh.challenge) }),
	})
	assert.ok(delRes.status === 200 || delRes.status === 202)

	h.stats.statements.length = 0
	const deletedRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${expiring.token}` },
	})
	assert.ok(deletedRes.status === 401 || deletedRes.status === 403)
	assert.equal(deletedRes.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+NativeSessions/i.test(sql)).length, 0)

	// 2. Suspended account (session row itself is unrevoked and inside 7-day window).
	const suspended = await h.seedNativeSession({ address: OWNER, tokenTtlSeconds: 3600 })
	h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'suspended', ?)")
		.run(OWNER, new Date().toISOString())

	h.stats.statements.length = 0
	const suspRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${suspended.token}` },
	})
	assert.ok(suspRes.status === 401 || suspRes.status === 403)
	assert.equal(suspRes.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+NativeSessions/i.test(sql)).length, 0)

	// 3. Suspension racing between requireNativeAuth SELECT and guarded UPDATE.
	const other = StrKey.encodeContract(Buffer.alloc(32, 0x43))
	const racedSusp = await h.seedNativeSession({ address: other, tokenTtlSeconds: 3600 })
	const beforeExpires = racedSusp.expiresAt
	h.hooks.onStatement = (sql) => {
		if (/UPDATE\s+NativeSessions\s+SET\s+expires_at/i.test(sql)) {
			h.hooks.onStatement = undefined
			h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'suspended', ?)")
				.run(other, new Date().toISOString())
		}
	}
	const racedSuspRes = await h.send('/v1/ios/auth/refresh', {
		method: 'POST',
		headers: { Authorization: `Bearer ${racedSusp.token}` },
	})
	assert.equal(racedSuspRes.status, 401)
	assert.equal(
		(h.db.prepare('SELECT expires_at FROM NativeSessions WHERE sid = ?').get(racedSusp.sid) as { expires_at: string }).expires_at,
		beforeExpires,
	)
})
