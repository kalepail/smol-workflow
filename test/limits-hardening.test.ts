import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { StrKey } from '@stellar/stellar-sdk/base'
import { sign } from 'hono/jwt'
import { NATIVE_AUDIENCE, NATIVE_ISSUER } from '../src/middleware/native-auth'
import {
	GENERATION_RECEIPT_RETENTION_MS,
	pruneExpiredGenerationReceipts,
} from '../src/utils/generation-receipts-prune'
import {
	createAuthToken,
	createMockDoNamespace,
	createMockExecutionContext,
	createMockR2Bucket,
	createMockUserQuotaNamespace,
	createSqliteD1,
	installCloudflareStubs,
	openRateLimiter,
} from './helpers/harness'

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const SECRET = 'hardening-test-secret-32-chars!!'
const NATIVE_SECRET = 'hardening-native-secret-32chars!'
const OWNER = StrKey.encodeContract(Buffer.alloc(32, 0x21))
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 0x22))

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
	const { d1 } = createSqliteD1(db)
	const bucket = createMockR2Bucket()
	const durable = createMockDoNamespace(bucket.bucket)
	const quota = createMockUserQuotaNamespace(worker.UserQuotaDO)
	const workflows = new Map<string, { status: string; payload: WorkflowParams }>()
	const env = {
		SMOL_D1: d1,
		SMOL_KV: {
			get: async () => null,
			put: async () => {},
			delete: async () => {},
		},
		SMOL_BUCKET: bucket.bucket,
		DURABLE_OBJECT: durable.namespace,
		USER_QUOTA: quota.namespace,
		RATE_LIMITER: openRateLimiter,
		NATIVE_API_ENABLED: 'true',
		SECRET,
		NATIVE_JWT_SECRET: NATIVE_SECRET,
		BURST_LIMIT_PER_MINUTE: 'off',
		WORKFLOW: {
			async create({ id, params }: { id: string; params: WorkflowParams }) {
				workflows.set(id, { status: 'running', payload: params })
				return { status: async () => ({ status: 'running' }) }
			},
			async get(id: string) {
				const wf = workflows.get(id)
				if (!wf) throw new Error('instance.not_found')
				return { status: async () => ({ status: wf.status }) }
			},
		},
	} as unknown as Env

	const send = async (path: string, init: RequestInit = {}) => {
		const ctx = createMockExecutionContext()
		const res = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, init), env, ctx.ctx)
		await ctx.flush()
		return res
	}
	return { db, d1, durable, workflows, env, send }
}

test('playlist names are capped at 64 trimmed characters on POST /', async (t) => {
	const h = setup(t)
	const token = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const post = (playlist: unknown) => h.send('/', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
		body: JSON.stringify({ prompt: 'bright synth wave', playlist }),
	})

	// Non-string playlist rejected.
	const nonString = await post(12345)
	assert.equal(nonString.status, 400)
	assert.match(await nonString.text(), /Playlist name must be a string/)

	// 65 trimmed chars rejected before starting any workflow.
	const tooLong = await post('a'.repeat(65))
	assert.equal(tooLong.status, 400)
	assert.match(await tooLong.text(), /64 characters or less/)
	assert.equal(h.workflows.size, 0)

	// 64 trimmed chars (even with surrounding whitespace) accepted.
	const exact = await post(`  ${'b'.repeat(64)}  `)
	assert.equal(exact.status, 200)
	const id = await exact.text()
	assert.equal(h.workflows.get(id)?.payload.playlist, 'b'.repeat(64))
})

test('unpaginated list endpoints enforce generous SQL bounds without breaking current sizes', async (t) => {
	const h = setup(t)
	const seenSql: string[] = []
	const origPrepare = h.env.SMOL_D1.prepare.bind(h.env.SMOL_D1)
	h.env.SMOL_D1.prepare = ((sql: string) => {
		seenSql.push(sql)
		return origPrepare(sql)
	}) as typeof h.env.SMOL_D1.prepare

	const token = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const authHeaders = { Authorization: `Bearer ${token}` }

	assert.equal((await h.send('/likes', { headers: authHeaders })).status, 200)
	assert.ok(seenSql.some((s) => s.includes('FROM Likes l') && /\bLIMIT\s+\?/i.test(s)), 'GET /likes must have SQL LIMIT')

	seenSql.length = 0
	assert.equal((await h.send('/created/pending', { headers: authHeaders })).status, 200)
	assert.ok(seenSql.some((s) => s.includes('FROM PendingSmols') && /\bLIMIT\s+\?/i.test(s)), 'GET /created/pending must have SQL LIMIT')

	seenSql.length = 0
	assert.equal((await h.send('/mixtapes/mine', { headers: authHeaders })).status, 200)
	assert.ok(seenSql.some((s) => s.includes('FROM Mixtapes') && /\bLIMIT\s+\?2/i.test(s)), 'GET /mixtapes/mine must have SQL LIMIT')

	seenSql.length = 0
	assert.equal((await h.send('/mixtapes')).status, 200)
	assert.ok(seenSql.some((s) => s.includes('FROM Mixtapes') && /\bLIMIT\s+\?/i.test(s)), 'GET /mixtapes must have SQL LIMIT')

	// Native GET /v1/ios/blocks
	const nowIso = new Date().toISOString()
	const expIso = new Date(Date.now() + 3600_000).toISOString()
	h.db.prepare('INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
		.run('sid-1', OWNER, 'key-1', 'owner', nowIso, expIso)
	const nativeToken = await sign({
		aud: NATIVE_AUDIENCE,
		iss: NATIVE_ISSUER,
		sid: 'sid-1',
		sub: OWNER,
		exp: Math.floor(Date.now() / 1000) + 3600,
	}, NATIVE_SECRET)

	seenSql.length = 0
	assert.equal((await h.send('/v1/ios/blocks', { headers: { Authorization: `Bearer ${nativeToken}` } })).status, 200)
	assert.ok(seenSql.some((s) => s.includes('FROM BlockedUsers') && /\bLIMIT\s+\?/i.test(s)), 'GET /v1/ios/blocks must have SQL LIMIT')
})

test('pruneExpiredGenerationReceipts removes receipts older than 14 days and cleans orphaned admitting PendingSmols', async (t) => {
	const h = setup(t)
	const now = Date.parse('2026-12-10T12:00:00.000Z')
	const expired = new Date(now - GENERATION_RECEIPT_RETENTION_MS - 1000).toISOString()
	const boundary = new Date(now - GENERATION_RECEIPT_RETENTION_MS).toISOString()
	const fresh = new Date(now - GENERATION_RECEIPT_RETENTION_MS + 60_000).toISOString()

	const insertReceipt = h.db.prepare(
		'INSERT INTO GenerationReceipts (owner, request_key, smol_id, status, created_at, request_digest) VALUES (?, ?, ?, ?, ?, ?)'
	)
	const insertPending = h.db.prepare(
		'INSERT INTO PendingSmols (id, address, status, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
	)

	insertReceipt.run(OWNER, 'old-pub', 'smol-old-pub', 'published', expired, 'd1')
	insertReceipt.run(OWNER, 'old-fail', 'smol-old-fail', 'failed', boundary, 'd2')
	insertReceipt.run(OWNER, 'old-admit', 'smol-old-admit', 'admitting', expired, 'd3')
	insertReceipt.run(OWNER, 'fresh-admit', 'smol-fresh-admit', 'admitting', fresh, 'd4')
	insertReceipt.run(OWNER, 'fresh-pub', 'smol-fresh-pub', 'published', fresh, 'd5')

	// Abandoned admitting receipt has an orphaned PendingSmols row; fresh admitting and unrelated pending rows stay.
	insertPending.run('smol-old-admit', OWNER, 'queued', 'aisonggenerator', expired, expired)
	insertPending.run('smol-fresh-admit', OWNER, 'queued', 'aisonggenerator', fresh, fresh)
	insertPending.run('smol-unrelated', OWNER, 'queued', 'aisonggenerator', expired, expired)

	await pruneExpiredGenerationReceipts(h.d1, now)

	const remainingReceipts = h.db.prepare('SELECT request_key FROM GenerationReceipts ORDER BY request_key').all() as Array<{ request_key: string }>
	assert.deepEqual(remainingReceipts.map((r) => r.request_key), ['fresh-admit', 'fresh-pub'])

	const remainingPending = h.db.prepare('SELECT id FROM PendingSmols ORDER BY id').all() as Array<{ id: string }>
	assert.deepEqual(remainingPending.map((r) => r.id), ['smol-fresh-admit', 'smol-unrelated'])
})

test('POST /retry/:id requires authentication and ownership for both failed and published smols', async (t) => {
	const h = setup(t)
	const ownerToken = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const otherToken = await createAuthToken(OTHER, SECRET, 'tester', { db: h.db })

	const failedId = 'a'.repeat(64)
	h.workflows.set(failedId, { status: 'errored', payload: { address: OWNER, prompt: 'owner song', public: true } })
	h.durable.getStorage(failedId).set('payload', {
		address: OWNER,
		prompt: 'owner song',
		public: true,
		instrumental: false,
		provider: 'aisonggenerator',
	})

	const publishedId = 'b'.repeat(64)
	h.db.prepare(`INSERT INTO Smols (Id, Title, Song_1, Address, Public) VALUES (?, 'Done', 's1', ?, 1)`)
		.run(publishedId, OWNER)

	// Anonymous retry (empty body or override) is refused with 401.
	assert.equal((await h.send(`/retry/${failedId}`, { method: 'POST' })).status, 401)
	assert.equal((await h.send(`/retry/${publishedId}`, { method: 'POST' })).status, 401)
	assert.equal((await h.send(`/retry/${failedId}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ override_provider: 'elevenlabs' }),
	})).status, 401)

	// Authenticated non-owner gets 404 for both failed and published smols without creating workflows.
	assert.equal((await h.send(`/retry/${failedId}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${otherToken}` },
	})).status, 404)
	assert.equal((await h.send(`/retry/${publishedId}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${otherToken}` },
	})).status, 404)
	assert.equal(h.workflows.size, 1)

	// Owner succeeds on both failed (spawns successor) and published (returns existing id), never cached.
	const ownerPublished = await h.send(`/retry/${publishedId}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${ownerToken}` },
	})
	assert.equal(ownerPublished.status, 200)
	assert.equal(await ownerPublished.text(), publishedId)
	assert.equal(ownerPublished.headers.get('Cache-Control'), 'private, no-store')

	const ownerFailed = await h.send(`/retry/${failedId}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${ownerToken}` },
	})
	assert.equal(ownerFailed.status, 200)
	const successorId = await ownerFailed.text()
	assert.notEqual(successorId, failedId)
	assert.equal(h.workflows.size, 2)
})
