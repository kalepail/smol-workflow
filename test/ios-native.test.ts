import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { sign, decode } from 'hono/jwt'
import { xdr } from '@stellar/stellar-sdk/base'
import { contractDataKey, storageKey } from '../src/utils/chain'
import { challengeLimiterKey, issueAuthChallenge, prepareAuthChallenge } from '../src/utils/auth-challenges'
import { pruneAuthRecords } from '../src/utils/auth-prune'
import { nativeSigningKey } from '../src/middleware/native-auth'
import {
	createAuthToken, createMockDoNamespace, createMockEdgeCache, createMockExecutionContext,
	createMockR2Bucket, createMockUserQuotaNamespace, createSqliteD1, installCloudflareStubs, FAKE_PNG_B64,
	openRateLimiter,
} from './helpers/harness'
import { createPasskeyFixture as passkey } from './helpers/passkeys'

const origin = 'https://smol.xyz'
const secret = 'web-fixture-key'
const nativeSecret = 'native-fixture-key'
const adminSecret = 'admin-fixture-key'
const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const migration = readFileSync(new URL('../migrations/0005_ios_native.sql', import.meta.url), 'utf8')
const wireMigration = readFileSync(new URL('../migrations/0006_ios_wire_fixes.sql', import.meta.url), 'utf8')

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
	const workflows = new Map<string, { status: string; payload: WorkflowParams }>()
	const messages: SearchQueueMessage[] = []
	const environment = {
		SMOL_D1: d1, SMOL_KV: KV, SMOL_BUCKET: bucket.bucket, DURABLE_OBJECT: durable.namespace,
		NATIVE_API_ENABLED: 'true', RATE_LIMITER: openRateLimiter,
		SECRET: secret, NATIVE_JWT_SECRET: nativeSecret, ADMIN_SECRET: adminSecret,
		KALE_WORKER: { readEntries: async () => ({ latestLedger: 1000, archiveAware: true, entries: [] }) },
		WORKFLOW: {
			async create({ id, params }: { id: string; params: WorkflowParams }) {
				if (workflows.has(id)) throw new Error('instance.already_exists')
				workflows.set(id, { status: 'running', payload: params })
				return this.get(id)
			},
			async get(id: string) {
				const instance = workflows.get(id)
				if (!instance) throw new Error('instance.not_found')
				return { status: async () => ({ status: instance.status }), terminate: async () => { instance.status = 'terminated' } }
			},
		},
		SEARCH_QUEUE: { send: async (message: SearchQueueMessage) => { messages.push(message) } },
	} as unknown as Env
	const quota = createMockUserQuotaNamespace(worker.UserQuotaDO, environment)

	async function request(path: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
		const context = createMockExecutionContext()
		const res = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, {
			method: opts.method ?? 'GET',
			headers: { ...opts.headers, ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
				...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
		}), environment, context.ctx)
		await context.flush()
		return res
	}

	async function challenge(purpose: string, token?: string, channel = '/v1/ios') {
		const res = await request(`${channel}/auth/challenge`, { method: 'POST', token, body: { purpose } })
		assert.equal(res.status, 200, await res.clone().text())
		return res.json() as Promise<{ challengeId: string; challenge: string; rpId: string; expiresAt: string }>
	}

	async function signup(key = passkey(), username = 'Pixel') {
		const nonce = await challenge('signup')
		const res = await request('/v1/ios/auth/exchange', { method: 'POST',
			body: { type: 'signup', username, challengeId: nonce.challengeId, response: key.registration(nonce.challenge) } })
		assert.equal(res.status, 200, await res.clone().text())
		const { token, expiresAt, user } = await res.json() as {
			token: string; expiresAt: string; user: { address: string; keyId: string; username: string }
		}
		return { ...key, token, expiresAt, user }
	}

	function smol(id: string, owner: string, song = `${id}-music`, isPublic = 1, minted?: string) {
		db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Public, Mint_Token) VALUES (?, ?, ?, ?, ?, ?)')
			.run(id, id, owner, song, isPublic, minted ?? null)
	}
	return { db, d1, hooks, environment, request, challenge, signup, smol, workflows, messages, bucket, kv, durable, quota }
}

test('native migrations preserve address-only users and match the fresh schema', () => {
	const upgraded = new DatabaseSync(':memory:')
	const fresh = new DatabaseSync(':memory:')
	try {
		upgraded.exec(`CREATE TABLE Users (Username TEXT NOT NULL, Address TEXT NOT NULL, UNIQUE(Username, Address));
			CREATE UNIQUE INDEX idx_users_address_unique ON Users(Address);
			INSERT INTO Users VALUES ('Legacy', 'legacy-address');`)
		upgraded.exec(migration)
		upgraded.exec(wireMigration)
		fresh.exec(schema)
		const tables = ['Users', 'AuthChallenges', 'NativeSessions', 'AccountStatus', 'PendingSmols',
			'GenerationReceipts', 'UserReports', 'BlockedUsers', 'ContentModeration', 'DevicePushTokens',
			'AccountDeletionReceipts', 'AccountDeletionCleanup', 'PlayReceipts', 'ViewReceipts']
		for (const table of tables) {
			assert.deepEqual(fresh.prepare(`PRAGMA table_info(${table})`).all(), upgraded.prepare(`PRAGMA table_info(${table})`).all(), table)
		}
		assert.equal(upgraded.prepare('SELECT Key_Id FROM Users').get()?.Key_Id, null)
	} finally {
		upgraded.close()
		fresh.close()
	}
})

test('challenge service enforces expiry, channel, subject, operation and atomic single use', async (t) => {
	const { db, d1 } = setup(t)
	const bound = { purpose: 'delete-account', channel: 'native', subject: 'alice', operation: 'delete-account' } as const
	const issued = await issueAuthChallenge(d1, bound)
	assert.equal(Buffer.from(issued.challenge, 'base64url').length, 32)
	assert.equal(issued.rpId, 'smol.xyz')
	const response = passkey().assertion(issued.challenge)
	for (const scope of [{ channel: 'web' }, { purpose: 'signin' }, { subject: 'bob' }, { operation: 'other' }] as const) {
		await assert.rejects(prepareAuthChallenge(d1, response, { ...bound, ...scope }, { challengeId: issued.challengeId }))
	}
	for (const challengeId of [undefined, '', crypto.randomUUID()]) {
		await assert.rejects(prepareAuthChallenge(d1, response, bound, { challengeId }), 'the issued id is required')
	}
	const prepare = () => prepareAuthChallenge(d1, response, bound, { challengeId: issued.challengeId })
	const proofs = await Promise.all([prepare(), prepare()])
	assert.deepEqual((await Promise.allSettled(proofs.map((proof) => proof.consume()))).map((outcome) => outcome.status).sort(),
		['fulfilled', 'rejected'])
	const expired = await issueAuthChallenge(d1, bound)
	db.prepare("UPDATE AuthChallenges SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expired.challengeId)
	await assert.rejects(prepareAuthChallenge(d1, passkey().assertion(expired.challenge), bound, { challengeId: expired.challengeId }))
})

test('hourly auth pruning removes expired challenges and old sessions with their push tokens', async (t) => {
	const { db, d1 } = setup(t)
	const now = Date.now()
	const day = 24 * 60 * 60_000
	const timestamp = (days: number) => new Date(now + days * day).toISOString()
	const issue = () => issueAuthChallenge(d1, { purpose: 'signin', channel: 'native' })
	const expired = await issue()
	const valid = await issue()
	db.prepare('UPDATE AuthChallenges SET expires_at = ? WHERE id = ?').run(timestamp(-1), expired.challengeId)

	const sessions = [
		['expired-old', -31, null], ['revoked-old', 1, -31],
		['expired-recent', -1, null], ['revoked-recent', 1, -1], ['active', 1, null],
	] as const
	const session = db.prepare(`INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at, revoked_at)
		VALUES (?, 'alice', 'key', 'Alice', ?, ?, ?)`)
	const token = db.prepare(`INSERT INTO DevicePushTokens (id, address, device_token, session_id, created_at, updated_at)
		VALUES (?, 'alice', 'token', ?, ?, ?)`)
	for (const [sid, expires, revoked] of sessions) {
		session.run(sid, timestamp(-35), timestamp(expires), revoked === null ? null : timestamp(revoked))
		token.run(sid, sid, timestamp(-35), timestamp(-35))
	}

	await pruneAuthRecords(d1, now)
	assert.equal(db.prepare('SELECT id FROM AuthChallenges').get()?.id, valid.challengeId)
	for (const [table, key] of [['NativeSessions', 'sid'], ['DevicePushTokens', 'id']] as const) {
		assert.deepEqual(db.prepare(`SELECT ${key} AS k FROM ${table} ORDER BY ${key}`).all().map(({ k }) => k),
			['active', 'expired-recent', 'revoked-recent'])
	}
	const webScope = { purpose: 'signin', channel: 'web' } as const
	await assert.rejects(prepareAuthChallenge(d1, passkey().assertion(expired.challenge), webScope, { challengeId: expired.challengeId }))
	const unissued = Buffer.alloc(32, 42).toString('base64url')
	await assert.rejects(prepareAuthChallenge(d1, passkey().assertion(unissued), webScope, { challengeId: crypto.randomUUID() }))
})

test('native signing key is trimmed and cannot alias either web or admin credentials', () => {
	const env = { SECRET: ' web-key ', ADMIN_SECRET: 'admin-key' } as Env
	for (const candidate of [' ', 'web-key', ' web-key ', ' admin-key ']) {
		assert.equal(nativeSigningKey({ ...env, NATIVE_JWT_SECRET: candidate }), undefined)
	}
	assert.equal(nativeSigningKey({ ...env, NATIVE_JWT_SECRET: ' native-key ' }), 'native-key')
})

test('web login accepts only an issued web challenge, once, from an approved passkey origin', async (t) => {
	const h = setup(t)
	const web = async (challenge: string, challengeId?: string, from = origin) => {
		const key = passkey()
		return h.request('/login', {
			method: 'POST', headers: { Origin: from },
			body: { type: 'create', contractId: key.address, keyId: key.keyId, username: 'Web', challengeId,
				response: key.registration(challenge, { origin: from }) },
		})
	}
	const unissued = randomBytes(32).toString('base64url')
	assert.equal((await web(unissued)).status, 400)
	assert.equal((await web(unissued, crypto.randomUUID())).status, 400)
	const native = await h.challenge('signup')
	assert.equal((await web(native.challenge, native.challengeId)).status, 400, 'a native challenge never signs a web login')
	const fresh = await h.challenge('signup', undefined, '')
	assert.equal((await web(fresh.challenge)).status, 400, 'the challenge id is required')
	assert.equal((await web(fresh.challenge, fresh.challengeId)).status, 200)
	assert.equal((await web(fresh.challenge, fresh.challengeId)).status, 400, 'a challenge signs one login')
	const noot = await h.challenge('signup', undefined, '')
	assert.equal((await web(noot.challenge, noot.challengeId, 'https://noot.smol.xyz')).status, 200, 'every approved passkey origin can log in')
	const foreign = await h.challenge('signup', undefined, '')
	assert.equal((await web(foreign.challenge, foreign.challengeId, 'https://evil.example')).status, 400)
})

function strictChallengeLimiter(t: TestContext, h: ReturnType<typeof setup>) {
	const limiter = createMockUserQuotaNamespace(worker.RateLimiterDO)
	h.environment.RATE_LIMITER = limiter.namespace as unknown as Env['RATE_LIMITER']
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 12) })
	const issue = (path: string, ip = '203.0.113.7') => h.request(path, {
		method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: { purpose: 'signin' },
	})
	return { limiter, issue }
}

const challengePaths = ['/auth/challenge', '/v1/ios/auth/challenge']

test('challenge issuance: web and native share one exact per-IP burst count with a real Retry-After', async (t) => {
	const h = setup(t)
	const { issue } = strictChallengeLimiter(t, h)
	for (let i = 0; i < 10; i++) {
		assert.equal((await issue(challengePaths[i % 2])).status, 200, `request ${i + 1} of the burst`)
		t.mock.timers.tick(500)
	}
	const limited = await issue('/v1/ios/auth/challenge')
	assert.equal(limited.status, 429)
	assert.equal(await limited.text(), 'Too many passkey challenges; try again shortly')
	assert.equal(limited.headers.get('Retry-After'), '5', 'the oldest of the ten leaves the 10 s window in 5 s')
	assert.equal((await issue('/auth/challenge')).status, 429, 'the web endpoint shares the native count')
	assert.equal((await issue('/auth/challenge', '198.51.100.9')).status, 200, 'other clients are unaffected')
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM AuthChallenges').get()?.n, 11, 'a limited request writes nothing')

	t.mock.timers.tick(4_999)
	const edge = await issue('/auth/challenge')
	assert.equal(edge.status, 429, 'one millisecond before the slot frees')
	assert.equal(edge.headers.get('Retry-After'), '1')
	t.mock.timers.tick(1)
	assert.equal((await issue('/auth/challenge')).status, 200, 'the slot frees exactly when Retry-After ends')
	const slid = await issue('/v1/ios/auth/challenge')
	assert.equal(slid.status, 429, 'the window slides one hit at a time')
	assert.equal(slid.headers.get('Retry-After'), '1', 'the next hit leaves 500 ms later, rounded up')
	t.mock.timers.tick(500)
	assert.equal((await issue('/v1/ios/auth/challenge')).status, 200)
})

test('challenge issuance: the sustained 10-minute window slides and an idle key leaves no storage', async (t) => {
	const h = setup(t)
	const { limiter, issue } = strictChallengeLimiter(t, h)
	const first = Date.now()
	for (let i = 0; i < 60; i++) {
		assert.equal((await issue(challengePaths[i % 2])).status, 200, `request ${i + 1} at one per second`)
		t.mock.timers.tick(1_000)
	}
	const limited = await issue('/auth/challenge')
	assert.equal(limited.status, 429)
	assert.equal(limited.headers.get('Retry-After'), '540', 'the first hit leaves the 10-minute window in 540 s')

	t.mock.timers.tick(540_000 - 1)
	assert.equal((await issue('/v1/ios/auth/challenge')).status, 429)
	t.mock.timers.tick(1)
	assert.equal(Date.now(), first + 600_000)
	assert.equal((await issue('/v1/ios/auth/challenge')).status, 200, 'the 10-minute slot frees on time')
	const next = await issue('/auth/challenge')
	assert.equal(next.status, 429, 'only one hit left the window')
	assert.equal(next.headers.get('Retry-After'), '1')

	const name = 'auth-challenge:203.0.113.7'
	const instance = limiter.getInstance(name) as InstanceType<typeof worker.RateLimiterDO>
	const tables = () => limiter.instances.get(name)!.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()
	assert.equal(limiter.getAlarm(name), first + 600_000 + 600_000, 'the alarm follows the newest admitted hit')
	await instance.alarm()
	assert.equal(tables().length, 2, 'an early alarm keeps hits and metadata that are still in the window')
	assert.equal(limiter.getAlarm(name), first + 1_200_000)
	t.mock.timers.tick(600_000)
	await instance.alarm()
	assert.deepEqual(tables(), [], 'the alarm deletes the idle key')
	assert.equal(limiter.getAlarm(name), null)
	assert.equal((await issue('/auth/challenge')).status, 200, 'a wiped key starts a fresh count')
})

test('challenge limiter keys IPv4 by address and IPv6 by /64', () => {
	assert.equal(challengeLimiterKey('203.0.113.7'), '203.0.113.7')
	assert.equal(challengeLimiterKey(undefined), 'unknown')
	for (const ip of ['2001:db8:1:2::1', '2001:0DB8:0001:0002:ffff:eeee:dddd:cccc', '2001:db8:1:2::']) {
		assert.equal(challengeLimiterKey(ip), '2001:db8:1:2::/64', ip)
	}
	assert.equal(challengeLimiterKey('2001:db8::1'), '2001:db8:0:0::/64')
	assert.equal(challengeLimiterKey('::1'), '0:0:0:0::/64')
	assert.notEqual(challengeLimiterKey('2001:db8:1:3::1'), challengeLimiterKey('2001:db8:1:2::1'))
	assert.equal(challengeLimiterKey('::ffff:203.0.113.7'), '::ffff:203.0.113.7')
})

test('challenge issuance fails open when the limiter throws or stalls', async (t) => {
	const h = setup(t)
	const errors = t.mock.method(console, 'error', () => {})
	const issue = (path: string) => h.request(path, { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.7' }, body: { purpose: 'signup' } })

	h.environment.RATE_LIMITER = { idFromName: () => { throw new Error('namespace unavailable') } } as unknown as Env['RATE_LIMITER']
	assert.equal((await issue('/auth/challenge')).status, 200)
	h.environment.RATE_LIMITER = { idFromName: (name: string) => name,
		get: () => ({ take: async () => { throw new Error('Durable Object reset') } }) } as unknown as Env['RATE_LIMITER']
	assert.equal((await issue('/v1/ios/auth/challenge')).status, 200)

	let stalled = false
	h.environment.RATE_LIMITER = { idFromName: (name: string) => name,
		get: () => ({ take: () => { stalled = true; return new Promise(() => {}) } }) } as unknown as Env['RATE_LIMITER']
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const pending = issue('/auth/challenge')
	while (!stalled) await new Promise((resolve) => setImmediate(resolve))
	t.mock.timers.tick(3_000)
	assert.equal((await pending).status, 200, 'a stalled limiter admits after 3 s')

	assert.deepEqual(errors.mock.calls.map((call) => call.arguments[1]),
		['namespace unavailable', 'Durable Object reset', 'no answer in 3000 ms'])
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM AuthChallenges').get()?.n, 3)
})

test('native registration and assertion pin origin, RP and user verification; signin never registers a credential', async (t) => {
	const h = setup(t)
	const cred = passkey()
	const nonce = await h.challenge('signup')
	const exchange = (type: string, challengeId: string, response: unknown) => h.request('/v1/ios/auth/exchange', {
		method: 'POST', body: { type, challengeId, response, username: 'Pixel' },
	})
	for (const options of [{ userVerified: false }, { origin: 'https://wrong.smol.xyz' }, { rpId: 'wrong.smol.xyz' }]) {
		assert.equal((await exchange('signup', nonce.challengeId, cred.registration(nonce.challenge, options))).status, 400)
	}
	const web = await h.challenge('signup', undefined, '')
	assert.equal((await exchange('signup', web.challengeId, cred.registration(web.challenge))).status, 400)
	assert.equal((await exchange('signup', nonce.challengeId, cred.registration(nonce.challenge))).status, 200)
	assert.deepEqual({ ...h.db.prepare('SELECT Address, Key_Id, Passkey_Public_Key FROM Users').get() }, {
		Address: cred.address, Key_Id: cred.keyId, Passkey_Public_Key: cred.cosePublicKey.toString('base64url'),
	})
	const signin = await h.challenge('signin')
	const unknown = await exchange('signin', signin.challengeId, passkey().assertion(signin.challenge))
	assert.equal(unknown.status, 404)
	assert.equal((await unknown.json() as { code: string }).code, 'CREDENTIAL_NOT_FOUND')
	assert.equal((await exchange('signin', signin.challengeId, cred.assertion(signin.challenge, { userVerified: false }))).status, 400)
	const responses = await Promise.all([1, 2].map(() => exchange('signin', signin.challengeId, cred.assertion(signin.challenge))))
	assert.deepEqual(responses.map((response) => response.status).sort(), [200, 400])
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM Users').get()?.n, 1)
})

test('historical address-only accounts use their verified primary signer', async (t) => {
	const h = setup(t)
	const key = passkey()
	h.db.prepare('INSERT INTO Users (Address, Username) VALUES (?, ?)').run(key.address, 'Original')
	const signer = contractDataKey(key.address, storageKey('Secp256r1', xdr.ScVal.scvBytes(key.credentialId)))
	const data = signer.contractData()
	const entry = {
		key: signer.toXDR('base64'),
		xdr: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
			ext: new xdr.ExtensionPoint(0), contract: data.contract(), key: data.key(), durability: data.durability(),
			val: xdr.ScVal.scvVec([xdr.ScVal.scvVoid(), xdr.ScVal.scvBytes(key.publicPoint)]),
		})).toXDR('base64'),
		lastModifiedLedgerSeq: 995,
		liveUntilLedgerSeq: 0,
	}
	h.environment.KALE_WORKER.readEntries = async ({ keys }) => ({
		latestLedger: 1000, archiveAware: true, entries: keys.includes(entry.key) ? [entry] : [],
	})
	const nonce = await h.challenge('signin')
	const request = (credential: ReturnType<typeof passkey>) => h.request('/v1/ios/auth/exchange', {
		method: 'POST', body: { type: 'signin', challengeId: nonce.challengeId, response: credential.assertion(nonce.challenge) },
	})
	assert.equal((await request(passkey())).status, 404)
	const response = await request(key)
	assert.equal(response.status, 200, await response.clone().text())
	assert.deepEqual((await response.json() as { user: unknown }).user, {
		address: key.address, keyId: key.keyId, username: 'Original',
	})
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM Users').get()?.n, 1)
})

test('native route allowlist, kill switch and channel isolation reject cookies and foreign bearers', async (t) => {
	const h = setup(t)
	const user = await h.signup()
	const session = await h.request('/v1/ios/session', { token: user.token })
	assert.equal(session.status, 200)
	assert.deepEqual(await session.json(), { authenticated: true, ...user.user, expiresAt: user.expiresAt })
	const { payload } = decode(user.token)
	assert.equal(payload.aud, 'smol-ios')
	assert.equal(Number(payload.exp) - Number(payload.iat), 30 * 86400)
	assert.equal(session.headers.get('Cache-Control'), 'private, no-store')
	const web = await createAuthToken(user.address, secret, 'tester', { db: h.db })
	assert.equal((await h.request('/v1/ios/session', { headers: { Cookie: `smol_token=${web}` } })).status, 401)
	assert.equal((await h.request('/v1/ios/session', { token: web })).status, 401)
	assert.equal((await h.request('/v1/ios/smols', { token: web })).status, 401)
	assert.equal((await h.request('/created', { token: user.token })).status, 401)
	const wrongAudience = await sign({ ...payload, aud: 'web' }, nativeSecret)
	assert.equal((await h.request('/v1/ios/session', { token: wrongAudience })).status, 401)
	const nativeAudienceWithWebKey = await sign(payload, secret)
	assert.equal((await h.request('/created', { token: nativeAudienceWithWebKey })).status, 401)
	assert.equal((await h.request('/session', { token: nativeAudienceWithWebKey }).then((r) => r.json()) as { authenticated: boolean }).authenticated, false)
	assert.equal((await h.request('/admin/moderate', { token: user.token, method: 'POST', body: {} })).status, 401)
	for (const path of ['/v1/ios/mint', '/v1/ios/chain', '/v1/ios/auth/renew', '/v1/ios/search/admin/backfill/status']) {
		assert.equal((await h.request(path, { token: user.token })).status, 404)
	}
	const config = await h.request('/v1/ios/config')
	assert.equal((await config.json() as { minIosVersion: string }).minIosVersion, '26.1')
	h.environment.NATIVE_API_ENABLED = 'false'
	for (const [method, path] of [['GET', '/v1/ios/config'], ['OPTIONS', '/v1/ios/smols'], ['GET', '/v1/ios/unknown']]) {
		const disabled = await h.request(path, { method })
		assert.equal(disabled.status, 503)
		assert.deepEqual(await disabled.json(), { error: 'Native API disabled', code: 'NATIVE_API_DISABLED' })
	}
})

test('native logout revokes only its session and expiry and account suspension are checked on every request', async (t) => {
	const h = setup(t)
	const user = await h.signup()
	const nonce = await h.challenge('signin')
	const other = await h.request('/v1/ios/auth/exchange', { method: 'POST',
		body: { type: 'signin', challengeId: nonce.challengeId, response: user.assertion(nonce.challenge) } })
	assert.equal(other.status, 200)
	const token = (await other.json() as { token: string }).token
	for (const [id, bearer] of [['old-device', user.token], ['current-device', token]]) {
		assert.equal((await h.request('/v1/ios/push/tokens', { method: 'POST', token: bearer, body: { id, deviceToken: id } })).status, 201)
	}
	assert.equal((await h.request('/v1/ios/auth/logout', { method: 'POST', token: user.token })).status, 204)
	assert.equal((await h.request('/v1/ios/session', { token: user.token })).status, 401)
	assert.equal(h.db.prepare('SELECT id FROM DevicePushTokens').get()?.id, 'current-device')
	assert.equal((await h.request('/v1/ios/session', { token })).status, 200)
	h.db.prepare('INSERT INTO AccountStatus (address, status, updated_at) VALUES (?, ?, ?)').run(user.address, 'suspended', new Date().toISOString())
	assert.equal((await h.request('/v1/ios/session', { token })).status, 401)
	h.db.prepare('DELETE FROM AccountStatus').run()
	h.db.prepare("UPDATE NativeSessions SET expires_at = '2000-01-01T00:00:00.000Z'").run()
	assert.equal((await h.request('/v1/ios/session', { token })).status, 401)
})

test('concurrent native submissions reserve quota once, reconcile published receipts, and share pending with web', async (t) => {
	const h = setup(t)
	const user = await h.signup()
	const other = await h.signup()
	const web = await createAuthToken(user.address, secret, 'tester', { db: h.db })
	const submit = (token: string, key?: string, prompt = 'A quiet piano at night') => h.request('/v1/ios/generations', {
		method: 'POST', token, body: { prompt, playlist: 'New' }, headers: key ? { 'Idempotency-Key': key } : {},
	})
	assert.equal((await submit(user.token)).status, 400)
	const responses = await Promise.all([submit(user.token, 'compose-one'), submit(user.token, 'compose-one')])
	assert.deepEqual(responses.map((r) => r.status), [200, 200])
	const results = await Promise.all(responses.map((r) => r.json() as Promise<{ smolId: string }>))
	const [{ smolId }] = results
	assert.deepEqual(results, [{ smolId }, { smolId }])
	assert.equal(h.workflows.size, 1)
	const quota = await h.request('/v1/ios/quota', { token: user.token }).then((r) => r.json()) as { classic: { used: number } }
	assert.equal(quota.classic.used, 1)
	assert.equal((await submit(user.token, 'compose-one', 'Another song')).status, 409)
	assert.equal((await h.request('/v1/ios/generations/compose-one', { token: other.token })).status, 404)

	const pending = await h.request('/created/pending', { token: web })
	assert.equal(pending.headers.get('Cache-Control'), 'private, no-store')
	assert.equal((await pending.json() as { pending: { id: string }[] }).pending[0].id, smolId)
	assert.deepEqual(await h.request('/v1/ios/created/pending', { token: other.token }).then((r) => r.json()), { pending: [] })
	const webCreated = await h.request('/', { method: 'POST', token: web, body: { prompt: 'Another song' } })
	assert.equal(webCreated.status, 200)
	const webId = await webCreated.text()
	assert.notEqual(webId, smolId)
	assert.equal((await h.request('/v1/ios/created/pending', { token: user.token }).then((r) => r.json()) as { pending: unknown[] }).pending.length, 2)

	const { persistSmolAndPlaylistD1 } = await import('../src/workflow')
	const publish = {
		env: h.environment, id: smolId, title: 'Piano', tags: ['quiet'], song1: 'piano', song2: null,
		address: user.address, isSearchPublic: true, isInstrumental: true,
		requestedProvider: 'aisonggenerator', actualProvider: 'aisonggenerator', playlist: 'New',
	} as const
	h.db.exec(`CREATE TRIGGER fail_pending_cleanup BEFORE DELETE ON PendingSmols
		BEGIN SELECT RAISE(ABORT, 'pending cleanup failed'); END`)
	await assert.rejects(persistSmolAndPlaylistD1({ ...publish, tags: ['quiet'] }), /pending cleanup failed/)
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM Smols').get()?.n, 0)
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM Playlists').get()?.n, 0)
	assert.equal(h.db.prepare('SELECT status FROM GenerationReceipts').get()?.status, 'queued')
	h.db.exec('DROP TRIGGER fail_pending_cleanup')
	await persistSmolAndPlaylistD1({ ...publish, tags: ['quiet'] })
	assert.equal(h.db.prepare('SELECT Id FROM Smols').get()?.Id, smolId)
	assert.equal(h.db.prepare('SELECT Id FROM Playlists').get()?.Id, smolId)
	assert.equal(h.db.prepare('SELECT id FROM PendingSmols').get()?.id, webId)
	assert.deepEqual(await h.request('/v1/ios/generations/compose-one', { token: user.token }).then((r) => r.json()), {
		smolId, status: 'published',
	})
	assert.deepEqual(await submit(user.token, 'compose-one').then((r) => r.json()), { smolId })
	assert.equal(h.workflows.size, 2)
	assert.equal((await submit(other.token, 'compose-one')).status, 200, 'request keys are scoped to the owner')
})

test('a denied or interrupted admission resumes against its original receipt and native retries require the owner', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	const other = await h.signup()
	h.environment.DAILY_LIMIT_CLASSIC = '0'
	const submit = () => h.request('/v1/ios/generations', { method: 'POST', token: owner.token,
		body: { prompt: 'A guitar by the water' }, headers: { 'Idempotency-Key': 'compose-two' } })
	assert.equal((await submit()).status, 429)
	const receipt = h.db.prepare('SELECT smol_id, status FROM GenerationReceipts').get()!
	assert.equal(receipt.status, 'admitting')
	const id = String(receipt.smol_id)
	const pending = () => h.request('/v1/ios/created/pending', { token: owner.token }).then((res) => res.json())
	const retry = (token: string) => h.request(`/v1/ios/generations/${id}/retry`, { method: 'POST', token })
	assert.equal(h.db.prepare('SELECT id FROM PendingSmols').get(), undefined)
	assert.deepEqual(await pending(), { pending: [] })
	assert.equal((await retry(owner.token)).status, 404)
	assert.deepEqual(await h.request('/v1/ios/generations/compose-two', { token: owner.token }).then((res) => res.json()), {
		smolId: id, status: 'admitting',
	})

	// A quota rejection recorded before this release must not surface a ghost card either.
	const now = new Date().toISOString()
	h.db.prepare(`INSERT INTO PendingSmols (id, address, status, created_at, updated_at) VALUES (?, ?, 'failed', ?, ?)`)
		.run(id, owner.address, now, now)
	assert.deepEqual(await pending(), { pending: [] })

	h.environment.DAILY_LIMIT_CLASSIC = '10'
	const originalCreate = h.environment.WORKFLOW.create.bind(h.environment.WORKFLOW)
	let attempts = 0
	h.environment.WORKFLOW.create = async (options) => {
		if (attempts++ === 0) throw new Error('unavailable')
		return originalCreate(options)
	}
	assert.equal((await submit()).status, 503)
	assert.deepEqual(await pending(), { pending: [] })
	assert.equal((await retry(owner.token)).status, 404)
	const accepted = await submit()
	assert.equal(accepted.status, 200)
	assert.deepEqual(await accepted.json(), { smolId: receipt.smol_id })
	assert.equal(h.db.prepare('SELECT status FROM PendingSmols WHERE id = ?').get(id)?.status, 'queued')
	assert.equal((await pending() as { pending: { id: string }[] }).pending[0]?.id, id)
	assert.equal((await retry(other.token)).status, 404)
	assert.deepEqual(await retry(owner.token).then((r) => r.json()), { smolId: id })
	h.workflows.get(id)!.status = 'errored'
	const retried = await retry(owner.token)
	assert.equal(retried.status, 200, await retried.clone().text())
	const { smolId: successor } = await retried.json() as { smolId: string }
	assert.notEqual(successor, id)
	assert.equal(h.db.prepare('SELECT superseded_by FROM PendingSmols WHERE id = ?').get(id)?.superseded_by, successor)
})

test('blocks personalize feed, detail, artist, playlist and mixtapes, and native play honors X-Play-Id', async (t) => {
	const h = setup(t)
	const viewer = await h.signup()
	const artist = await h.signup(passkey(), 'Artist')
	const ids = ['track-a', 'track-b']
	for (const id of ids) {
		h.smol(id, artist.address)
		h.db.prepare('INSERT INTO Playlists (Id, Title) VALUES (?, ?)').run(id, 'New')
	}
	h.db.prepare('INSERT INTO Mixtapes (Id, Title, Desc, Smols, Address) VALUES (?, ?, ?, ?, ?)')
		.run('mix-a', 'Mix', '', ids.join(','), artist.address)
	const feed = (token?: string) => h.request('/v1/ios/smols', { token }).then((r) => r.json()) as Promise<{ smols: { Id: string; Username: string }[] }>
	assert.equal((await feed()).smols[0].Username, 'Artist')
	for (const path of ['/v1/ios/plays/track-a-music', '/v1/ios/plays/track-a-music']) {
		const response = await h.request(path, { method: 'POST', token: viewer.token, headers: { 'X-Play-Id': 'song-session-1' } })
		assert.equal(response.status, 200)
	}
	assert.equal(h.db.prepare("SELECT Plays FROM Smols WHERE Id = 'track-a'").get()?.Plays, 1)

	for (let index = 0; index < 2; index++) {
		assert.equal((await h.request('/v1/ios/blocks', { method: 'PUT', token: viewer.token, body: { address: artist.address } })).status, 204)
	}
	const blocks = await h.request('/v1/ios/blocks', { token: viewer.token }).then((r) => r.json()) as { blocks: { address: string }[] }
	assert.deepEqual(blocks.blocks.map((block) => block.address), [artist.address])
	assert.deepEqual((await feed(viewer.token)).smols, [])
	assert.equal((await feed()).smols.length, 2)
	assert.equal((await h.request('/v1/ios/smols/track-a', { token: viewer.token })).status, 404)
	assert.equal((await h.request('/v1/ios/search/track-a/similar', { token: viewer.token })).status, 404)
	assert.equal((await h.request('/v1/ios/mixtapes/mix-a', { token: viewer.token })).status, 404)
	assert.deepEqual(await h.request('/v1/ios/mixtapes', { token: viewer.token }).then((r) => r.json()), [])
	for (const path of [`/v1/ios/artists/${artist.address}/smols`, '/v1/ios/playlist/New']) {
		assert.deepEqual((await h.request(path, { token: viewer.token }).then((r) => r.json()) as { smols: unknown[] }).smols, [])
	}
	assert.equal((await h.request(`/v1/ios/blocks/${artist.address}`, { method: 'DELETE', token: viewer.token })).status, 204)
	assert.equal((await feed(viewer.token)).smols.length, 2)
})

test('reports and admin takedowns block cold and warm media, while shared audio stays playable', async (t) => {
	const h = setup(t)
	const user = await h.signup()
	stubs.env.CF_API_TOKEN = 'fixture-token'
	stubs.env.CF_ZONE_ID = 'fixture-zone'
	t.after(() => {
		delete stubs.env.CF_API_TOKEN
		delete stubs.env.CF_ZONE_ID
	})
	const purgedTags = new Set<string>()
	t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
		assert.match(url, /\/zones\/fixture-zone\/purge_cache$/)
		const { tags } = JSON.parse(String(init.body)) as { tags: string[] }
		for (const tag of tags) purgedTags.add(tag)
		return Response.json({ success: true })
	})
	const edge = createMockEdgeCache()
	Reflect.set(globalThis, 'caches', { default: edge.cache })
	t.after(() => { Reflect.deleteProperty(globalThis, 'caches') })
	h.smol('held-smol', user.address, 'held-take')
	await h.bucket.bucket.put('held-smol.png', Buffer.from(FAKE_PNG_B64, 'base64'))
	await h.bucket.bucket.put('held-take.mp3', 'MP3 bytes', { customMetadata: { smolId: 'held-smol' } })

	const report = await h.request('/v1/ios/reports', { method: 'POST', token: user.token,
		body: { targetType: 'smol', targetId: 'held-smol', reason: 'abuse' } })
	assert.equal(report.status, 201)
	assert.equal(h.db.prepare('SELECT reporter_address FROM UserReports').get()?.reporter_address, user.address)
	for (const path of ['/song/held-take.mp3', '/image/held-smol.png', '/image/held-smol.png?scale=2']) {
		assert.equal((await h.request(path)).status, 200, path)
	}
	assert.ok(edge.stats.putCalls >= 3)
	const moderate = (status: string) => h.request('/admin/moderate', {
		method: 'POST', headers: { 'X-Admin-Secret': adminSecret }, body: { targetId: 'held-smol', status },
	})
	const hold = await moderate('held')
	assert.equal(hold.status, 200)
	assert.equal((await hold.json() as { cachePurged: boolean }).cachePurged, true)
	for (const tag of ['public-smols', 'mixtapes', 'smol:held-smol:anonymous', 'smol:held-smol:media', 'song:held-take:media']) {
		assert.ok(purgedTags.has(tag), tag)
	}
	assert.equal(h.messages.at(-1)?.type, 'delete')
	for (const path of ['/song/held-take.mp3', '/image/held-smol.png?scale=2', '/v1/ios/smols/held-smol', '/held-smol']) {
		assert.equal((await h.request(path, { headers: { Range: 'bytes=0-1' } })).status, 404, path)
	}
	const feed = await h.request('/v1/ios/smols')
	assert.deepEqual((await feed.json() as { smols: unknown[] }).smols, [])
	edge.entries.clear()
	assert.equal((await h.request('/song/held-take.mp3')).status, 404)
	assert.equal((await h.request('/image/held-smol.png')).status, 404)
	h.smol('shared-smol', user.address, 'held-take')
	assert.equal((await h.request('/song/held-take.mp3')).status, 200)
	assert.equal((await moderate('active')).status, 200)
	assert.equal((await h.request('/image/held-smol.png')).status, 200)
})

test('account deletion checks proof purpose, revokes both channels, removes app data and prevents republishing', async (t) => {
	const h = setup(t)
	stubs.env.CF_API_TOKEN = 'fixture-cache-token'
	stubs.env.CF_ZONE_ID = 'fixture-zone'
	t.after(() => {
		delete stubs.env.CF_API_TOKEN
		delete stubs.env.CF_ZONE_ID
	})
	t.mock.method(globalThis, 'fetch', async () => Response.json({ success: false }, { status: 401 }))
	const owner = await h.signup()
	const other = await h.signup()
	const web = await createAuthToken(owner.address, secret, 'tester', { db: h.db })
	const send = (path: string, method: string, body?: unknown, token = owner.token) => h.request(`/v1/ios${path}`, { method, token, body })
	const created = await h.request('/v1/ios/generations', {
		method: 'POST', token: owner.token, headers: { 'Idempotency-Key': 'pending-to-delete' }, body: { prompt: 'Soon' },
	})
	assert.equal(created.status, 200)
	const { smolId } = await created.json() as { smolId: string }
	h.smol('erased', owner.address, 'erased-take')
	h.smol('minted', owner.address, 'minted-take', 1, 'collectible')
	h.smol('keep-other', other.address)
	await h.bucket.bucket.put('erased-take.mp3', 'music bytes')
	await h.bucket.bucket.put('extra-take.mp3', 'music bytes')
	h.kv.set('erased', JSON.stringify({ songs: [{ music_id: 'extra-take' }] }))
	const queueSend = h.environment.SEARCH_QUEUE.send.bind(h.environment.SEARCH_QUEUE)
	let failCleanup = true
	h.environment.SEARCH_QUEUE.send = async (job) => {
		if (job.smolId === 'erased' && failCleanup) throw new Error('search temporarily unavailable')
		await queueSend(job)
	}
	h.db.prepare('INSERT INTO Mixtapes (Id, Title, Desc, Smols, Address) VALUES (?, ?, ?, ?, ?)')
		.run('owner-mix', 'Mix', '', 'erased,minted', owner.address)
	h.db.prepare('INSERT INTO Likes (Id, "Address") VALUES (?, ?)').run('erased', other.address)
	h.db.prepare('INSERT INTO Likes (Id, "Address") VALUES (?, ?)').run('minted', owner.address)
	assert.equal((await send('/push/tokens', 'POST', { id: 'installation', deviceToken: 'test-device' })).status, 201)
	assert.equal((await send('/push/tokens', 'POST', { id: 'installation', deviceToken: 'different' }, other.token)).status, 404)
	assert.equal((await send('/push/tokens', 'POST', { id: 'live-job', smolId, liveActivityToken: 'live' })).status, 201)
	assert.equal((await send('/push/tokens', 'POST', { smolId, liveActivityToken: 'foreign' }, other.token)).status, 404)
	assert.equal((await send('/push/tokens', 'DELETE', { id: 'installation' }, other.token)).status, 204)
	assert.equal(h.db.prepare('SELECT device_token FROM DevicePushTokens WHERE id = ?').get('installation')?.device_token, 'test-device')
	const target = await h.challenge('signin')
	const secondSession = await send('/auth/exchange', 'POST', {
		type: 'signin', challengeId: target.challengeId, response: owner.assertion(target.challenge),
	})
	assert.equal(secondSession.status, 200)
	const bearer = (await secondSession.json() as { token: string }).token
	assert.equal((await h.request('/v1/ios/auth/challenge', { method: 'POST', body: { purpose: 'delete-account' } })).status, 401)
	assert.equal((await send('/account', 'DELETE', { confirm: true })).status, 400)
	assert.equal((await send('/account', 'DELETE', { confirm: false })).status, 400)
	assert.equal((await send('/account', 'DELETE', { challengeId: target.challengeId, response: owner.assertion(target.challenge) })).status, 400)
	const confirmation = await h.challenge('delete-account', owner.token)
	const proof = { challengeId: confirmation.challengeId, response: owner.assertion(confirmation.challenge) }
	assert.equal((await send('/account', 'DELETE', proof, other.token)).status, 400)
	assert.equal((await send('/account', 'DELETE', { ...proof, response: other.assertion(confirmation.challenge) })).status, 400)
	h.db.prepare('UPDATE AuthChallenges SET expires_at = ? WHERE id = ?').run('2000-01-01', confirmation.challengeId)
	assert.equal((await send('/account', 'DELETE', proof)).status, 400)
	h.db.prepare('UPDATE AuthChallenges SET expires_at = ? WHERE id = ?').run(confirmation.expiresAt, confirmation.challengeId)
	const removed = await send('/account', 'DELETE', proof)
	assert.equal(removed.status, 202, await removed.clone().text())
	const receipt = await removed.json() as { receiptId: string; status: string; deletedAt: string }
	assert.equal(receipt.status, 'deleting')
	const receiptPath = `/v1/ios/account/deletions/${receipt.receiptId}`
	assert.deepEqual(await (await h.request(receiptPath)).json(), receipt)
	assert.equal((await send('/account', 'DELETE', proof)).status, 401)
	for (const token of [owner.token, bearer]) assert.equal((await send('/session', 'GET', undefined, token)).status, 401)
	assert.equal((await h.request('/created', { token: web })).status, 403)
	const nonce = await h.challenge('signin')
	const denied = await send('/auth/exchange', 'POST', {
		type: 'signin', challengeId: nonce.challengeId, response: owner.assertion(nonce.challenge),
	})
	assert.equal(denied.status, 403)
	assert.equal((await denied.json() as { code: string }).code, 'REENROLLMENT_REQUIRED')
	assert.deepEqual(h.db.prepare('SELECT Id FROM Smols ORDER BY Id').all().map(({ Id }) => Id), ['keep-other', 'minted'])
	for (const table of ['Likes', 'Mixtapes', 'PendingSmols', 'DevicePushTokens', 'GenerationReceipts']) {
		assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0, table)
	}
	assert.equal(h.workflows.get(smolId)?.status, 'terminated')
	assert.equal((await h.request('/song/erased-take.mp3')).status, 404)
	const { persistSmolAndPlaylistD1 } = await import('../src/workflow')
	await assert.rejects(persistSmolAndPlaylistD1({
		env: h.environment, id: smolId, title: 'Lost job', tags: [], song1: 'late-song',
		song2: null, address: owner.address, isSearchPublic: true, isInstrumental: false,
		requestedProvider: 'aisonggenerator', actualProvider: 'aisonggenerator',
	}), /publication blocked/)

	failCleanup = false
	const { runAccountDeletionCleanup } = await import('../src/utils/account-deletion')
	await runAccountDeletionCleanup(h.environment, undefined, Date.now() + 6 * 60_000)
	assert.deepEqual(await (await h.request(receiptPath)).json(), { ...receipt, status: 'deleted' })
	assert.equal(h.messages.some((message) => message.type === 'delete' && message.smolId === 'erased'), true)
	assert.equal(await h.bucket.bucket.head('extra-take.mp3'), null)
	assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM AccountDeletionCleanup').get()?.n, 0)

	const empty = await h.signup()
	const emptyChallenge = await h.challenge('delete-account', empty.token)
	const emptyDeletion = await send('/account', 'DELETE', {
		challengeId: emptyChallenge.challengeId, response: empty.assertion(emptyChallenge.challenge),
	}, empty.token)
	assert.equal(emptyDeletion.status, 200)
	assert.equal((await emptyDeletion.json() as { status: string }).status, 'deleted')
})

test('the deletion challenge is a bearer-free receipt only after one concurrent approval commits', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	h.db.prepare("INSERT INTO MixtapeDrafts (\"Address\", Title, Desc, Smols) VALUES (?, 'Draft', '', 'a')").run(owner.address)
	const challenge = await h.challenge('delete-account', owner.token)
	const receiptPath = `/v1/ios/account/deletions/${challenge.challengeId}`
	assert.equal((await h.request(receiptPath)).status, 404)
	const remove = (response: unknown) => h.request('/v1/ios/account', {
		method: 'DELETE', token: owner.token, body: { challengeId: challenge.challengeId, response },
	})
	assert.equal((await remove(passkey().assertion(challenge.challenge))).status, 400)
	assert.equal((await h.request(receiptPath)).status, 404)

	// Both valid proofs finish verification before either deletion batch is allowed to commit.
	let arrived = 0
	let release!: () => void
	const ready = new Promise<void>((resolve) => { release = resolve })
	h.hooks.onStatement = async (sql) => {
		if (!sql.includes('INSERT INTO AccountStatus')) return
		if (++arrived === 2) release()
		await ready
	}
	const assertion = owner.assertion(challenge.challenge)
	const responses = await Promise.all([remove(assertion), remove(assertion)])
	assert.deepEqual(responses.map((res) => res.status).sort(), [200, 400])
	// The client already knows this path even if it never receives either DELETE response body.
	const lookup = await h.request(receiptPath)
	assert.equal(lookup.status, 200)
	const receipt = await lookup.json() as { receiptId: string; status: string; deletedAt: string }
	assert.equal(receipt.receiptId, challenge.challengeId)
	assert.equal(receipt.status, 'deleted')
	assert.deepEqual(await responses.find((res) => res.ok)!.json(), receipt)
	assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM AccountDeletionReceipts').get()?.count, 1)
	assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM MixtapeDrafts WHERE "Address" = ?').get(owner.address)?.count, 0)
})

test('account deletion hides unresolved mint tracks and waits to erase failed mints or retain confirmed rows', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	const failed = 'a'.repeat(64)
	const confirmed = 'b'.repeat(64)
	for (const id of [failed, confirmed]) {
		h.smol(id, owner.address)
		await h.bucket.bucket.put(`${id}-music.mp3`, 'music bytes')
		await h.bucket.bucket.put(`${id}.png`, 'cover bytes')
		h.db.prepare("INSERT INTO MintBatchStatus (Workflow_Id, Address, Ids, Phase) VALUES (?, ?, ?, 'submitted')")
			.run(id, owner.address, JSON.stringify([id]))
		assert.equal((await h.request(`/v1/ios/smols/${id}`)).status, 200)
	}
	const challenge = await h.challenge('delete-account', owner.token)
	const removed = await h.request('/v1/ios/account', { method: 'DELETE', token: owner.token,
		body: { challengeId: challenge.challengeId, response: owner.assertion(challenge.challenge) } })
	assert.equal(removed.status, 202)
	const receiptPath = `/v1/ios/account/deletions/${challenge.challengeId}`
	const deletionStatus = () => h.request(receiptPath).then((res) => res.json() as Promise<{ status: string }>)
	for (const id of [failed, confirmed]) {
		assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(id)?.Public, 0)
		assert.equal((await h.request(`/v1/ios/smols/${id}`)).status, 404)
		assert.equal((await h.request(`/song/${id}-music.mp3`)).status, 404)
		assert.ok(await h.bucket.bucket.head(`${id}-music.mp3`))
	}
	const { runAccountDeletionCleanup } = await import('../src/utils/account-deletion')
	const later = Date.now() + 6 * 60_000
	await runAccountDeletionCleanup(h.environment, challenge.challengeId, later)
	assert.equal((await deletionStatus()).status, 'deleting', 'the receipt stays pending beyond cache expiry')
	assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM Smols').get()?.count, 2)

	h.db.prepare("UPDATE MintBatchStatus SET Phase = 'failed' WHERE Workflow_Id = ?").run(failed)
	h.db.prepare("UPDATE Smols SET Mint_Token = 'token', Mint_Amm = 'pool' WHERE Id = ?").run(confirmed)
	h.db.prepare("UPDATE MintBatchStatus SET Phase = 'confirmed' WHERE Workflow_Id = ?").run(confirmed)
	await runAccountDeletionCleanup(h.environment, challenge.challengeId, later + 6 * 60_000)
	assert.equal((await deletionStatus()).status, 'deleting', 'mint persistence must finish')
	assert.equal(h.db.prepare('SELECT Id FROM Smols WHERE Id = ?').get(failed), undefined)
	assert.equal(await h.bucket.bucket.head(`${failed}-music.mp3`), null)
	assert.equal(await h.bucket.bucket.head(`${failed}.png`), null)
	assert.ok(h.messages.some((message) => message.type === 'delete' && message.smolId === failed))

	h.db.prepare("UPDATE MintBatchStatus SET Phase = 'persisted' WHERE Workflow_Id = ?").run(confirmed)
	await runAccountDeletionCleanup(h.environment, challenge.challengeId, later + 12 * 60_000)
	assert.equal((await deletionStatus()).status, 'deleted')
	assert.equal(h.db.prepare('SELECT Mint_Token FROM Smols WHERE Id = ?').get(confirmed)?.Mint_Token, 'token')
	assert.equal((await h.request(`/v1/ios/smols/${confirmed}`)).status, 404)
})

test('native signup can retry before commit and its passkey can use a bound web login', async (t) => {
	const h = setup(t)
	const key = passkey()
	const nonce = await h.challenge('signup')
	const body = { type: 'signup', challengeId: nonce.challengeId, response: key.registration(nonce.challenge), username: 'Pixel.42' }
	const exchange = (username = body.username) => h.request('/v1/ios/auth/exchange', { method: 'POST', body: { ...body, username } })
	assert.equal((await exchange('invalid/name')).status, 400)
	const readEntries = h.environment.KALE_WORKER.readEntries
	h.environment.KALE_WORKER.readEntries = async () => { throw new Error('temporary chain outage') }
	assert.equal((await exchange()).status, 503)
	h.environment.KALE_WORKER.readEntries = readEntries
	h.hooks.onStatement = (sql) => {
		if (sql.includes('INSERT INTO NativeSessions')) throw new Error('temporary D1 outage')
	}
	assert.equal((await exchange()).status, 500)
	h.hooks.onStatement = undefined
	assert.equal(h.db.prepare('SELECT consumed_at FROM AuthChallenges WHERE id = ?').get(nonce.challengeId)?.consumed_at, null)
	assert.equal((await exchange()).status, 200)
	assert.equal((await exchange()).status, 400)
	const web = await h.challenge('signin', undefined, '')
	const connect = (challenge: string, challengeId?: string) => h.request('/login', {
		method: 'POST', headers: { Origin: origin },
		body: { type: 'connect', contractId: key.address, keyId: key.keyId, challengeId, response: key.assertion(challenge) },
	})
	assert.equal((await connect(randomBytes(32).toString('base64url'))).status, 400)
	assert.equal((await connect(web.challenge, web.challengeId)).status, 200)
	assert.equal((await connect(web.challenge, web.challengeId)).status, 400)
})

test('native key outages preserve sessions and offline revocation affects only the ticket session', async (t) => {
	const h = setup(t)
	const old = await h.signup()
	const current = await h.signup()
	for (const invalid of [undefined, secret, adminSecret]) {
		h.environment.NATIVE_JWT_SECRET = invalid
		const response = await h.request('/v1/ios/session', { token: old.token })
		assert.equal(response.status, 503)
		assert.equal((await response.json() as { code: string }).code, 'NATIVE_AUTH_UNAVAILABLE')
		assert.equal((await h.request('/v1/ios/smols')).status, 200)
	}
	h.environment.NATIVE_JWT_SECRET = nativeSecret
	const revoke = (ticket: string) => h.request('/v1/ios/auth/revoke', {
		method: 'POST', token: current.token, body: { ticket },
	})
	assert.equal((await revoke(await createAuthToken(old.address, secret))).status, 401)
	assert.equal((await revoke(old.token)).status, 204)
	assert.equal((await revoke(old.token)).status, 204)
	assert.equal((await h.request('/v1/ios/session', { token: old.token })).status, 401)
	assert.equal((await h.request('/v1/ios/session', { token: current.token })).status, 200)
})

test('native likes and SMOL setters are idempotent and preserve visibility, ownership and moderation guards', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	const other = await h.signup()
	h.smol('song', owner.address, 'take1')
	h.smol('minted', owner.address, 'minted-take', 1, 'collectible')
	h.db.prepare("UPDATE Smols SET Song_2 = 'take2' WHERE Id = 'song'").run()
	const send = (path: string, method: string, body?: unknown, token = owner.token) =>
		h.request(`/v1/ios${path}`, { method, body, token })
	const like = (method: string, token?: string) => send('/likes/song', method, undefined, token)
	for (const response of await Promise.all([like('PUT'), like('PUT'), like('PUT', other.token)])) assert.equal(response.status, 204)
	assert.deepEqual(await (await send('/likes', 'GET')).json(), ['song'])
	for (const response of await Promise.all([like('DELETE'), like('DELETE')])) assert.equal(response.status, 204)
	assert.deepEqual(await (await send('/likes', 'GET', undefined, other.token)).json(), ['song'])
	const legacy = await createAuthToken(other.address, secret, 'tester', { db: h.db })
	assert.equal((await h.request('/likes/song', { method: 'PUT', token: legacy })).status, 204)
	assert.deepEqual(await (await send('/likes', 'GET', undefined, other.token)).json(), [])

	assert.equal((await send('/smols/song', 'PUT', { public: 'false' })).status, 400)
	assert.equal((await send('/smols/song', 'PUT', { public: false }, other.token)).status, 404)
	assert.equal((await send('/smols/minted', 'PUT', { public: false })).status, 409)
	assert.equal((await send('/smols/song', 'PUT', { public: false })).status, 204)
	assert.equal((await send('/smols/song', 'PUT', { public: false })).status, 204)
	assert.equal(h.db.prepare("SELECT Public FROM Smols WHERE Id = 'song'").get()?.Public, 0)
	assert.equal((await send('/smols/song', 'PUT', { public: true })).status, 400)
	h.kv.set('song', JSON.stringify({ nsfw: { safe: true, categories: [] } }))
	assert.equal((await send('/smols/song', 'PUT', { public: true })).status, 204)
	assert.equal((await send('/smols/song', 'PUT', { public: true })).status, 204)
	assert.equal((await send('/smols/song/take1', 'PUT')).status, 204)
	assert.equal((await send('/smols/song/take2', 'PUT')).status, 204)
	assert.equal((await send('/smols/song/take2', 'PUT')).status, 204)
	assert.equal((await send('/smols/song/foreign', 'PUT')).status, 404)
	assert.equal((await send('/smols/song/take2', 'PUT', undefined, other.token)).status, 404)
	assert.equal(h.db.prepare("SELECT Song_1 FROM Smols WHERE Id = 'song'").get()?.Song_1, 'take2')

	await send('/smols/song', 'PUT', { public: false })
	h.db.prepare("INSERT INTO ContentModeration VALUES ('song', 'held', NULL, '')").run()
	assert.equal((await send('/smols/song', 'PUT', { public: true })).status, 409)
	assert.equal((await like('PUT')).status, 404)
	assert.equal((await like('DELETE')).status, 204)
})

test('native reports replay the original receipt per reporter and reject different reports under the same key', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	const other = await h.signup()
	const body = { targetType: 'song', targetId: 'smol', reason: 'spam', detail: 'repeated content' }
	const report = (token = owner.token, details = body.detail) => h.request('/v1/ios/reports', {
		method: 'POST', token, headers: { 'Idempotency-Key': 'same-key' }, body: { ...body, detail: details },
	})
	const responses = await Promise.all([report(), report()])
	assert.deepEqual(responses.map(({ status }) => status), [201, 201])
	const [first, replay] = await Promise.all(responses.map((response) => response.json()))
	assert.deepEqual(first, replay)
	assert.equal((await report(owner.token, 'a different report')).status, 409)
	assert.notDeepEqual(await (await report(other.token)).json(), first)
	assert.deepEqual(h.db.prepare('SELECT target_type, details FROM UserReports').all().map((row) => ({ ...row })),
		Array(2).fill({ target_type: 'smol', details: 'repeated content' }))
})

test('play receipts recover before or after D1 commit, credit only the selected SMOL and share the take cooldown', async (t) => {
	const h = setup(t)
	const user = await h.signup()
	h.smol('source', user.address, 'shared')
	h.smol('other', user.address, 'shared')
	h.db.prepare("UPDATE Smols SET Song_2 = 'alternate' WHERE Id = 'source'").run()
	const play = (key: string, take = 'shared', smolId: string | null = 'source') => h.request(`/v1/ios/plays/${take}`, {
		method: 'POST', token: user.token, headers: { 'X-Play-Id': key, ...(smolId ? { 'X-Smol-Id': smolId } : {}) },
	})
	assert.equal((await play('ambiguous', 'shared', null)).status, 409)
	assert.equal((await play('wrong', 'alternate', 'other')).status, 404)
	h.hooks.onStatement = (sql) => {
		if (sql.includes('INSERT INTO PlayReceipts')) throw new Error('D1 stalled before the write')
	}
	assert.equal((await play('play')).status, 503)
	h.hooks.onStatement = undefined
	assert.equal((await (await play('play')).json() as { counted: boolean }).counted, true)
	assert.equal((await (await play('alternate', 'alternate')).json() as { deduped: boolean }).deduped, true)
	h.smol('loss', user.address, 'lost-reply')
	const prepare = h.environment.SMOL_D1.prepare.bind(h.environment.SMOL_D1)
	h.environment.SMOL_D1.prepare = (sql) => {
		const statement = prepare(sql)
		if (sql.includes('INSERT INTO PlayReceipts')) {
			const bind = statement.bind.bind(statement)
			statement.bind = (...args) => {
				const bound = bind(...args)
				const run = bound.run.bind(bound)
				bound.run = async () => {
					await run()
					throw new Error('Lost the D1 response after commit')
				}
				return bound
			}
		}
		return statement
	}
	assert.equal((await play('loss', 'lost-reply', 'loss')).status, 503)
	h.environment.SMOL_D1.prepare = prepare
	assert.equal((await (await play('loss', 'lost-reply', 'loss')).json() as { deduped: boolean }).deduped, true)
	assert.deepEqual(h.db.prepare('SELECT Plays FROM Smols ORDER BY Id').all().map(({ Plays }) => Plays), [1, 0, 1])
	h.db.prepare("INSERT INTO ContentModeration VALUES ('source', 'held', NULL, '')").run()
	assert.equal((await play('held')).status, 404)
})

test('native projections and warm audio deny restricted verdicts and keyed detail retries count once', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	const other = await h.signup()
	const edge = createMockEdgeCache()
	t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }))
	const oldCaches = globalThis.caches
	Reflect.set(globalThis, 'caches', { default: edge.cache })
	t.after(() => Reflect.set(globalThis, 'caches', oldCaches))
	h.smol('reviewed', owner.address, 'preview', 0)
	h.smol('extra', owner.address)
	await h.bucket.bucket.put('preview.mp3', 'preview bytes', { customMetadata: { smolId: 'reviewed' } })
	assert.equal((await h.request('/song/preview.mp3')).status, 200)
	h.kv.set('reviewed', JSON.stringify({ nsfw: { safe: false, unknown: true, categories: [] } }))
	assert.equal((await h.request('/song/preview.mp3')).status, 404)
	assert.equal((await h.request('/v1/ios/plays/preview', { token: owner.token, method: 'POST' })).status, 404)
	const created = await h.request('/v1/ios/created', { token: owner.token })
	assert.equal((await created.json() as { smols: Array<{ Id: string; playable: boolean }> }).smols.find(({ Id }) => Id === 'reviewed')?.playable, false)
	const firstPage = await h.request('/v1/ios/created?limit=1', { token: owner.token })
	const { pagination } = await firstPage.json() as { pagination: { nextCursor: string } }
	const next = `/v1/ios/created?cursor=${encodeURIComponent(pagination.nextCursor)}`
	assert.equal((await h.request(next, { token: owner.token })).status, 200)
	assert.equal((await h.request(next, { token: other.token })).status, 400)
	const headers = { 'Idempotency-Key': 'same-open' }
	assert.equal((await h.request('/extra?no_view=1', { headers })).status, 200)
	for (const response of await Promise.all([h.request('/extra', { headers }), h.request('/extra', { headers })])) {
		assert.equal(response.status, 200)
		assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
	}
	assert.equal(h.db.prepare("SELECT Views FROM Smols WHERE Id = 'extra'").get()?.Views, 1)
})

test('native /v1/ios/mixtapes/draft endpoints round-trip add, patch, remove, and clear', async (t) => {
	const h = setup(t)
	const owner = await h.signup()
	h.smol('track-a', owner.address)
	h.smol('track-b', owner.address)

	assert.equal((await h.request('/v1/ios/mixtapes/draft')).status, 401)
	const initial = await h.request('/v1/ios/mixtapes/draft', { token: owner.token })
	assert.equal(initial.status, 200)
	assert.deepEqual((await initial.json() as { Smols: unknown[] }).Smols, [])

	const addedA = await h.request('/v1/ios/mixtapes/draft/tracks', {
		method: 'POST', token: owner.token, body: { smolId: 'track-a' },
	})
	assert.equal(addedA.status, 200)
	assert.equal((await addedA.json() as { added: boolean }).added, true)

	await h.request('/v1/ios/mixtapes/draft/tracks', {
		method: 'POST', token: owner.token, body: { smolId: 'track-b' },
	})

	const patched = await h.request('/v1/ios/mixtapes/draft', {
		method: 'PATCH',
		token: owner.token,
		body: { title: 'Native Draft', desc: 'Synced', smols: ['track-b', 'track-a'] },
	})
	assert.equal(patched.status, 200)
	const patchedBody = await patched.json() as { draft: { Title: string; Desc: string; Smols: Array<{ Id: string }> } }
	assert.equal(patchedBody.draft.Title, 'Native Draft')
	assert.deepEqual(patchedBody.draft.Smols.map((s) => s.Id), ['track-b', 'track-a'])

	const removed = await h.request('/v1/ios/mixtapes/draft/tracks/track-b', {
		method: 'DELETE', token: owner.token,
	})
	assert.equal(removed.status, 200)
	assert.deepEqual((await removed.json() as { draft: { Smols: Array<{ Id: string }> } }).draft.Smols.map((s) => s.Id), ['track-a'])

	const cleared = await h.request('/v1/ios/mixtapes/draft', {
		method: 'DELETE', token: owner.token,
	})
	assert.equal(cleared.status, 200)
	assert.equal((await cleared.json() as { cleared: boolean }).cleared, true)
	assert.deepEqual(
		(await (await h.request('/v1/ios/mixtapes/draft', { token: owner.token })).json() as { Smols: unknown[] }).Smols,
		[],
	)
})
