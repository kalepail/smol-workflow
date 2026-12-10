import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { decode, sign } from 'hono/jwt'
import { StrKey } from '@stellar/stellar-sdk/base'
import { pruneAuthRecords } from '../src/utils/auth-prune'
import {
	WEB_SESSION_RENEW_WINDOW_SECONDS,
	WEB_SESSION_SECONDS,
} from '../src/utils/web-sessions'
import {
	createAuthToken,
	createMockDoNamespace,
	createMockExecutionContext,
	createMockR2Bucket,
	createSqliteD1,
	installCloudflareStubs,
	openRateLimiter,
} from './helpers/harness'
import { createPasskeyFixture as passkey } from './helpers/passkeys'

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const webSessionsMigration = readFileSync(new URL('../migrations/0010_web_sessions.sql', import.meta.url), 'utf8')
const SECRET = 'web-sessions-test-secret-32chars!'
const NATIVE_SECRET = 'web-sessions-native-secret-32ch!'
const OWNER = StrKey.encodeContract(Buffer.alloc(32, 0x31))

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
	return { db, d1, hooks, stats, env, send }
}

function extractCookieToken(setCookie: string | null): string | null {
	if (!setCookie) return null
	const match = /smol_token=([^;]+)/.exec(setCookie)
	return match?.[1] ?? null
}

test('migration 0010_web_sessions.sql matches schema.sql WebSessions definition', () => {
	const migrated = new DatabaseSync(':memory:')
	const fresh = new DatabaseSync(':memory:')
	try {
		migrated.exec(webSessionsMigration)
		fresh.exec(schema)
		assert.deepEqual(
			fresh.prepare('PRAGMA table_info(WebSessions)').all(),
			migrated.prepare('PRAGMA table_info(WebSessions)').all(),
		)
	} finally {
		migrated.close()
		fresh.close()
	}
})

test('web sessions do not write or re-issue cookies outside the 7-day renewal window', async (t) => {
	const h = setup(t)
	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(OWNER, 'ActiveUser')
	h.db.prepare(`INSERT INTO Smols (Id, Title, Song_1, Address, Public) VALUES (?, 'Track', 's1', ?, 1)`)
		.run('a'.repeat(64), OWNER)

	// 7 days + 60 seconds left -> outside renewal window.
	const sid = crypto.randomUUID()
	const token = await createAuthToken(OWNER, SECRET, 'ActiveUser', {
		db: h.db,
		sid,
		ttlSeconds: WEB_SESSION_RENEW_WINDOW_SECONDS + 60,
	})
	const beforeExpires = (h.db.prepare('SELECT expires_at FROM WebSessions WHERE sid = ?').get(sid) as { expires_at: string }).expires_at

	h.stats.statements.length = 0
	for (const path of ['/session', '/likes', `/${'a'.repeat(64)}?no_view=1`]) {
		const res = await h.send(path, { headers: { Cookie: `smol_token=${token}` } })
		assert.equal(res.status, 200, path)
		assert.equal(res.headers.get('Set-Cookie'), null, `${path} must not emit Set-Cookie outside window`)
	}

	assert.equal(
		h.stats.statements.filter((sql) => /UPDATE\s+WebSessions/i.test(sql)).length,
		0,
		'must avoid D1 writes outside the 7-day window',
	)
	assert.equal(
		(h.db.prepare('SELECT expires_at FROM WebSessions WHERE sid = ?').get(sid) as { expires_at: string }).expires_at,
		beforeExpires,
	)
})

test('web sessions slide to 30 days inside the 7-day window across /session, parseAuth, and optionalAuth, then stop writing', async (t) => {
	const h = setup(t)
	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(OWNER, 'SlidingUser')
	h.db.prepare(`INSERT INTO Smols (Id, Title, Song_1, Address, Public) VALUES (?, 'Track', 's1', ?, 1)`)
		.run('b'.repeat(64), OWNER)

	for (const path of ['/session', '/likes', `/${'b'.repeat(64)}?no_view=1`]) {
		const sid = crypto.randomUUID()
		const token = await createAuthToken(OWNER, SECRET, 'SlidingUser', {
			db: h.db,
			sid,
			ttlSeconds: WEB_SESSION_RENEW_WINDOW_SECONDS - 120,
		})
		const before = Math.floor(Date.now() / 1000)
		const res = await h.send(path, { headers: { Cookie: `smol_token=${token}` } })
		assert.equal(res.status, 200, path)

		const setCookie = res.headers.get('Set-Cookie')
		assert.ok(setCookie, `${path} must re-issue smol_token inside 7-day window`)
		assert.match(setCookie, new RegExp(`Max-Age=${WEB_SESSION_SECONDS}`))
		assert.match(setCookie, /HttpOnly/i)
		assert.match(setCookie, /Secure/i)
		assert.match(setCookie, /SameSite=Lax/i)
		assert.equal(res.headers.get('CDN-Cache-Control'), 'no-store')
		assert.doesNotMatch(res.headers.get('Cache-Control') ?? '', /\bpublic\b/i)

		const renewedToken = extractCookieToken(setCookie)!
		assert.ok(renewedToken && renewedToken !== 'noop')
		const { payload } = decode(renewedToken)
		assert.equal(payload.sid, sid, 'renewal preserves sid so parallel requests stay valid')
		assert.equal(payload.sub, OWNER)
		assert.ok(Number(payload.exp) >= before + WEB_SESSION_SECONDS - 5, 'renewed JWT exp is ~30 days out')

		const row = h.db.prepare('SELECT expires_at, revoked_at FROM WebSessions WHERE sid = ?').get(sid) as {
			expires_at: string
			revoked_at: string | null
		}
		assert.equal(row.revoked_at, null)
		assert.ok(Date.parse(row.expires_at) >= (before + WEB_SESSION_SECONDS - 5) * 1000)

		// Follow-up request with the renewed cookie is now outside the 7-day window -> zero writes, no Set-Cookie.
		h.stats.statements.length = 0
		const next = await h.send(path, { headers: { Cookie: `smol_token=${renewedToken}` } })
		assert.equal(next.status, 200)
		assert.equal(next.headers.get('Set-Cookie'), null)
		assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+WebSessions/i.test(sql)).length, 0)

		// A parallel/sibling request still carrying the old expiring JWT also succeeds and gets a fresh cookie.
		const sibling = await h.send(path, { headers: { Cookie: `smol_token=${token}` } })
		assert.equal(sibling.status, 200)
		assert.ok(extractCookieToken(sibling.headers.get('Set-Cookie')))
	}
})

test('revoked sessions (sign-out and concurrent logout race) are never accepted or renewed', async (t) => {
	const h = setup(t)
	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(OWNER, 'LogoutUser')

	const sid = crypto.randomUUID()
	const token = await createAuthToken(OWNER, SECRET, 'LogoutUser', {
		db: h.db,
		sid,
		ttlSeconds: 3600, // well inside 7-day window
	})

	// Explicit logout revokes WebSessions row and clears cookie.
	const logout = await h.send('/logout', {
		method: 'POST',
		headers: { Cookie: `smol_token=${token}` },
	})
	assert.equal(logout.status, 204)
	assert.match(logout.headers.get('Set-Cookie') ?? '', /smol_token=noop;.*Max-Age=0/i)
	const revokedRow = h.db.prepare('SELECT revoked_at, expires_at FROM WebSessions WHERE sid = ?').get(sid) as {
		revoked_at: string | null
		expires_at: string
	}
	assert.ok(revokedRow.revoked_at, 'POST /logout must stamp revoked_at in WebSessions')

	// Revoked cookie fails parseAuth with 401 and emits no renewal cookie.
	h.stats.statements.length = 0
	const likes = await h.send('/likes', { headers: { Cookie: `smol_token=${token}` } })
	assert.equal(likes.status, 401)
	assert.equal(likes.headers.get('Set-Cookie'), null)
	assert.equal(h.stats.statements.filter((sql) => /UPDATE\s+WebSessions/i.test(sql)).length, 0)

	// Revoked cookie on GET /session returns authenticated: false and clears cookie, never renews.
	const sess = await h.send('/session', { headers: { Cookie: `smol_token=${token}` } })
	assert.equal(sess.status, 200)
	assert.deepEqual(await sess.json(), { authenticated: false, contractId: null, keyId: null, username: null })
	assert.match(sess.headers.get('Set-Cookie') ?? '', /smol_token=noop;.*Max-Age=0/i)
	assert.equal(
		(h.db.prepare('SELECT expires_at FROM WebSessions WHERE sid = ?').get(sid) as { expires_at: string }).expires_at,
		revokedRow.expires_at,
	)

	// Concurrent logout racing between middleware check and renewal UPDATE never issues a renewed cookie.
	const raceSid = crypto.randomUUID()
	const raceToken = await createAuthToken(OWNER, SECRET, 'LogoutUser', {
		db: h.db,
		sid: raceSid,
		ttlSeconds: 3600,
	})
	h.hooks.onStatement = (sql) => {
		if (/UPDATE\s+WebSessions\s+SET\s+expires_at/i.test(sql)) {
			h.hooks.onStatement = undefined
			h.db.prepare('UPDATE WebSessions SET revoked_at = ? WHERE sid = ?')
				.run(new Date().toISOString(), raceSid)
		}
	}
	const raced = await h.send('/likes', { headers: { Cookie: `smol_token=${raceToken}` } })
	assert.equal(raced.status, 200)
	assert.equal(raced.headers.get('Set-Cookie'), null, 'session revoked mid-request must never be renewed')
})

test('deleted and suspended accounts revoke web sessions and are never renewed', async (t) => {
	const h = setup(t)
	// Full end-to-end native account deletion revokes sibling WebSessions atomically.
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
			username: 'DoDelete',
			response: key.registration(ch.challenge),
		}),
	}).then((r) => r.json() as Promise<{ token: string; user: { address: string } }>)

	const webSid = crypto.randomUUID()
	const webToken = await createAuthToken(ex.user.address, SECRET, 'DoDelete', {
		db: h.db,
		sid: webSid,
		ttlSeconds: 3600, // inside 7-day window
	})

	// Delete account via native passkey flow.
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

	const webRow = h.db.prepare('SELECT revoked_at, expires_at FROM WebSessions WHERE sid = ?').get(webSid) as {
		revoked_at: string | null
		expires_at: string
	}
	assert.ok(webRow.revoked_at, 'account deletion must atomically revoke WebSessions')

	// Deleted account web cookie fails with 403 on parseAuth and clears on GET /session, never renews.
	const likes = await h.send('/likes', { headers: { Cookie: `smol_token=${webToken}` } })
	assert.equal(likes.status, 403)
	assert.equal(likes.headers.get('Set-Cookie'), null)

	const sess = await h.send('/session', { headers: { Cookie: `smol_token=${webToken}` } })
	assert.equal(sess.status, 200)
	assert.deepEqual(await sess.json(), { authenticated: false, contractId: null, keyId: null, username: null })
	assert.match(sess.headers.get('Set-Cookie') ?? '', /smol_token=noop;.*Max-Age=0/i)

	// Suspended account (even with revoked_at IS NULL) is also rejected and never renewed.
	const suspSid = crypto.randomUUID()
	const suspToken = await createAuthToken(OWNER, SECRET, 'SuspUser', {
		db: h.db,
		sid: suspSid,
		ttlSeconds: 3600,
	})
	h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'suspended', ?)")
		.run(OWNER, new Date().toISOString())

	const suspLikes = await h.send('/likes', { headers: { Cookie: `smol_token=${suspToken}` } })
	assert.equal(suspLikes.status, 403)
	assert.equal(suspLikes.headers.get('Set-Cookie'), null)

	const suspSess = await h.send('/session', { headers: { Cookie: `smol_token=${suspToken}` } })
	assert.deepEqual(await suspSess.json(), { authenticated: false, contractId: null, keyId: null, username: null })
	assert.match(suspSess.headers.get('Set-Cookie') ?? '', /smol_token=noop;.*Max-Age=0/i)
})

test('pruneAuthRecords prunes stale WebSessions after 30 days while keeping active and recent history', async (t) => {
	const h = setup(t)
	const now = Date.parse('2026-12-10T12:00:00.000Z')
	const day = 24 * 60 * 60_000
	const ts = (days: number) => new Date(now + days * day).toISOString()

	const insert = h.db.prepare(`
		INSERT INTO WebSessions (sid, address, key_id, created_at, expires_at, revoked_at)
		VALUES (?, ?, 'k', ?, ?, ?)
	`)
	insert.run('expired-old', OWNER, ts(-65), ts(-31), null)
	insert.run('revoked-old', OWNER, ts(-35), ts(5), ts(-31))
	insert.run('expired-recent', OWNER, ts(-35), ts(-1), null)
	insert.run('revoked-recent', OWNER, ts(-5), ts(25), ts(-1))
	insert.run('active-renewed', OWNER, ts(-40), ts(29), null)

	await pruneAuthRecords(h.d1, now)

	const remaining = (h.db.prepare('SELECT sid FROM WebSessions ORDER BY sid').all() as Array<{ sid: string }>).map((r) => r.sid)
	assert.deepEqual(remaining, ['active-renewed', 'expired-recent', 'revoked-recent'])
})

test('legacy web JWT without sid is rejected forward-only', async (t) => {
	const h = setup(t)
	const legacy = await sign({
		sub: OWNER,
		key: 'test-key-id',
		exp: Math.floor(Date.now() / 1000) + 3600,
	}, SECRET, 'HS256')

	assert.equal((await h.send('/likes', { headers: { Cookie: `smol_token=${legacy}` } })).status, 401)
	const sess = await h.send('/session', { headers: { Cookie: `smol_token=${legacy}` } })
	assert.deepEqual(await sess.json(), { authenticated: false, contractId: null, keyId: null, username: null })
	assert.match(sess.headers.get('Set-Cookie') ?? '', /smol_token=noop;.*Max-Age=0/i)
})
