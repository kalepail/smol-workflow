import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before } from 'node:test'
import { StrKey } from '@stellar/stellar-sdk/base'
import { sign } from 'hono/jwt'
import { NATIVE_AUDIENCE, NATIVE_ISSUER } from '../src/middleware/native-auth'
import { encodeCursor } from '../src/utils/pagination'
import { createAuthToken, createMockExecutionContext, createSqliteD1, installCloudflareStubs } from './helpers/harness'

const SCHEMA = readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8')
const MIGRATION_0008 = readFileSync(join(__dirname, '..', 'migrations', '0008_likes_liked_at.sql'), 'utf8')
const SECRET = 'liked-order-jwt-secret-0123456789'
const NATIVE_JWT_SECRET = 'liked-order-native-secret-0123456789'
const OWNER = StrKey.encodeContract(Buffer.alloc(32, 11))
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 12))

type LikedPage = {
	smols: Array<Record<string, unknown> & { Id: string; Title: string; Created_At: string; playable?: boolean }>
	pagination: { nextCursor: string | null; hasMore: boolean }
}

let app: typeof import('../src/index').app
let cleanup: () => void

before(async () => {
	cleanup = installCloudflareStubs().cleanup
	;({ app } = await import('../src/index'))
})

after(() => cleanup())

function harness() {
	const db = new DatabaseSync(':memory:')
	db.exec(SCHEMA)
	const { d1 } = createSqliteD1(db)
	const kv = new Map<string, string>()
	const env = {
		SECRET,
		NATIVE_JWT_SECRET,
		NATIVE_API_ENABLED: 'true',
		SMOL_D1: d1,
		SMOL_KV: {
			async get(key: string | string[], type?: string) {
				if (Array.isArray(key)) {
					const out = new Map<string, unknown>()
					for (const k of key) {
						const raw = kv.get(k)
						out.set(k, raw ? (type === 'json' ? JSON.parse(raw) : raw) : null)
					}
					return out
				}
				const raw = kv.get(key)
				if (raw === undefined) return null
				return type === 'json' ? JSON.parse(raw) : raw
			},
		},
	} as unknown as Env

	function smol(id: string, createdAt: string, address = OTHER) {
		db.prepare(`INSERT INTO Smols (Id, Title, Song_1, "Address", Public, Created_At) VALUES (?, ?, ?, ?, 1, ?)`)
			.run(id, `Title ${id}`, `${id}-song`, address, createdAt)
	}

	async function webFetch(path: string, options: { method?: string; sub?: string } = {}) {
		const ctx = createMockExecutionContext()
		const response = await app.fetch(new Request(`https://api.smol.xyz${path}`, {
			method: options.method ?? 'GET',
			headers: { Authorization: `Bearer ${await createAuthToken(options.sub ?? OWNER, SECRET, 'tester', { db })}` },
		}), env, ctx.ctx)
		await ctx.flush()
		return response
	}

	async function nativeSessionToken(address: string, sid: string) {
		const now = new Date()
		const exp = new Date(now.getTime() + 3600_000)
		db.prepare(
			`INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`
		).run(sid, address, `key-${sid}`, `user_${sid}`, now.toISOString(), exp.toISOString())
		return sign(
			{
				sub: address,
				sid,
				aud: NATIVE_AUDIENCE,
				iss: NATIVE_ISSUER,
				exp: Math.floor(exp.getTime() / 1000),
			},
			NATIVE_JWT_SECRET,
			'HS256',
		)
	}

	async function nativeFetch(path: string, token: string, method = 'GET') {
		const ctx = createMockExecutionContext()
		const response = await app.fetch(new Request(`https://api.smol.xyz${path}`, {
			method,
			headers: { Authorization: `Bearer ${token}` },
		}), env, ctx.ctx)
		await ctx.flush()
		return response
	}

	return { db, kv, smol, webFetch, nativeSessionToken, nativeFetch }
}

test('GET /liked and GET /likes sort newest-liked first regardless of Smols.Created_At', async () => {
	const h = harness()
	// Song creation order: old (Jan) < mid (Feb) < newest (Mar)
	h.smol('old-song', '2026-01-01 00:00:00')
	h.smol('mid-song', '2026-02-01 00:00:00')
	h.smol('new-song', '2026-03-01 00:00:00')

	// User likes newest first, then mid, then old last
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('new-song', OWNER, '2026-12-10 10:00:00')
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('mid-song', OWNER, '2026-12-10 11:00:00')
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('old-song', OWNER, '2026-12-10 12:00:00')

	const res = await h.webFetch('/liked')
	assert.equal(res.status, 200)
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
	const body = await res.json() as LikedPage
	assert.deepEqual(body.smols.map((s) => s.Id), ['old-song', 'mid-song', 'new-song'])
	for (const item of body.smols) {
		assert.equal('_Liked_At' in item, false, 'internal _Liked_At must not leak')
		assert.equal('_Like_Rowid' in item, false, 'internal _Like_Rowid must not leak')
	}

	const likesRes = await h.webFetch('/likes')
	assert.equal(likesRes.status, 200)
	assert.deepEqual(await likesRes.json(), ['old-song', 'mid-song', 'new-song'])
})

test('GET /liked paginates seamlessly across timestamped likes, same-second ties, and legacy rows', async () => {
	const h = harness()
	for (const [id, created] of [
		['legacy-1', '2026-06-01 00:00:00'],
		['legacy-2', '2026-05-01 00:00:00'],
		['legacy-3', '2026-04-01 00:00:00'],
		['tie-1', '2026-03-01 00:00:00'],
		['tie-2', '2026-02-01 00:00:00'],
		['latest', '2026-01-01 00:00:00'],
	] as const) {
		h.smol(id, created)
	}

	// Legacy rows (Liked_At = '') inserted in chronological order
	h.db.prepare(`INSERT INTO Likes (Id, "Address") VALUES (?, ?)`).run('legacy-1', OWNER)
	h.db.prepare(`INSERT INTO Likes (Id, "Address") VALUES (?, ?)`).run('legacy-2', OWNER)
	h.db.prepare(`INSERT INTO Likes (Id, "Address") VALUES (?, ?)`).run('legacy-3', OWNER)
	// Same-second ties + latest
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('tie-1', OWNER, '2026-12-10 12:00:00')
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('tie-2', OWNER, '2026-12-10 12:00:00')
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, ?)`).run('latest', OWNER, '2026-12-10 12:00:05')

	const collected: string[] = []
	let cursor: string | null = null
	let pages = 0
	do {
		const url = cursor ? `/liked?limit=2&cursor=${encodeURIComponent(cursor)}` : '/liked?limit=2'
		const res = await h.webFetch(url)
		assert.equal(res.status, 200)
		const page = await res.json() as LikedPage
		collected.push(...page.smols.map((s) => s.Id))
		cursor = page.pagination.nextCursor
		pages += 1
		assert.ok(pages <= 5, 'pagination must terminate')
	} while (cursor)

	assert.equal(pages, 3)
	assert.deepEqual(collected, ['latest', 'tie-2', 'tie-1', 'legacy-3', 'legacy-2', 'legacy-1'])

	// Stale pre-rollout { createdAt, id } cursor degrades cleanly to page 1
	const legacyCursor = encodeCursor('2026-06-01 00:00:00', 'legacy-1')
	const staleRes = await h.webFetch(`/liked?limit=2&cursor=${encodeURIComponent(legacyCursor)}`)
	assert.equal(staleRes.status, 200)
	const stalePage = await staleRes.json() as LikedPage
	assert.deepEqual(stalePage.smols.map((s) => s.Id), ['latest', 'tie-2'])
})

test('PUT /likes/:id records Liked_At and unlike + re-like bumps song to top', async () => {
	const h = harness()
	h.smol('first', '2026-01-01 00:00:00')
	h.smol('second', '2026-02-01 00:00:00')

	assert.equal((await h.webFetch('/likes/first', { method: 'PUT' })).status, 204)
	assert.equal((await h.webFetch('/likes/second', { method: 'PUT' })).status, 204)

	const row = h.db.prepare(`SELECT Liked_At FROM Likes WHERE Id = ? AND "Address" = ?`).get('first', OWNER) as { Liked_At: string }
	assert.match(row.Liked_At, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'PUT /likes/:id writes CURRENT_TIMESTAMP')

	const before = await (await h.webFetch('/liked')).json() as LikedPage
	assert.deepEqual(before.smols.map((s) => s.Id), ['second', 'first'])

	// Unlike 'first', then re-like 'first' -> now at the top
	assert.equal((await h.webFetch('/likes/first', { method: 'PUT' })).status, 204)
	assert.equal((await h.webFetch('/likes/first', { method: 'PUT' })).status, 204)

	const afterRelike = await (await h.webFetch('/liked')).json() as LikedPage
	assert.deepEqual(afterRelike.smols.map((s) => s.Id), ['first', 'second'])
})

test('native /v1/ios/liked sorts newest-liked first, paginates, and enforces cursor scope', async () => {
	const h = harness()
	h.smol('s1', '2026-01-01 00:00:00')
	h.smol('s2', '2026-02-01 00:00:00')
	h.smol('s3', '2026-03-01 00:00:00')

	const ownerToken = await h.nativeSessionToken(OWNER, 'sid-owner')
	const otherToken = await h.nativeSessionToken(OTHER, 'sid-other')

	assert.equal((await h.nativeFetch('/v1/ios/likes/s3', ownerToken, 'PUT')).status, 204)
	assert.equal((await h.nativeFetch('/v1/ios/likes/s1', ownerToken, 'PUT')).status, 204)
	assert.equal((await h.nativeFetch('/v1/ios/likes/s2', ownerToken, 'PUT')).status, 204)

	const page1Res = await h.nativeFetch('/v1/ios/liked?limit=2', ownerToken)
	assert.equal(page1Res.status, 200)
	const page1 = await page1Res.json() as LikedPage
	assert.deepEqual(page1.smols.map((s) => s.Id), ['s2', 's1'])
	assert.equal(page1.smols[0].playable, true)
	assert.equal(page1.pagination.hasMore, true)
	assert.ok(page1.pagination.nextCursor)

	const cursor = page1.pagination.nextCursor!
	const page2Res = await h.nativeFetch(`/v1/ios/liked?limit=2&cursor=${encodeURIComponent(cursor)}`, ownerToken)
	assert.equal(page2Res.status, 200)
	const page2 = await page2Res.json() as LikedPage
	assert.deepEqual(page2.smols.map((s) => s.Id), ['s3'])
	assert.equal(page2.pagination.hasMore, false)

	// Cross-user and cross-view cursor replay must be rejected with 400
	assert.equal((await h.nativeFetch(`/v1/ios/liked?cursor=${encodeURIComponent(cursor)}`, otherToken)).status, 400)
	assert.equal((await h.nativeFetch(`/v1/ios/created?cursor=${encodeURIComponent(cursor)}`, ownerToken)).status, 400)
})

test('0008 migration upgrades pre-existing Likes table and query plan uses idx_likes_address_liked_at with no temp sort', () => {
	const db = new DatabaseSync(':memory:')
	db.exec(`
		CREATE TABLE Smols (Id TEXT PRIMARY KEY, Title TEXT NOT NULL, Song_1 TEXT NOT NULL, Created_At DATETIME DEFAULT CURRENT_TIMESTAMP, Public BOOLEAN DEFAULT 1, "Address" TEXT NOT NULL, Mint_Token TEXT, Mint_Amm TEXT);
		CREATE TABLE Users (Username TEXT NOT NULL, "Address" TEXT NOT NULL);
		CREATE UNIQUE INDEX idx_users_address_unique ON Users("Address");
		CREATE TABLE AccountStatus (address TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
		CREATE TABLE ContentModeration (target_id TEXT PRIMARY KEY, status TEXT NOT NULL);
		CREATE TABLE Likes (Id TEXT NOT NULL, "Address" TEXT NOT NULL, UNIQUE (Id, "Address"));
		CREATE INDEX idx_likes_address_id ON Likes("Address", Id);
	`)
	db.prepare('INSERT INTO Likes (Id, "Address") VALUES (?, ?)').run('old-1', OWNER)
	db.prepare('INSERT INTO Likes (Id, "Address") VALUES (?, ?)').run('old-2', OWNER)

	db.exec(MIGRATION_0008)

	db.prepare('INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, CURRENT_TIMESTAMP)').run('new-1', OWNER)

	const ordered = db.prepare(`SELECT Id, Liked_At FROM Likes WHERE "Address" = ? ORDER BY Liked_At DESC, rowid DESC`)
		.all(OWNER) as Array<{ Id: string; Liked_At: string }>
	assert.deepEqual(ordered.map((r) => r.Id), ['new-1', 'old-2', 'old-1'])
	assert.equal(ordered[1].Liked_At, '')

	const plan = db.prepare(`
		EXPLAIN QUERY PLAN
		SELECT s.Id, l.Liked_At, l.rowid
		FROM Likes l
		INNER JOIN Smols s ON s.Id = l.Id
		LEFT JOIN Users u ON u."Address" = s."Address"
		LEFT JOIN AccountStatus a ON a.address = s."Address"
		WHERE l."Address" = ?
			AND NOT EXISTS (SELECT 1 FROM ContentModeration cm WHERE cm.target_id = s.Id AND cm.status IN ('held', 'removed'))
			AND (l.Liked_At, l.rowid) < (?, ?)
		ORDER BY l.Liked_At DESC, l.rowid DESC
		LIMIT 51
	`).all(OWNER, '2026-12-10 12:00:00', 10) as Array<{ detail: string }>

	const details = plan.map((p) => p.detail).join('\n')
	assert.match(details, /idx_likes_address_liked_at/, `expected idx_likes_address_liked_at in plan:\n${details}`)
	assert.doesNotMatch(details, /TEMP B-TREE FOR ORDER BY/, `unexpected temp sort in plan:\n${details}`)
})
