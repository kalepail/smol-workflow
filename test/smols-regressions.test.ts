import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before, type TestContext } from 'node:test'
import { nativeToScVal } from '@stellar/stellar-sdk'
import { deriveMintPair } from '../src/utils/chain'
import {
	createAuthToken,
	createMockDoNamespace,
	createMockEdgeCache,
	createMockExecutionContext,
	createMockR2Bucket,
	createMockUserQuotaNamespace,
	createSqliteD1,
	createWorkflowStep,
	installCloudflareStubs,
	openRateLimiter,
} from './helpers/harness'
import { createPasskeyFixture as passkey } from './helpers/passkeys'

const SECRET = 'smols-regressions-web-secret'
const NATIVE_SECRET = 'smols-regressions-native-secret'
const OWNER = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'
const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')

let worker: typeof import('../src/index')
let stubs: ReturnType<typeof installCloudflareStubs>

before(async () => {
	stubs = installCloudflareStubs()
	worker = await import('../src/index')
})

after(() => stubs.cleanup())

function setup(t: TestContext) {
	const db = new DatabaseSync(':memory:')
	db.exec(SCHEMA)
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
		async put(key: string, value: string) {
			kv.set(key, value)
		},
		async delete(key: string) {
			kv.delete(key)
		},
	}

	const bucket = createMockR2Bucket()
	const durable = createMockDoNamespace(bucket.bucket)
	const doCalls: string[] = []
	const workflowGetCalls: string[] = []
	const workflowStatusCalls: string[] = []

	// Mirror Cloudflare Workflows production behavior: WORKFLOW.get(id) returns a lazy handle
	// and instance.status() throws `instance.not_found` for unknown IDs.
	const workflows = new Map<string, { status: string }>()
	const wrappedDo = {
		idFromString(id: string) {
			doCalls.push(`idFromString:${id}`)
			return durable.namespace.idFromString(id)
		},
		idFromName(name: string) {
			doCalls.push(`idFromName:${name}`)
			return durable.namespace.idFromName(name)
		},
		newUniqueId() {
			return durable.namespace.newUniqueId()
		},
		get(id: DurableObjectId) {
			doCalls.push(`get:${id.toString()}`)
			return durable.namespace.get(id)
		},
	} as unknown as DurableObjectNamespace<import('../src/do').SmolDurableObject>

	const env = {
		SMOL_D1: d1,
		SMOL_KV: KV,
		SMOL_BUCKET: bucket.bucket,
		DURABLE_OBJECT: wrappedDo,
		NATIVE_API_ENABLED: 'true',
		RATE_LIMITER: openRateLimiter,
		SECRET,
		NATIVE_JWT_SECRET: NATIVE_SECRET,
		KALE_WORKER: { readEntries: async () => ({ latestLedger: 1000, archiveAware: true, entries: [] }) },
		WORKFLOW: {
			async get(id: string) {
				workflowGetCalls.push(id)
				return {
					id,
					async status() {
						workflowStatusCalls.push(id)
						const entry = workflows.get(id)
						if (!entry) throw new Error('instance.not_found')
						return { status: entry.status }
					},
				}
			},
		},
	} as unknown as Env
	createMockUserQuotaNamespace(worker.UserQuotaDO, env)

	async function request(
		path: string,
		opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
	) {
		const context = createMockExecutionContext()
		const res = await worker.app.fetch(
			new Request(`https://api.smol.xyz${path}`, {
				method: opts.method ?? 'GET',
				headers: {
					...opts.headers,
					...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
					...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
			}),
			env,
			context.ctx,
		)
		await context.flush()
		return res
	}

	async function signupNative(username = 'RegUser') {
		const key = passkey()
		const ch = await request('/v1/ios/auth/challenge', { method: 'POST', body: { purpose: 'signup' } })
		assert.equal(ch.status, 200)
		const { challengeId, challenge } = await ch.json() as { challengeId: string; challenge: string }
		const ex = await request('/v1/ios/auth/exchange', {
			method: 'POST',
			body: { type: 'signup', username, challengeId, response: key.registration(challenge) },
		})
		assert.equal(ex.status, 200)
		return await ex.json() as { token: string; user: { address: string; keyId: string; username: string } }
	}

	return {
		db,
		hooks,
		kv,
		env,
		durable,
		doCalls,
		workflowGetCalls,
		workflowStatusCalls,
		workflows,
		request,
		signupNative,
	}
}

test('P0-1: non-existent 64-hex IDs return 404 on web and iOS routes (unauth never touches DO/Workflow; auth handles missing workflow status)', async (t) => {
	const h = setup(t)
	const missingId = 'a'.repeat(64)
	const webToken = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const nativeUser = await h.signupNative()

	// 1. Unauthenticated GET /:id and GET /v1/ios/smols/:id -> 404 without touching DO or Workflow
	const unauthWeb = await h.request(`/${missingId}`)
	assert.equal(unauthWeb.status, 404)
	const unauthIos = await h.request(`/v1/ios/smols/${missingId}`)
	assert.equal(unauthIos.status, 404)
	assert.deepEqual(h.doCalls, [], 'unauthenticated missing 64-hex lookup must not instantiate DO')
	assert.deepEqual(h.workflowGetCalls, [], 'unauthenticated missing 64-hex lookup must not call WORKFLOW.get')
	assert.deepEqual(h.workflowStatusCalls, [], 'unauthenticated missing 64-hex lookup must not call instance.status()')

	// 2. Authenticated GET /:id and GET /v1/ios/smols/:id for non-existent 64-hex ID -> 404 (never 500)
	const authWeb = await h.request(`/${missingId}`, { token: webToken })
	assert.equal(authWeb.status, 404)
	const authIos = await h.request(`/v1/ios/smols/${missingId}`, { token: nativeUser.token })
	assert.equal(authIos.status, 404)
	assert.deepEqual(h.workflowStatusCalls, [], 'missing/unowned DO must 404 before calling instance.status()')

	// 3. Owned in-progress DO whose workflow instance is not found -> 200 with wf: null (never 500)
	const ownedInProgressId = 'b'.repeat(64)
	const stub = h.durable.namespace.get(h.durable.namespace.idFromString(ownedInProgressId))
	await stub.saveStep('payload', { address: OWNER, prompt: 'retro synth' })
	const inProgressWeb = await h.request(`/${ownedInProgressId}`, { token: webToken })
	assert.equal(inProgressWeb.status, 200)
	const body = await inProgressWeb.json() as { kv_do: { payload?: { prompt?: string } }; wf: unknown }
	assert.equal(body.kv_do.payload?.prompt, 'retro synth')
	assert.equal(body.wf, null)

	const ownedNativeId = 'c'.repeat(64)
	const nativeStub = h.durable.namespace.get(h.durable.namespace.idFromString(ownedNativeId))
	await nativeStub.saveStep('payload', { address: nativeUser.user.address, prompt: 'native synth' })
	const inProgressIos = await h.request(`/v1/ios/smols/${ownedNativeId}`, { token: nativeUser.token })
	assert.equal(inProgressIos.status, 200)
	const iosBody = await inProgressIos.json() as { kv_do: { payload?: { prompt?: string } }; wf: unknown }
	assert.equal(iosBody.kv_do.payload?.prompt, 'native synth')
	assert.equal(iosBody.wf, null)
})

test('P0-2: hiding a song with an open MintBatchStatus row (or racing mint) returns 409 and keeps Public = 1', async (t) => {
	const h = setup(t)
	const nativeUser = await h.signupNative()
	const owner = nativeUser.user.address
	const webToken = await createAuthToken(owner, SECRET, 'tester', { db: h.db })

	const submittedId = '1'.repeat(64)
	const queuedId = '2'.repeat(64)
	const raceId = '3'.repeat(64)
	for (const id of [submittedId, queuedId, raceId]) {
		h.db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Public) VALUES (?, ?, ?, ?, 1)')
			.run(id, `Track ${id.slice(0, 4)}`, owner, `${id}-s1`)
	}
	h.db.prepare("INSERT INTO MintBatchStatus (Workflow_Id, Address, Ids, Phase) VALUES ('wf-sub', ?, ?, 'submitted')")
		.run(owner, JSON.stringify([submittedId]))
	h.db.prepare("INSERT INTO MintBatchStatus (Workflow_Id, Address, Ids, Phase) VALUES ('wf-q', ?, ?, 'queued')")
		.run(owner, JSON.stringify([queuedId]))

	// 1. Submitted mint batch blocks both web toggle and native visibility hide with 409 containing 'minted'
	const webSub = await h.request(`/${submittedId}`, { method: 'PUT', token: webToken })
	assert.equal(webSub.status, 409)
	assert.match(await webSub.text(), /minted/i)
	assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(submittedId)?.Public, 1)

	const iosSub = await h.request(`/v1/ios/smols/${submittedId}`, {
		method: 'PUT',
		token: nativeUser.token,
		body: { public: false },
	})
	assert.equal(iosSub.status, 409)
	assert.match(await iosSub.text(), /minted/i)
	assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(submittedId)?.Public, 1)

	// 2. Queued mint batch also blocks hide with 409 containing 'minted' and keeps Public = 1
	const webQueued = await h.request(`/${queuedId}`, { method: 'PUT', token: webToken })
	assert.equal(webQueued.status, 409)
	assert.match(await webQueued.text(), /minted/i)
	assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(queuedId)?.Public, 1)

	const iosQueued = await h.request(`/v1/ios/smols/${queuedId}`, {
		method: 'PUT',
		token: nativeUser.token,
		body: { public: false },
	})
	assert.equal(iosQueued.status, 409)
	assert.match(await iosQueued.text(), /minted/i)
	assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(queuedId)?.Public, 1)

	// 3. Race: MintBatchStatus inserted AFTER initial SELECT/assertNotMinting, right before CAS UPDATE
	let injected = false
	h.hooks.onStatement = (sql) => {
		if (!injected && sql.includes('UPDATE Smols') && sql.includes('SET Public = ?1')) {
			injected = true
			h.db.prepare("INSERT INTO MintBatchStatus (Workflow_Id, Address, Ids, Phase) VALUES ('wf-race', ?, ?, 'submitting')")
				.run(owner, JSON.stringify([raceId]))
		}
	}
	const raceRes = await h.request(`/${raceId}`, { method: 'PUT', token: webToken })
	h.hooks.onStatement = undefined
	assert.equal(injected, true)
	assert.equal(raceRes.status, 409)
	assert.match(await raceRes.text(), /minted/i)
	assert.equal(h.db.prepare('SELECT Public FROM Smols WHERE Id = ?').get(raceId)?.Public, 1)

	// 4. Mint settlement in TxWorkflow ensures Public = 1 on persisted minted songs
	const settleId = '4'.repeat(64)
	const pair = deriveMintPair(settleId)!
	h.db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Public) VALUES (?, ?, ?, ?, 0)')
		.run(settleId, 'Raced Private Track', owner, `${settleId}-s1`)
	const wf = new worker.TxWorkflow({} as ExecutionContext, h.env)
	t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }))
	const stepCache = new Map<string, unknown>([
		['sign transaction#1', 'signed-xdr'],
		['submit transaction#1', { hash: 'f'.repeat(64) }],
		['confirm transaction#1', { returnValue: nativeToScVal([pair.sac, pair.pool]).toXDR('base64'), ledger: 1234 }],
	])
	await wf.run(
		{
			instanceId: 'wf-settle-public',
			payload: { type: 'mint', xdr: 'unused', sub: owner, ownerSub: owner, entropy: settleId, trackStatus: false },
			timestamp: new Date(),
		},
		createWorkflowStep(stepCache).step as never,
	)
	const settled = h.db.prepare('SELECT Public, Mint_Token, Mint_Amm FROM Smols WHERE Id = ?').get(settleId) as {
		Public: number
		Mint_Token: string | null
		Mint_Amm: string | null
	}
	assert.equal(settled.Public, 1)
	assert.equal(settled.Mint_Token, pair.sac)
	assert.equal(settled.Mint_Amm, pair.pool)
})

test('P1-3: authenticated GET /:id and GET /v1/ios/smols/:id return private, no-store while anonymous stays publicly cacheable', async (t) => {
	const h = setup(t)
	const nativeUser = await h.signupNative()
	const webToken = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const songId = '5'.repeat(64)
	h.db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Public) VALUES (?, ?, ?, ?, 1)')
		.run(songId, 'Fresh State', OWNER, `${songId}-s1`)
	h.kv.set(songId, JSON.stringify({ nsfw: { safe: true, categories: [] } }))

	// Authenticated web & native GET must never browser-cache stale state
	const authWeb = await h.request(`/${songId}?no_view=1`, { token: webToken })
	assert.equal(authWeb.status, 200)
	assert.equal(authWeb.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(authWeb.headers.get('CDN-Cache-Control'), 'no-store')

	const authIos = await h.request(`/v1/ios/smols/${songId}?no_view=1`, { token: nativeUser.token })
	assert.equal(authIos.status, 200)
	assert.equal(authIos.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(authIos.headers.get('CDN-Cache-Control'), 'no-store')

	// Signed-out anonymous web GET remains publicly cacheable; /v1/ios/* stays private, no-store via route middleware
	const anonWeb = await h.request(`/${songId}?no_view=1`)
	assert.equal(anonWeb.status, 200)
	assert.equal(anonWeb.headers.get('Cache-Control'), 'public, max-age=30, stale-while-revalidate=60')
	assert.equal(anonWeb.headers.get('CDN-Cache-Control'), null)

	const anonIos = await h.request(`/v1/ios/smols/${songId}?no_view=1`)
	assert.equal(anonIos.status, 200)
	assert.equal(anonIos.headers.get('Cache-Control'), 'private, no-store')
	assert.equal(anonIos.headers.get('CDN-Cache-Control'), 'no-store')
})

test('P1-5: swapSmol bumps MixtapeState.Epoch and invalidates cached GET /mixtapes/:id immediately', async (t) => {
	const h = setup(t)
	const webToken = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const edge = createMockEdgeCache()
	const oldCaches = globalThis.caches
	Reflect.set(globalThis, 'caches', { default: edge.cache, open: async () => edge.cache })
	t.after(() => Reflect.set(globalThis, 'caches', oldCaches))
	t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }))

	const inMixtapeId = '6'.repeat(64)
	const standaloneId = '7'.repeat(64)
	h.db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Song_2, Public) VALUES (?, ?, ?, ?, ?, 1)')
		.run(inMixtapeId, 'Mixtape Track', OWNER, 'take-1', 'take-2')
	h.db.prepare('INSERT INTO Smols (Id, Title, Address, Song_1, Song_2, Public) VALUES (?, ?, ?, ?, ?, 1)')
		.run(standaloneId, 'Standalone Track', OWNER, 'solo-1', 'solo-2')
	h.db.prepare('INSERT INTO Mixtapes (Id, Title, Desc, Smols, Address) VALUES (?, ?, ?, ?, ?)')
		.run('mix-swap-1', 'Swap Mix', 'Testing fresh Song_1', inMixtapeId, OWNER)

	// Warm GET /mixtapes/:id edge cache under the initial epoch
	const beforeMix = await h.request('/mixtapes/mix-swap-1')
	assert.equal(beforeMix.status, 200)
	const beforeJson = await beforeMix.json() as { Smols: Array<{ Id: string; Song_1: string }> }
	assert.equal(beforeJson.Smols[0]?.Song_1, 'take-1')

	const epochBefore = (h.db.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').get() as { Epoch: number }).Epoch

	// Swap primary take on the mixtape track -> Epoch bumps by 1 and GET /mixtapes/:id serves take-2 immediately
	const swapRes = await h.request(`/${inMixtapeId}/take-2`, { method: 'PUT', token: webToken })
	assert.equal(swapRes.status, 204)

	const epochAfter = (h.db.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').get() as { Epoch: number }).Epoch
	assert.equal(epochAfter, epochBefore + 1)

	const afterMix = await h.request('/mixtapes/mix-swap-1')
	assert.equal(afterMix.status, 200)
	const afterJson = await afterMix.json() as { Smols: Array<{ Id: string; Song_1: string }> }
	assert.equal(afterJson.Smols[0]?.Song_1, 'take-2')

	// Swapping a song not in any mixtape succeeds without bumping MixtapeState.Epoch
	const standaloneSwap = await h.request(`/${standaloneId}/solo-2`, { method: 'PUT', token: webToken })
	assert.equal(standaloneSwap.status, 204)
	assert.equal(
		(h.db.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').get() as { Epoch: number }).Epoch,
		epochAfter,
	)
})
