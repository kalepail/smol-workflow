import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { StrKey } from '@stellar/stellar-sdk/base'
import { sign } from 'hono/jwt'
import { NATIVE_AUDIENCE, NATIVE_ISSUER } from '../src/middleware/native-auth'
import { ipRateLimitKey, rateLimitInstanceName } from '../src/utils/rate-limit'
import { SEARCH_INDEX_VERSION } from '../src/utils/search'
import {
	createAuthToken,
	createMockDoNamespace,
	createMockExecutionContext,
	createMockR2Bucket,
	createMockUserQuotaNamespace,
	createSqliteD1,
	installCloudflareStubs,
} from './helpers/harness'

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const SECRET = 'rate-limiter-web-secret-32chars!'
const NATIVE_SECRET = 'rate-limiter-native-secret-32ch!'
const ALICE = StrKey.encodeContract(Buffer.alloc(32, 0x41))
const BOB = StrKey.encodeContract(Buffer.alloc(32, 0x42))
const SMOL_ID = 'a'.repeat(64)

let worker: typeof import('../src/index')
let rateLimiterModule: typeof import('../src/rate-limiter-do')
let stubs: ReturnType<typeof installCloudflareStubs>

before(async () => {
	stubs = installCloudflareStubs()
	worker = await import('../src/index')
	rateLimiterModule = await import('../src/rate-limiter-do')
})
after(() => stubs.cleanup())

async function seedNativeSession(db: DatabaseSync, address: string, username = 'Alice') {
	const sid = crypto.randomUUID()
	const keyId = `native-key-${sid}`
	const now = Date.now()
	const expiresAt = new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString()
	db.prepare('INSERT OR IGNORE INTO Users ("Address", Username) VALUES (?, ?)').run(address, username)
	db.prepare(`
		INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`).run(sid, address, keyId, username, new Date(now).toISOString(), expiresAt)
	const token = await sign({
		iss: NATIVE_ISSUER,
		aud: NATIVE_AUDIENCE,
		sid,
		sub: address,
		key: keyId,
		usr: username,
		iat: Math.floor(now / 1000),
		exp: Math.floor(now / 1000) + 14 * 24 * 60 * 60,
	}, NATIVE_SECRET, 'HS256')
	return { sid, keyId, token }
}

function setup(t: TestContext) {
	const db = new DatabaseSync(':memory:')
	db.exec(schema)
	t.after(() => db.close())

	db.prepare(`
		INSERT INTO Smols (Id, Title, Song_1, Public, "Address")
		VALUES (?, 'Synth Sunset', 'song-1', 1, ?)
	`).run(SMOL_ID, ALICE)

	const { d1 } = createSqliteD1(db)
	const bucket = createMockR2Bucket()
	const durable = createMockDoNamespace(bucket.bucket)
	const limiter = createMockUserQuotaNamespace(worker.RateLimiterDO)

	let aiCalls = 0
	let vectorQueryCalls = 0
	let vectorQueryByIdCalls = 0

	const env = {
		SMOL_D1: d1,
		SMOL_KV: {
			get: async (keys: string | string[]) => {
				const indexed = {
					search: {
						status: 'indexed',
						version: SEARCH_INDEX_VERSION,
						indexed_at: '2026-12-10T00:00:00.000Z',
						vector_ids: [`${SMOL_ID}:style`, `${SMOL_ID}:title`, `${SMOL_ID}:lyrics`, `${SMOL_ID}:description`],
					},
				}
				if (Array.isArray(keys)) {
					return new Map(keys.map((k) => [k, k === SMOL_ID ? indexed : null]))
				}
				return keys === SMOL_ID ? indexed : null
			},
			put: async () => {},
			delete: async () => {},
		},
		SMOL_BUCKET: bucket.bucket,
		DURABLE_OBJECT: durable.namespace,
		RATE_LIMITER: limiter.namespace as unknown as Env['RATE_LIMITER'],
		NATIVE_API_ENABLED: 'true',
		MIXTAPE_DEDUPE_AI_ENABLED: 'true',
		SECRET,
		NATIVE_JWT_SECRET: NATIVE_SECRET,
		AI: {
			run: async () => {
				aiCalls += 1
				return { data: [[0.1, 0.2, 0.3]] }
			},
		},
		SMOL_SEARCH_INDEX: {
			query: async () => {
				vectorQueryCalls += 1
				return { matches: [] }
			},
			queryById: async () => {
				vectorQueryByIdCalls += 1
				return { matches: [] }
			},
		},
	} as unknown as Env

	const send = async (path: string, init: RequestInit = {}) => {
		const ctx = createMockExecutionContext()
		const res = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, init), env, ctx.ctx)
		await ctx.flush()
		return res
	}

	return {
		db,
		env,
		limiter,
		send,
		counts: () => ({ aiCalls, vectorQueryCalls, vectorQueryByIdCalls }),
	}
}

test('rateLimitInstanceName preserves auth-challenge:<ip> and keys other policies per user or per IP', () => {
	assert.equal(rateLimitInstanceName('auth-challenge', ALICE, '203.0.113.5'), 'auth-challenge:203.0.113.5')
	assert.equal(rateLimitInstanceName('search', ALICE, '203.0.113.5'), `search:user:${ALICE}`)
	assert.equal(rateLimitInstanceName('search', null, '203.0.113.5'), 'search:ip:203.0.113.5')
	assert.equal(rateLimitInstanceName('search', undefined, '2001:db8:1:2::abcd'), 'search:ip:2001:db8:1:2::/64')
	assert.equal(rateLimitInstanceName('mixtape-ai', ALICE, undefined), `mixtape-ai:user:${ALICE}`)
	assert.equal(rateLimitInstanceName('content-report', ALICE, undefined), `content-report:user:${ALICE}`)
	assert.equal(rateLimitInstanceName('username-change', ALICE, undefined), `username-change:user:${ALICE}`)
	assert.equal(ipRateLimitKey(undefined), 'unknown')
})

test('RateLimiterDO preserves pre-v5 ChallengeLimiterDO storage across rename and clears on idle alarm', async (t) => {
	const limiter = createMockUserQuotaNamespace(worker.RateLimiterDO)
	const start = Date.UTC(2026, 11, 10, 12)
	t.mock.timers.enable({ apis: ['Date'], now: start })

	const name = 'auth-challenge:198.51.100.42'
	const stub = limiter.namespace.get(limiter.namespace.idFromName(name)) as unknown as InstanceType<typeof worker.RateLimiterDO>
	const instanceDb = limiter.instances.get(name)!.db

	// Simulate an existing live ChallengeLimiterDO instance before migration v5: only `hits` exists, no `meta`.
	instanceDb.exec('CREATE TABLE hits (at_ms INTEGER NOT NULL)')
	for (let i = 0; i < 10; i++) {
		instanceDb.prepare('INSERT INTO hits (at_ms) VALUES (?)').run(start + i * 500)
	}

	// Early alarm before hits expire keeps the hits using the 10-minute default window.
	t.mock.timers.tick(5_000)
	await stub.alarm()
	assert.equal(limiter.getAlarm(name), start + 4_500 + 600_000)
	assert.equal((instanceDb.prepare('SELECT COUNT(*) AS n FROM hits').get() as { n: number }).n, 10)

	// New auth-challenge request sees the pre-v5 hits and returns exact Retry-After.
	const blocked = await stub.take('auth-challenge')
	assert.deepEqual(blocked, { allowed: false, retryAfter: 5 })

	// Once the newest hit ages past 10 minutes, alarm deletes all tables.
	t.mock.timers.tick(600_000)
	await stub.alarm()
	const tables = instanceDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()
	assert.deepEqual(tables, [])
	assert.equal(limiter.getAlarm(name), null)
})

test('search rate limit: anonymous requests key by IP (/64), signed-in web & native share user key, and 429 skips AI/Vectorize', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12) })

	const searchShortLimit = rateLimiterModule.RATE_LIMIT_POLICIES.search[0].limit // 60 / 60s
	for (let i = 0; i < searchShortLimit; i++) {
		const ip = i % 2 === 0 ? '2001:db8:cafe:1::1' : '2001:db8:cafe:1::9999'
		const path = i % 2 === 0 ? '/search?q=synth' : `/v1/ios/search/${SMOL_ID}/similar`
		const res = await h.send(path, { headers: { 'CF-Connecting-IP': ip } })
		assert.equal(res.status, 200, `anonymous search ${i + 1}`)
		t.mock.timers.tick(500)
	}
	const beforeBlocked = h.counts()

	const blocked = await h.send('/search?q=blocked', { headers: { 'CF-Connecting-IP': '2001:db8:cafe:1::beef' } })
	assert.equal(blocked.status, 429)
	assert.equal(await blocked.text(), 'Too many search requests; try again shortly')
	assert.equal(blocked.headers.get('Retry-After'), '30')
	assert.equal(blocked.headers.get('Cache-Control'), 'no-store')
	assert.deepEqual(h.counts(), beforeBlocked, '429 must not invoke Workers AI or Vectorize')

	// A signed-in user from the exact same IP uses their per-user bucket and is unaffected.
	const webToken = await createAuthToken(ALICE, SECRET, 'alice', { db: h.db })
	const native = await seedNativeSession(h.db, ALICE, 'alice')

	const signedInWeb = await h.send('/search?q=synth', {
		headers: {
			Cookie: `smol_token=${webToken}`,
			'CF-Connecting-IP': '2001:db8:cafe:1::beef',
		},
	})
	assert.equal(signedInWeb.status, 200, 'signed-in user has own search bucket')

	// Fill remaining user slots across web + native (even from different IPs).
	for (let i = 1; i < searchShortLimit; i++) {
		const res = i % 2 === 0
			? await h.send('/search?q=synth', {
				headers: { Cookie: `smol_token=${webToken}`, 'CF-Connecting-IP': `198.51.100.${i}` },
			})
			: await h.send('/v1/ios/search?q=synth', {
				headers: { Authorization: `Bearer ${native.token}`, 'CF-Connecting-IP': `203.0.113.${i}` },
			})
		assert.equal(res.status, 200, `signed-in search ${i + 1}`)
	}
	const beforeUserBlocked = h.counts()
	const userBlocked = await h.send(`/search/${SMOL_ID}/similar`, {
		headers: { Cookie: `smol_token=${webToken}`, 'CF-Connecting-IP': '192.0.2.50' },
	})
	assert.equal(userBlocked.status, 429)
	assert.equal(userBlocked.headers.get('Cache-Control'), 'private, no-store')
	assert.ok(Number(userBlocked.headers.get('Retry-After')) > 0)
	assert.deepEqual(h.counts(), beforeUserBlocked, 'signed-in 429 must not invoke Vectorize')
	assert.ok(h.limiter.getNames().includes(`search:user:${ALICE}`))
})

test('mixtape-ai rate limit: gates POST/PUT/PATCH across web & native per user and blocks before D1/AI', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12) })

	const webToken = await createAuthToken(ALICE, SECRET, 'alice', { db: h.db })
	const native = await seedNativeSession(h.db, ALICE, 'alice')
	const bobToken = await createAuthToken(BOB, SECRET, 'bob', { db: h.db })

	const limit = rateLimiterModule.RATE_LIMIT_POLICIES['mixtape-ai'][0].limit // 30 / 10min
	// Create one mixtape first, then update it across web PUT/PATCH and native PATCH to reach the window cap.
	const created = await h.send('/mixtapes', {
		method: 'POST',
		headers: { Authorization: `Bearer ${webToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: 'Tape 1', desc: 'First', smols: [SMOL_ID] }),
	})
	assert.equal(created.status, 201)
	const { id } = await created.json() as { id: string }

	for (let i = 1; i < limit; i++) {
		const isNative = i % 3 === 0
		const method = i % 2 === 0 ? 'PUT' : 'PATCH'
		const res = await h.send(isNative ? `/v1/ios/mixtapes/${id}` : `/mixtapes/${id}`, {
			method,
			headers: {
				Authorization: `Bearer ${isNative ? native.token : webToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ title: `Tape ${i}`, desc: `Edit ${i}`, smols: [SMOL_ID] }),
		})
		assert.equal(res.status, 200, `mixtape update ${i + 1}`)
		t.mock.timers.tick(1_000)
	}

	const countBefore = (h.db.prepare('SELECT COUNT(*) AS n FROM Mixtapes').get() as { n: number }).n
	const aiBefore = h.counts().aiCalls

	const blockedCreate = await h.send('/mixtapes', {
		method: 'POST',
		headers: { Authorization: `Bearer ${webToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: 'Blocked Tape', desc: 'Should 429', smols: [SMOL_ID] }),
	})
	assert.equal(blockedCreate.status, 429)
	assert.equal(await blockedCreate.text(), 'Too many mixtape updates; try again shortly')
	assert.equal(blockedCreate.headers.get('Retry-After'), '571')

	const blockedNative = await h.send(`/v1/ios/mixtapes/${id}`, {
		method: 'PATCH',
		headers: { Authorization: `Bearer ${native.token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: 'Blocked Native Edit' }),
	})
	assert.equal(blockedNative.status, 429, 'native shares web per-user mixtape-ai count')

	assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM Mixtapes').get() as { n: number }).n, countBefore, 'blocked create writes nothing')
	assert.equal(h.counts().aiCalls, aiBefore, 'blocked write invokes no AI')

	// Draft/read endpoints remain open, and another user is unaffected.
	const mineRes = await h.send('/mixtapes/mine', { headers: { Authorization: `Bearer ${webToken}` } })
	assert.equal(mineRes.status, 200)
	const bobRes = await h.send('/mixtapes', {
		method: 'POST',
		headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ title: 'Bob Tape', desc: 'Unaffected', smols: [SMOL_ID] }),
	})
	assert.equal(bobRes.status, 201)
})

test('content-report rate limit: enforces per-user sliding window and skips D1 writes on 429', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12) })

	const aliceNative = await seedNativeSession(h.db, ALICE, 'alice')
	const bobNative = await seedNativeSession(h.db, BOB, 'bob')

	const limit = rateLimiterModule.RATE_LIMIT_POLICIES['content-report'][0].limit // 20 / 10min
	for (let i = 0; i < limit; i++) {
		const res = await h.send('/v1/ios/reports', {
			method: 'POST',
			headers: { Authorization: `Bearer ${aliceNative.token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetType: 'smol', targetId: SMOL_ID, reason: 'spam' }),
		})
		assert.equal(res.status, 201, `report ${i + 1}`)
		t.mock.timers.tick(1_000)
	}

	const blocked = await h.send('/v1/ios/reports', {
		method: 'POST',
		headers: { Authorization: `Bearer ${aliceNative.token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ targetType: 'smol', targetId: SMOL_ID, reason: 'spam' }),
	})
	assert.equal(blocked.status, 429)
	assert.equal(await blocked.text(), 'Too many reports submitted; try again shortly')
	assert.equal(blocked.headers.get('Retry-After'), '580')
	assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM UserReports').get() as { n: number }).n, limit)

	const bobRes = await h.send('/v1/ios/reports', {
		method: 'POST',
		headers: { Authorization: `Bearer ${bobNative.token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ targetType: 'smol', targetId: SMOL_ID, reason: 'spam' }),
	})
	assert.equal(bobRes.status, 201, 'other users are unaffected')
})

test('username-change rate limit: web and native share per-user counter and block before D1 writes', async (t) => {
	const h = setup(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12) })

	const webToken = await createAuthToken(ALICE, SECRET, 'alice', { db: h.db })
	const native = await seedNativeSession(h.db, ALICE, 'alice')

	const limit = rateLimiterModule.RATE_LIMIT_POLICIES['username-change'][0].limit // 10 / 10min
	for (let i = 0; i < limit; i++) {
		const isNative = i % 2 === 1
		const res = await h.send(isNative ? '/v1/ios/account/username' : '/account/username', {
			method: 'PATCH',
			headers: {
				Authorization: `Bearer ${isNative ? native.token : webToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ username: `Alice_${i}` }),
		})
		assert.equal(res.status, 200, `rename ${i + 1}`)
		t.mock.timers.tick(1_000)
	}

	const blockedWeb = await h.send('/account/username', {
		method: 'PATCH',
		headers: { Authorization: `Bearer ${webToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'BlockedName' }),
	})
	assert.equal(blockedWeb.status, 429)
	assert.equal(await blockedWeb.text(), 'Too many username changes; try again shortly')
	assert.equal(blockedWeb.headers.get('Retry-After'), '590')

	const blockedNative = await h.send('/v1/ios/account/username', {
		method: 'PATCH',
		headers: { Authorization: `Bearer ${native.token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'BlockedNative' }),
	})
	assert.equal(blockedNative.status, 429)

	const row = h.db.prepare('SELECT Username FROM Users WHERE "Address" = ?').get(ALICE) as { Username: string }
	assert.equal(row.Username, `Alice_${limit - 1}`, '429 leaves stored username untouched')

	// Verify the 24-hour sustained window alarm uses meta.longest_window_ms (not the 10-min default).
	const instanceName = `username-change:user:${ALICE}`
	const instance = h.limiter.getInstance(instanceName) as InstanceType<typeof worker.RateLimiterDO>
	const dayMs = 24 * 60 * 60_000
	const newestHitAt = Date.UTC(2026, 11, 10, 12) + (limit - 1) * 1_000
	assert.equal(h.limiter.getAlarm(instanceName), newestHitAt + dayMs)
	t.mock.timers.tick(12 * 60 * 60_000)
	await instance.alarm()
	assert.equal(h.limiter.getAlarm(instanceName), newestHitAt + dayMs, '12h early alarm keeps 24h window hits')
	t.mock.timers.tick(12 * 60 * 60_000)
	await instance.alarm()
	assert.equal(h.limiter.getAlarm(instanceName), null, '24h alarm wipes idle instance')
	assert.deepEqual(
		h.limiter.instances.get(instanceName)!.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all(),
		[],
	)
})

test('generalized rate limiter fails open on missing binding, errors, and timeouts', async (t) => {
	const h = setup(t)
	const errors = t.mock.method(console, 'error', () => {})

	;(h.env as unknown as Record<string, unknown>).RATE_LIMITER = undefined
	assert.equal((await h.send('/search?q=open')).status, 200, 'missing binding fails open')

	h.env.RATE_LIMITER = {
		idFromName: (name: string) => name,
		get: () => ({ take: async () => { throw new Error('DO storage offline') } }),
	} as unknown as Env['RATE_LIMITER']
	const webToken = await createAuthToken(ALICE, SECRET, 'alice', { db: h.db })
	assert.equal((await h.send('/account/username', {
		method: 'PATCH',
		headers: { Authorization: `Bearer ${webToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'StillWorks' }),
	})).status, 200, 'DO error fails open')

	let stalled = false
	h.env.RATE_LIMITER = {
		idFromName: (name: string) => name,
		get: () => ({ take: () => { stalled = true; return new Promise(() => {}) } }),
	} as unknown as Env['RATE_LIMITER']
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const pending = h.send('/search?q=stalled')
	while (!stalled) await new Promise((resolve) => setImmediate(resolve))
	t.mock.timers.tick(3_000)
	assert.equal((await pending).status, 200, '3 s timeout fails open')

	assert.deepEqual(
		errors.mock.calls.map((call) => call.arguments[1]),
		['binding missing', 'DO storage offline', 'no answer in 3000 ms'],
	)
})
