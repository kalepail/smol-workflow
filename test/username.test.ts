import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { sign } from 'hono/jwt'
import { derivePasskeyKitContractId } from '../src/passkey'
import { parseUsername, displayUsername } from '../src/utils/username'
import {
	createAuthToken, createMockDoNamespace, createMockExecutionContext,
	createMockR2Bucket, createMockUserQuotaNamespace, createSqliteD1, installCloudflareStubs, openRateLimiter,
} from './helpers/harness'
import { createPasskeyFixture as passkey } from './helpers/passkeys'

const SECRET = 'web-username-test-secret'
const NATIVE_SECRET = 'native-username-test-secret'
const ADMIN_SECRET = 'admin-username-test-secret'
const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')

const originalFetch = globalThis.fetch
const purgedTagBatches: string[][] = []
let worker: typeof import('../src/index')
let stubs: ReturnType<typeof installCloudflareStubs>

before(async () => {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
		if (url.includes('/purge_cache')) {
			purgedTagBatches.push((JSON.parse(String(init?.body)) as { tags: string[] }).tags)
			return Response.json({ success: true })
		}
		throw new Error(`Unexpected fetch: ${url}`)
	}) as typeof fetch
	stubs = installCloudflareStubs({ CF_API_TOKEN: 'test-cf-token', CF_ZONE_ID: 'test-zone-id' })
	worker = await import('../src/index')
})

after(() => {
	stubs.cleanup()
	globalThis.fetch = originalFetch
})

function setup(t: TestContext) {
	const db = new DatabaseSync(':memory:')
	db.exec(schema)
	t.after(() => db.close())
	purgedTagBatches.length = 0

	const { d1, hooks } = createSqliteD1(db)
	const kv = new Map<string, string>()
	const KV = {
		async get(key: string | string[], type?: string) {
			const read = (id: string) => {
				const value = kv.get(id)
				return value === undefined ? null : type === 'json' ? JSON.parse(value) : value
			}
			return Array.isArray(key) ? new Map(key.map((id) => [id, read(id)])) : read(key)
		},
		async put(key: string, value: string) { kv.set(key, value) },
		async delete(key: string) { kv.delete(key) },
	}
	const bucket = createMockR2Bucket()
	const durable = createMockDoNamespace(bucket.bucket)
	const env = {
		SMOL_D1: d1,
		SMOL_KV: KV,
		SMOL_BUCKET: bucket.bucket,
		DURABLE_OBJECT: durable.namespace,
		NATIVE_API_ENABLED: 'true',
		RATE_LIMITER: openRateLimiter,
		SECRET,
		NATIVE_JWT_SECRET: NATIVE_SECRET,
		ADMIN_SECRET,
		CF_API_TOKEN: 'test-cf-token',
		CF_ZONE_ID: 'test-zone-id',
		KALE_WORKER: { readEntries: async () => ({ latestLedger: 1000, archiveAware: true, entries: [] }) },
		SEARCH_QUEUE: { send: async () => {} },
	} as unknown as Env
	createMockUserQuotaNamespace(worker.UserQuotaDO, env)

	async function request(
		path: string,
		opts: { method?: string; body?: unknown; token?: string; cookie?: string; headers?: Record<string, string> } = {},
	) {
		const ctx = createMockExecutionContext()
		const headers: Record<string, string> = { ...opts.headers }
		if (opts.token) headers.Authorization = `Bearer ${opts.token}`
		if (opts.cookie) headers.Cookie = opts.cookie
		if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
		const res = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, {
			method: opts.method ?? 'GET',
			headers,
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
		}), env, ctx.ctx)
		await ctx.flush()
		return res
	}

	async function nativeSignup(key = passkey(), username = 'Pixel') {
		const ch = await request('/v1/ios/auth/challenge', { method: 'POST', body: { purpose: 'signup' } })
		assert.equal(ch.status, 200)
		const nonce = await ch.json() as { challengeId: string; challenge: string }
		const ex = await request('/v1/ios/auth/exchange', {
			method: 'POST',
			body: { type: 'signup', username, challengeId: nonce.challengeId, response: key.registration(nonce.challenge) },
		})
		assert.equal(ex.status, 200, await ex.clone().text())
		const data = await ex.json() as {
			token: string
			expiresAt: string
			user: { address: string; keyId: string; username: string }
		}
		return { ...key, ...data }
	}

	async function nativeSignin(key: ReturnType<typeof passkey>) {
		const ch = await request('/v1/ios/auth/challenge', { method: 'POST', body: { purpose: 'signin' } })
		assert.equal(ch.status, 200)
		const nonce = await ch.json() as { challengeId: string; challenge: string }
		const ex = await request('/v1/ios/auth/exchange', {
			method: 'POST',
			body: { type: 'signin', challengeId: nonce.challengeId, response: key.assertion(nonce.challenge) },
		})
		assert.equal(ex.status, 200, await ex.clone().text())
		return ex.json() as Promise<{ token: string; expiresAt: string; user: { address: string; keyId: string; username: string } }>
	}

	function epoch(): number {
		return Number((db.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').get() as { Epoch: number }).Epoch)
	}

	return { db, hooks, env, request, nativeSignup, nativeSignin, epoch }
}

test('parseUsername enforces canonical rules, NFKC, BiDi/invisible blocking, and reserved names', () => {
	assert.deepEqual(parseUsername('Pixel.42'), { ok: true, username: 'Pixel.42' })
	assert.deepEqual(parseUsername('a_b'), { ok: true, username: 'a_b' })
	assert.deepEqual(parseUsername('  Alice  '), { ok: true, username: 'Alice' })
	assert.deepEqual(parseUsername('Ａｌｉｃｅ'), { ok: true, username: 'Alice' })
	assert.deepEqual(parseUsername('a'.repeat(32)), { ok: true, username: 'a'.repeat(32) })
	assert.deepEqual(parseUsername('Jane Doe'), { ok: true, username: 'Jane Doe' })
	assert.deepEqual(parseUsername('  DJ   Pixel  42 '), { ok: true, username: 'DJ Pixel 42' })
	assert.deepEqual(parseUsername('Ａｌｉｃｅ Ｂ'), { ok: true, username: 'Alice B' })
	assert.deepEqual(parseUsername('ab'), { ok: true, username: 'ab' })
	assert.deepEqual(parseUsername('a b'), { ok: true, username: 'a b' })
	assert.deepEqual(parseUsername(`${'a'.repeat(16)}     ${'b'.repeat(15)}`), { ok: true, username: `${'a'.repeat(16)} ${'b'.repeat(15)}` })

	// Length & type failures
	assert.deepEqual(parseUsername(42), { ok: false, reason: 'type' })
	assert.deepEqual(parseUsername(null), { ok: false, reason: 'type' })
	assert.deepEqual(parseUsername({}), { ok: false, reason: 'type' })
	assert.deepEqual(parseUsername('a'), { ok: false, reason: 'length' })
	assert.deepEqual(parseUsername('  a  '), { ok: false, reason: 'length' })
	assert.deepEqual(parseUsername('a'.repeat(33)), { ok: false, reason: 'length' })
	assert.deepEqual(parseUsername('a'.repeat(200)), { ok: false, reason: 'length' })
	assert.deepEqual(parseUsername('   '), { ok: false, reason: 'length' })

	// Format, invisible, BiDi, non-ASCII whitespace, punctuation-only
	assert.deepEqual(parseUsername('. -'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('has\u3000space'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('emoji🙂x'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('<b>x</b>'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('...'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('_-_'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('alice\u200B'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('alice\u202Ebob'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('\uFEFFalice'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('alice\u00A0'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('alice\t'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('alice\n'), { ok: false, reason: 'format' })
	assert.deepEqual(parseUsername('e\u0301clair'), { ok: false, reason: 'format' })

	// Reserved variants (case- and separator-folded)
	for (const reserved of ['Smol', 'SMOL', 's.m.o.l', 'Deleted_account', 'deleted-account', 'Admin', 'staff', 'system', 'null', 'ad min', 'Deleted account', 'S M O L', 'smol xyz']) {
		assert.deepEqual(parseUsername(reserved), { ok: false, reason: 'reserved' }, `expected reserved: ${reserved}`)
	}

	assert.equal(displayUsername('  legacy name  '), 'legacy name')
	assert.equal(displayUsername('   '), null)
	assert.equal(displayUsername(null), null)
})

test('PATCH /v1/ios/account/username preserves passkey credentials, mirrors live sessions, and is idempotent', async (t) => {
	const h = setup(t)
	const user1 = await h.nativeSignup(passkey(), 'Pixel')
	const secondSession = await h.nativeSignin(user1)
	const thirdSession = await h.nativeSignin(user1)

	// Revoke thirdSession so we verify revoked rows stay untouched.
	const logoutRes = await h.request('/v1/ios/auth/logout', { method: 'POST', token: thirdSession.token })
	assert.equal(logoutRes.status, 204)

	const beforeRow = h.db.prepare('SELECT Username, Key_Id, Passkey_Public_Key FROM Users WHERE "Address" = ?')
		.get(user1.user.address) as { Username: string; Key_Id: string; Passkey_Public_Key: string }
	const startEpoch = h.epoch()

	// Rename with NFKC + outer spaces
	const rename = await h.request('/v1/ios/account/username', {
		method: 'PATCH',
		token: user1.token,
		body: { username: '  Ｐｉｘｅｌ_2  ' },
	})
	assert.equal(rename.status, 200)
	assert.equal(rename.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(rename.headers.get('Set-Cookie'), null)
	const renameBody = await rename.json() as Record<string, unknown>
	assert.equal(renameBody.authenticated, true)
	assert.equal(renameBody.address, user1.user.address)
	assert.equal(renameBody.keyId, user1.user.keyId)
	assert.equal(renameBody.username, 'Pixel_2')
	assert.equal(renameBody.changed, true)

	// Passkey columns preserved byte-for-byte; no mixtape involvement -> epoch unchanged
	const afterRow = h.db.prepare('SELECT Username, Key_Id, Passkey_Public_Key FROM Users WHERE "Address" = ?')
		.get(user1.user.address) as { Username: string; Key_Id: string; Passkey_Public_Key: string }
	assert.equal(afterRow.Username, 'Pixel_2')
	assert.equal(afterRow.Key_Id, beforeRow.Key_Id)
	assert.equal(afterRow.Passkey_Public_Key, beforeRow.Passkey_Public_Key)
	assert.equal(h.epoch(), startEpoch, 'no mixtape involvement keeps MixtapeState.Epoch steady')

	// Second active session sees the rename immediately; revoked row stayed 'Pixel'
	const sess2 = await h.request('/v1/ios/session', { token: secondSession.token })
	assert.equal(sess2.status, 200)
	assert.equal((await sess2.json() as { username: string }).username, 'Pixel_2')
	const revokedSnapshot = h.db.prepare('SELECT username FROM NativeSessions WHERE revoked_at IS NOT NULL').get() as { username: string }
	assert.equal(revokedSnapshot.username, 'Pixel')

	// Idempotent same-name retry: 200, changed: false, no composite-unique error, no purge
	purgedTagBatches.length = 0
	const retry = await h.request('/v1/ios/account/username', {
		method: 'PATCH',
		token: user1.token,
		body: { username: 'Pixel_2' },
	})
	assert.equal(retry.status, 200)
	assert.equal((await retry.json() as { changed: boolean }).changed, false)
	assert.equal(purgedTagBatches.length, 0)

	// Sign-in snapshot lagging behind rename still resolves live Users.Username via requireNativeAuth join
	h.db.prepare('UPDATE NativeSessions SET username = ? WHERE address = ? AND revoked_at IS NULL')
		.run('StaleSnapshot', user1.user.address)
	const liveCheck = await h.request('/v1/ios/session', { token: user1.token })
	assert.equal((await liveCheck.json() as { username: string }).username, 'Pixel_2')
})

test('PATCH /account/username backfills missing legacy Users row, updates GET /session live without Set-Cookie, and allows duplicate names', async (t) => {
	const h = setup(t)
	const legacyAddr = derivePasskeyKitContractId(Buffer.from('legacy-no-row-cred'))
	const otherAddr = derivePasskeyKitContractId(Buffer.from('other-user-cred'))
	const token = await createAuthToken(legacyAddr, SECRET, 'Smol', { db: h.db })
	const otherToken = await createAuthToken(otherAddr, SECRET, 'Initial', { db: h.db })

	// Before backfill: GET /session returns username: null (not 'Smol')
	const beforeSess = await h.request('/session', { cookie: `smol_token=${token}` })
	assert.equal(beforeSess.status, 200)
	assert.deepEqual(await beforeSess.json(), {
		authenticated: true,
		contractId: legacyAddr,
		keyId: 'test-key-id',
		username: null,
	})

	// Backfill via PATCH /account/username (with allowed origin)
	const patch = await h.request('/account/username', {
		method: 'PATCH',
		cookie: `smol_token=${token}`,
		headers: { Origin: 'https://smol.xyz' },
		body: { username: 'LegacyHero' },
	})
	assert.equal(patch.status, 200)
	assert.equal(patch.headers.get('Set-Cookie'), null)
	assert.equal(patch.headers.get('Cache-Control'), 'private, no-store')
	assert.deepEqual(await patch.json(), {
		authenticated: true,
		contractId: legacyAddr,
		keyId: 'test-key-id',
		username: 'LegacyHero',
		changed: true,
	})

	// Row created with NULL passkey columns
	const created = h.db.prepare('SELECT Username, Key_Id, Passkey_Public_Key FROM Users WHERE "Address" = ?')
		.get(legacyAddr) as { Username: string; Key_Id: string | null; Passkey_Public_Key: string | null }
	assert.deepEqual({ ...created }, { Username: 'LegacyHero', Key_Id: null, Passkey_Public_Key: null })

	// Existing pre-rename cookie now gets the live name from GET /session
	const afterSess = await h.request('/session', { cookie: `smol_token=${token}` })
	assert.equal((await afterSess.json() as { username: string | null }).username, 'LegacyHero')

	// Non-unique: second user can also pick 'LegacyHero'
	const dup = await h.request('/account/username', {
		method: 'PATCH',
		token: otherToken,
		body: { username: 'LegacyHero' },
	})
	assert.equal(dup.status, 200)
	assert.equal((await dup.json() as { username: string }).username, 'LegacyHero')
})

test('auth channel isolation, origin checks, validation errors, and deletion/logout commit races', async (t) => {
	const h = setup(t)
	const nativeUser = await h.nativeSignup(passkey(), 'RaceUser')
	const webAddr = derivePasskeyKitContractId(Buffer.from('web-race-cred'))
	const webToken = await createAuthToken(webAddr, SECRET, 'WebUser', { db: h.db })
	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(webAddr, 'WebUser')

	// Missing auth
	assert.equal((await h.request('/account/username', { method: 'PATCH', body: { username: 'ValidName' } })).status, 401)
	assert.equal((await h.request('/v1/ios/account/username', { method: 'PATCH', body: { username: 'ValidName' } })).status, 401)

	// Cross-channel tokens rejected
	assert.equal((await h.request('/account/username', { method: 'PATCH', token: nativeUser.token, body: { username: 'ValidName' } })).status, 401)
	assert.equal((await h.request('/v1/ios/account/username', { method: 'PATCH', token: webToken, body: { username: 'ValidName' } })).status, 401)
	assert.equal((await h.request('/account/username', { method: 'PATCH', token: ADMIN_SECRET, body: { username: 'ValidName' } })).status, 401)

	// Foreign/array/null audience, whitespace key, and non-contract sub web JWTs rejected
	const arrayAud = await sign({ sub: webAddr, key: 'k', aud: ['other'], exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)
	assert.equal((await h.request('/account/username', { method: 'PATCH', token: arrayAud, body: { username: 'ValidName' } })).status, 401)
	const nullAud = await sign({ sub: webAddr, key: 'k', aud: null, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)
	assert.equal((await h.request('/account/username', { method: 'PATCH', token: nullAud, body: { username: 'ValidName' } })).status, 401)
	const blankKey = await sign({ sub: webAddr, key: '   ', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)
	assert.equal((await h.request('/account/username', { method: 'PATCH', token: blankKey, body: { username: 'ValidName' } })).status, 401)
	const badSub = await sign({ sub: 'not-a-contract', key: 'k', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET)
	assert.equal((await h.request('/session', { cookie: `smol_token=${badSub}` })).status, 200)
	assert.equal(((await (await h.request('/session', { cookie: `smol_token=${badSub}` })).json()) as { authenticated: boolean }).authenticated, false)

	// Cookie-authenticated web PATCH requires present allowlisted Origin
	const missingOrigin = await h.request('/account/username', {
		method: 'PATCH',
		cookie: `smol_token=${webToken}`,
		body: { username: 'ValidName' },
	})
	assert.equal(missingOrigin.status, 403)
	assert.equal(missingOrigin.headers.get('Cache-Control'), 'private, no-store')

	// Disallowed Origin on cookie-authenticated web PATCH rejected
	const badOrigin = await h.request('/account/username', {
		method: 'PATCH',
		cookie: `smol_token=${webToken}`,
		headers: { Origin: 'https://evil.example' },
		body: { username: 'ValidName' },
	})
	assert.equal(badOrigin.status, 403)
	assert.equal(badOrigin.headers.get('Cache-Control'), 'private, no-store')

	// Non-JSON Content-Type rejected (415) & forbidden identity fields rejected (400)
	const nonJsonCtx = createMockExecutionContext()
	const nonJsonRes = await worker.app.fetch(new Request('https://api.smol.xyz/account/username', {
		method: 'PATCH',
		headers: { Authorization: `Bearer ${webToken}`, 'Content-Type': 'text/plain' },
		body: JSON.stringify({ username: 'ValidName' }),
	}), h.env, nonJsonCtx.ctx)
	await nonJsonCtx.flush()
	assert.equal(nonJsonRes.status, 415)

	const forbiddenKey = await h.request('/account/username', {
		method: 'PATCH',
		token: webToken,
		body: { username: 'ValidName', address: webAddr },
	})
	assert.equal(forbiddenKey.status, 400)

	// Cross-tab account mismatch precondition returns 409 SESSION_MISMATCH without writing
	const otherAddr = derivePasskeyKitContractId(Buffer.from('precondition-other-cred'))
	const mismatch = await h.request('/account/username', {
		method: 'PATCH',
		token: webToken,
		body: { username: 'ValidName', expectedContractId: otherAddr, expectedKeyId: 'test-key-id' },
	})
	assert.equal(mismatch.status, 409)
	assert.deepEqual(await mismatch.json(), { error: 'Account session changed', code: 'SESSION_MISMATCH' })
	assert.equal(
		(h.db.prepare('SELECT Username FROM Users WHERE "Address" = ?').get(webAddr) as { Username: string }).Username,
		'WebUser',
	)

	// Reserved/invalid names return 400 INVALID_USERNAME + reason
	const badName = await h.request('/v1/ios/account/username', {
		method: 'PATCH',
		token: nativeUser.token,
		body: { username: 'Deleted_account' },
	})
	assert.equal(badName.status, 400)
	assert.deepEqual(await badName.json(), { error: 'Invalid username', code: 'INVALID_USERNAME', reason: 'reserved' })

	// Native signup rejects reserved name with existing INVALID_USERNAME contract
	const ch = await h.request('/v1/ios/auth/challenge', { method: 'POST', body: { purpose: 'signup' } })
	const nonce = await ch.json() as { challengeId: string; challenge: string }
	const k = passkey()
	const badSignup = await h.request('/v1/ios/auth/exchange', {
		method: 'POST',
		body: { type: 'signup', username: 'Smol', challengeId: nonce.challengeId, response: k.registration(nonce.challenge) },
	})
	assert.equal(badSignup.status, 400)
	assert.deepEqual(await badSignup.json(), { error: 'Invalid username', code: 'INVALID_USERNAME' })

	// Deletion race on web PATCH: account deleted between middleware and batch
	h.hooks.onStatement = (sql) => {
		if (!sql.includes('INSERT INTO Users')) return
		h.hooks.onStatement = undefined
		h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'deleted', ?)").run(webAddr, new Date().toISOString())
		h.db.prepare("UPDATE Users SET Username = 'Deleted account' WHERE \"Address\" = ?").run(webAddr)
	}
	const racedWeb = await h.request('/account/username', {
		method: 'PATCH',
		token: webToken,
		body: { username: 'Resurrected' },
	})
	assert.equal(racedWeb.status, 403)
	assert.deepEqual(await racedWeb.json(), { error: 'Account unavailable', code: 'ACCOUNT_UNAVAILABLE' })
	assert.equal(
		(h.db.prepare('SELECT Username FROM Users WHERE "Address" = ?').get(webAddr) as { Username: string }).Username,
		'Deleted account',
	)

	// Logout race on native PATCH (even when submitting the ALREADY stored name!):
	// must return 401 and leave ALL NativeSessions snapshots untouched (including stale sibling & expired rows).
	const sibling = await h.nativeSignin(nativeUser)
	h.db.prepare('UPDATE NativeSessions SET username = ? WHERE address = ?').run('SiblingStale', nativeUser.user.address)
	h.db.prepare(`INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
		.run('expired-sid', nativeUser.user.address, nativeUser.user.keyId, 'ExpiredStale', '2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z')
	h.hooks.onStatement = (sql) => {
		if (!sql.includes('INSERT INTO Users')) return
		h.hooks.onStatement = undefined
		h.db.prepare('UPDATE NativeSessions SET revoked_at = ? WHERE address = ?').run(new Date().toISOString(), nativeUser.user.address)
	}
	const racedNative = await h.request('/v1/ios/account/username', {
		method: 'PATCH',
		token: sibling.token,
		body: { username: 'RaceUser' },
	})
	assert.equal(racedNative.status, 401)
	assert.equal(
		(h.db.prepare('SELECT Username FROM Users WHERE "Address" = ?').get(nativeUser.user.address) as { Username: string }).Username,
		'RaceUser',
	)
	const sessionNames = (h.db.prepare('SELECT DISTINCT username FROM NativeSessions WHERE address = ?').all(nativeUser.user.address) as Array<{ username: string }>).map((r) => r.username).sort()
	assert.deepEqual(sessionNames, ['ExpiredStale', 'SiblingStale'], 'refused native rename must not mutate any NativeSessions row')
})

test('rename conditionally bumps MixtapeState.Epoch, purges expected cache tags, and hydrates public Username everywhere', async (t) => {
	const h = setup(t)
	const curator = derivePasskeyKitContractId(Buffer.from('curator-cred'))
	const guestArtist = derivePasskeyKitContractId(Buffer.from('guest-artist-cred'))
	const unnamedArtist = derivePasskeyKitContractId(Buffer.from('unnamed-artist-cred'))
	const deletedArtist = derivePasskeyKitContractId(Buffer.from('deleted-artist-cred'))

	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(curator, 'CuratorOne')
	h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(guestArtist, 'GuestOld')
	// deletedArtist has NO Users row but IS deleted in AccountStatus -> must show 'Deleted account'
	h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'deleted', ?)").run(deletedArtist, new Date().toISOString())

	h.db.prepare('INSERT INTO Smols (Id, Title, Song_1, Public, "Address") VALUES (?, ?, ?, 1, ?)').run('s1', 'Song 1', 'm1', guestArtist)
	h.db.prepare('INSERT INTO Smols (Id, Title, Song_1, Public, "Address") VALUES (?, ?, ?, 1, ?)').run('s2', 'Song 2', 'm2', unnamedArtist)
	h.db.prepare('INSERT INTO Smols (Id, Title, Song_1, Public, "Address") VALUES (?, ?, ?, 1, ?)').run('s3', 'Song 3', 'm3', deletedArtist)
	h.db.prepare('INSERT INTO Playlists (Id, Title) VALUES (?, ?)').run('s1', 'Holiday')
	h.db.prepare('INSERT INTO Mixtapes (Id, Title, Desc, Smols, "Address", Visibility) VALUES (?, ?, ?, ?, ?, ?)')
		.run('mx1', 'Mix 1', 'Nice mix', 's1,s2,s3', curator, 'public')
	h.db.prepare('INSERT INTO MixtapeDrafts ("Address", Title, Desc, Smols, Updated_At) VALUES (?, ?, ?, ?, ?)')
		.run(curator, 'Draft 1', '', 's1,s2', new Date().toISOString())

	// Public web feed GET / returns Username (named, null, and 'Deleted account')
	const feed = await h.request('/')
	assert.equal(feed.status, 200)
	const feedBody = await feed.json() as { smols: Array<{ Id: string; Username: string | null }> }
	const byId = new Map(feedBody.smols.map((s) => [s.Id, s.Username]))
	assert.equal(byId.get('s1'), 'GuestOld')
	assert.equal(byId.get('s2'), null)
	assert.equal(byId.get('s3'), 'Deleted account')

	// Public GET /mixtapes (bare array) & GET /mixtapes/:id & GET /mixtapes/draft include Username
	const mixes = await h.request('/mixtapes')
	assert.equal(mixes.status, 200)
	const mixesBody = await mixes.json() as Array<{ Id: string; Username: string | null }>
	assert.equal(mixesBody[0].Username, 'CuratorOne')

	const detail = await h.request('/mixtapes/mx1')
	assert.equal(detail.status, 200)
	const detailBody = await detail.json() as { Username: string | null; Smols: Array<{ Id: string; Username: string | null }> }
	assert.equal(detailBody.Username, 'CuratorOne')
	assert.deepEqual(
		detailBody.Smols.map((s) => [s.Id, s.Username]),
		[['s1', 'GuestOld'], ['s2', null], ['s3', 'Deleted account']],
	)

	const curatorToken = await createAuthToken(curator, SECRET, 'CuratorOne', { db: h.db })
	const draft = await h.request('/mixtapes/draft', { token: curatorToken })
	assert.equal(draft.status, 200)
	const draftBody = await draft.json() as { Smols: Array<{ Id: string; Username: string | null }> }
	assert.deepEqual(draftBody.Smols.map((s) => [s.Id, s.Username]), [['s1', 'GuestOld'], ['s2', null]])

	// Guest artist (in someone else's mixtape + public song + playlist) renames -> epoch bumps + purges tags
	const guestToken = await createAuthToken(guestArtist, SECRET, 'GuestOld', { db: h.db })
	const epochBefore = h.epoch()
	purgedTagBatches.length = 0
	const renameGuest = await h.request('/account/username', {
		method: 'PATCH',
		token: guestToken,
		body: { username: 'GuestNew' },
	})
	assert.equal(renameGuest.status, 200)
	assert.equal(h.epoch(), epochBefore + 1, 'song in MixtapeMember triggers MixtapeState.Epoch bump')
	const allPurged = purgedTagBatches.flat()
	assert.ok(allPurged.includes(`artist:${encodeURIComponent(guestArtist)}:smols`))
	assert.ok(allPurged.includes('public-smols'))
	assert.ok(allPurged.includes('mixtapes'))
	assert.ok(allPurged.some((tag) => tag.startsWith('playlist:')))

	// Verify updated detail reflects GuestNew immediately
	const detailAfter = await h.request('/mixtapes/mx1')
	const detailAfterBody = await detailAfter.json() as { Smols: Array<{ Id: string; Username: string | null }> }
	assert.equal(detailAfterBody.Smols.find((s) => s.Id === 's1')?.Username, 'GuestNew')
})

test('GET /mixtapes chunks Username lookups cleanly beyond 90 distinct owners', async (t) => {
	const h = setup(t)
	for (let i = 0; i < 95; i += 1) {
		const addr = derivePasskeyKitContractId(Buffer.from(`bulk-owner-${i}`))
		h.db.prepare('INSERT INTO Users ("Address", Username) VALUES (?, ?)').run(addr, `Owner_${i}`)
		const trackIds: string[] = []
		for (let k = 0; k < 3; k += 1) {
			const sid = `bulk-s-${i}-${k}`
			trackIds.push(sid)
			h.db.prepare('INSERT INTO Smols (Id, Title, Song_1, Public, "Address") VALUES (?, ?, ?, 1, ?)')
				.run(sid, `Song ${i}-${k}`, `m-${i}-${k}`, addr)
		}
		h.db.prepare('INSERT INTO Mixtapes (Id, Title, Desc, Smols, "Address", Visibility) VALUES (?, ?, ?, ?, ?, ?)')
			.run(`bulk-mx-${i}`, `Mix ${i}`, `Desc ${i}`, trackIds.join(','), addr, 'public')
	}

	const res = await h.request('/mixtapes')
	assert.equal(res.status, 200)
	const list = await res.json() as Array<{ Id: string; Username: string | null }>
	assert.equal(list.length, 95)
	assert.ok(list.every((m) => typeof m.Username === 'string' && m.Username.startsWith('Owner_')))
})

test('D1 outage on GET /session returns private 503 without clearing cookie, and deleted missing-row creators show Deleted account on artist, playlist, and detail', async (t) => {
	const h = setup(t)
	const addr = derivePasskeyKitContractId(Buffer.from('session-d1-outage-cred'))
	const token = await createAuthToken(addr, SECRET, 'UserBeforeOutage', { db: h.db })

	h.hooks.onStatement = () => { throw new Error('D1 temporarily unavailable') }
	const outage = await h.request('/session', { cookie: `smol_token=${token}` })
	h.hooks.onStatement = undefined
	assert.equal(outage.status, 503)
	assert.equal(outage.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(outage.headers.get('CDN-Cache-Control'), 'no-store')
	assert.match(outage.headers.get('Vary') ?? '', /Cookie,\s*Authorization/)
	assert.equal(outage.headers.get('Set-Cookie'), null)

	// Deleted creator with NO Users row and one retained minted song in a playlist
	const deletedAddr = derivePasskeyKitContractId(Buffer.from('deleted-missing-row-cred'))
	const smolId = 'd'.repeat(64)
	h.db.prepare("INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, 'deleted', ?)").run(deletedAddr, new Date().toISOString())
	h.db.prepare('INSERT INTO Smols (Id, Title, Song_1, Public, "Address", Mint_Token) VALUES (?, ?, ?, 1, ?, ?)')
		.run(smolId, 'Minted Song', 'm-del', deletedAddr, 'CMINTTOKEN')
	h.db.prepare('INSERT INTO Playlists (Id, Title) VALUES (?, ?)').run(smolId, 'SolePlaylist')

	const artistRes = await h.request(`/artists/${deletedAddr}/smols`)
	assert.equal(artistRes.status, 200)
	const artistBody = await artistRes.json() as { artist: { Username: string; Address: string } | null }
	assert.deepEqual(artistBody.artist, { Username: 'Deleted account', Address: deletedAddr })

	const playlistRes = await h.request('/playlist/SolePlaylist')
	assert.equal(playlistRes.status, 200)
	const playlistBody = await playlistRes.json() as { users: Array<{ Username: string; Address: string }> }
	assert.deepEqual(playlistBody.users, [{ Username: 'Deleted account', Address: deletedAddr }])

	const detailRes = await h.request(`/${smolId}?no_view=1`)
	assert.equal(detailRes.status, 200)
	const detailBody = await detailRes.json() as { d1: { Username?: string } }
	assert.equal(detailBody.d1.Username, 'Deleted account')
})
