import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import radio from '../src/api/radio'
import type { HonoEnv } from '../src/types'
import { allowedCorsOrigin } from '../src/utils/cors'

const app = new Hono<HonoEnv>()
app.route('/radio', radio)
app.onError((err, c) => (err instanceof HTTPException ? err.getResponse() : c.json({ error: 'internal' }, 500)))
import {
	computeDiscoveryScore,
	computeUnderHeardBoost,
	fuseRadioNeighborhood,
	passesRelevanceGate,
	radioParamsForDiscovery,
	resolveDiscoveryLevel,
	sequenceRadioCandidates,
	signRadioCursor,
	verifyRadioCursor,
	type D1RadioRow,
	type RadioCursorPayload,
	type RadioResponse,
} from '../src/utils/radio'
import { SEARCH_INDEX_VERSION } from '../src/utils/search'

type FixtureSong = D1RadioRow & {
	kv?: WorkflowSteps | null
}

function makeMockEnv(options: {
	songs: FixtureSong[]
	vectorBySeed?: Record<string, Partial<Record<'s' | 't' | 'l' | 'd', Array<{ id: string; score: number }>>>>
	vectorThrows?: boolean
	likesById?: Record<string, number>
	extraCorsOrigins?: string
}) {
	const songMap = new Map(options.songs.map((s) => [s.Id, s]))
	let vectorCalls = 0
	let kvReads = 0

	const env = {
		SECRET: 'test-radio-hmac-secret-32-bytes-minimum',
		EXTRA_CORS_ORIGINS: options.extraCorsOrigins,
		SMOL_KV: {
			get: async (key: string | string[]) => {
				if (Array.isArray(key)) {
					kvReads += 1
					const out = new Map<string, WorkflowSteps | null>()
					for (const k of key) {
						out.set(k, songMap.get(k)?.kv ?? null)
					}
					return out
				}
				kvReads += 1
				return songMap.get(key)?.kv ?? null
			},
		},
		SMOL_SEARCH_INDEX: {
			queryById: async (vectorId: string) => {
				vectorCalls += 1
				if (options.vectorThrows) {
					throw new Error('Vectorize unavailable')
				}
				const colon = vectorId.lastIndexOf(':')
				const base = vectorId.slice(0, colon)
				const mod = vectorId.slice(colon + 1) as 's' | 't' | 'l' | 'd'
				// Resolve smolId back from base64url encoding used by buildVectorId
				const matchedSong = options.songs.find((s) => {
					const encoded = /^[0-9a-f]+$/i.test(s.Id) && s.Id.length % 2 === 0
						? Buffer.from(s.Id, 'hex').toString('base64url')
						: Buffer.from(s.Id, 'utf8').toString('base64url')
					return encoded === base
				})
				const list = matchedSong ? options.vectorBySeed?.[matchedSong.Id]?.[mod] ?? [] : []
				return {
					count: list.length,
					matches: list.map((item) => ({
						id: `${item.id}:${mod}`,
						score: item.score,
						metadata: { smol_id: item.id, modality: mod === 's' ? 'style' : mod === 't' ? 'title' : mod === 'l' ? 'lyrics' : 'description' },
					})),
				}
			},
		},
		SMOL_D1: {
			prepare(sql: string) {
				return {
					bind(...args: unknown[]) {
						return {
							first: async () => {
								if (sql.includes('WHERE Smols.Id = ?')) {
									const id = String(args[0])
									const row = songMap.get(id)
									if (!row || row.Public !== 1) return null
									return row
								}
								return null
							},
							all: async () => {
								if (sql.includes('FROM Likes')) {
									const results = args
										.map((id) => ({ Id: String(id), LikeCount: options.likesById?.[String(id)] ?? 0 }))
										.filter((r) => r.LikeCount > 0)
									return { results }
								}
								if (sql.includes('WHERE Smols.Id IN')) {
									const wanted = new Set(args.map((a) => String(a)))
									const results = options.songs.filter((s) => s.Public === 1 && wanted.has(s.Id))
									return { results }
								}
								if (sql.includes('ORDER BY Smols.Created_At DESC')) {
									const results = options.songs
										.filter((s) => s.Public === 1)
										.sort((a, b) => b.Created_At.localeCompare(a.Created_At))
									return { results }
								}
								return { results: [] }
							},
						}
					},
				}
			},
		},
	} as unknown as Env

	return {
		env,
		get vectorCalls() {
			return vectorCalls
		},
		get kvReads() {
			return kvReads
		},
	}
}

function readyKv(overrides: Partial<WorkflowSteps> = {}): WorkflowSteps {
	return {
		nsfw: { safe: true, categories: [] },
		search: {
			status: 'ready',
			version: SEARCH_INDEX_VERSION,
			indexed_at: '2026-12-01T00:00:00.000Z',
		},
		...overrides,
	} as WorkflowSteps
}

test('resolveDiscoveryLevel & radioParamsForDiscovery interpolate cleanly for continuous slider and modes', () => {
	assert.equal(resolveDiscoveryLevel({}), 0.5)
	assert.equal(resolveDiscoveryLevel({ mode: 'close' }), 0)
	assert.equal(resolveDiscoveryLevel({ mode: 'balanced' }), 0.5)
	assert.equal(resolveDiscoveryLevel({ mode: 'discover' }), 1)
	assert.equal(resolveDiscoveryLevel({ discovery: 0.75 }), 0.75)
	assert.equal(resolveDiscoveryLevel({ discovery: 9 }), 1)

	const close = radioParamsForDiscovery(0)
	const balanced = radioParamsForDiscovery(0.5)
	const discover = radioParamsForDiscovery(1)
	assert.ok(close.tau > balanced.tau && balanced.tau > discover.tau)
	assert.ok(close.alpha < balanced.alpha && balanced.alpha < discover.alpha)
})

test('under-heard boost smoothly favors low-play tracks inside relevance gate, while gate blocks weak noise', () => {
	assert.equal(computeUnderHeardBoost(0), 1)
	assert.ok(computeUnderHeardBoost(9) > 0.48 && computeUnderHeardBoost(9) < 0.52)
	assert.equal(computeUnderHeardBoost(100), 0)
	assert.equal(computeUnderHeardBoost(5000), 0)

	const fused = fuseRadioNeighborhood({
		style: [
			{ smolId: 'hit', rank: 1, rawScore: 0.9 },
			{ smolId: 'gem', rank: 4, rawScore: 0.86 },
		],
		title: [{ smolId: 'title-only-noise', rank: 1, rawScore: 0.95 }],
		lyrics: [{ smolId: 'hit', rank: 2, rawScore: 0.8 }, { smolId: 'gem', rank: 3, rawScore: 0.8 }],
		description: [],
	})

	const params = radioParamsForDiscovery(0.5)
	// Title-only match with 0 shared tags fails the relevance gate even at rank 1
	assert.equal(passesRelevanceGate(fused.get('title-only-noise')!, params.tau, 0), false)
	assert.equal(passesRelevanceGate(fused.get('hit')!, params.tau, 1), true)
	assert.equal(passesRelevanceGate(fused.get('gem')!, params.tau, 1), true)

	const now = Date.parse('2026-12-10T00:00:00Z')
	const hitScore = computeDiscoveryScore({
		relevance: fused.get('hit')!.score,
		plays: 500,
		createdAt: '2026-10-01T00:00:00Z',
		referenceMs: now,
		tagJaccardScore: 0.5,
		likeCount: 20,
		params,
	})
	const gemScore = computeDiscoveryScore({
		relevance: fused.get('gem')!.score,
		plays: 1,
		createdAt: '2026-12-08T00:00:00Z',
		referenceMs: now,
		tagJaccardScore: 0.5,
		likeCount: 0,
		params,
	})
	assert.ok(gemScore > hitScore, 'Relevant under-heard song should beat slightly closer popular hit')
})

test('sequenceRadioCandidates enforces hard 1-back artist spacing, single-artist relaxation, and deterministic jitter', () => {
	const items = [
		{ id: 'a1', address: 'artistA', baseScore: 0.90 },
		{ id: 'a2', address: 'artistA', baseScore: 0.89 },
		{ id: 'b1', address: 'artistB', baseScore: 0.85 },
		{ id: 'c1', address: 'artistC', baseScore: 0.84 },
	]
	const run1 = sequenceRadioCandidates(items, {
		count: 4,
		sessionSeed: 'seed-12345678',
		epsilon: 0.02,
		recentArtists: ['artistA'],
	})
	const run2 = sequenceRadioCandidates(items, {
		count: 4,
		sessionSeed: 'seed-12345678',
		epsilon: 0.02,
		recentArtists: ['artistA'],
	})

	assert.deepEqual(run1.selected.map((x) => x.id), run2.selected.map((x) => x.id))
	// First picked track cannot be artistA because seed artist was artistA
	assert.notEqual(run1.selected[0].address, 'artistA')
	// No two consecutive tracks share an artist
	for (let i = 1; i < run1.selected.length; i += 1) {
		assert.notEqual(run1.selected[i].address, run1.selected[i - 1].address)
	}

	// Single-artist catalog relaxes cleanly without dropping tracks
	const solo = sequenceRadioCandidates(
		[
			{ id: 's1', address: 'artistA', baseScore: 0.9 },
			{ id: 's2', address: 'artistA', baseScore: 0.8 },
		],
		{ count: 2, sessionSeed: 'seed-12345678', epsilon: 0.01, recentArtists: ['artistA'] }
	)
	assert.equal(solo.selected.length, 2)
})

test('HMAC radio cursor validates signature, viewer, seedId, and expiration', () => {
	const secret = 'unit-test-secret'
	const now = Date.parse('2026-12-10T10:00:00Z')
	const payload: RadioCursorPayload = {
		v: 2,
		seedId: 'seed-1',
		viewer: 'anon',
		discovery: 0.5,
		startedAt: now,
		issuedAt: now,
		sessionSeed: 'abcdef123456',
		issuedIds: ['seed-1', 't1'],
		recentArtists: ['artistA'],
		expandedHops: [],
		reserveIds: ['t2'],
	}
	const token = signRadioCursor(payload, secret)
	const verified = verifyRadioCursor(token, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 1000 })
	assert.deepEqual(verified.issuedIds, ['seed-1', 't1'])

	assert.throws(() => verifyRadioCursor(`${token}x`, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 1000 }))
	assert.throws(() => verifyRadioCursor(token, secret, { seedId: 'seed-2', viewer: 'anon', nowMs: now + 1000 }))
	assert.throws(() => verifyRadioCursor(token, secret, { seedId: 'seed-1', viewer: 'user-1', nowMs: now + 1000 }))
	assert.throws(() => verifyRadioCursor(token, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 7 * 60 * 60 * 1000 }))

	// The expiry slides with each page: a station started 10 hours ago keeps going while it is listened to.
	const hour = 60 * 60 * 1000
	const refreshed = signRadioCursor({ ...payload, issuedAt: now + 10 * hour }, secret)
	const live = verifyRadioCursor(refreshed, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 15 * hour })
	assert.equal(live.startedAt, now, 'scoring keeps the session start')
	assert.equal(live.issuedAt, now + 10 * hour)
	assert.throws(() => verifyRadioCursor(refreshed, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 16 * hour + 1 }),
		/Radio session expired/)
	const v1 = signRadioCursor({ ...payload, v: 1 } as unknown as RadioCursorPayload, secret)
	assert.throws(() => verifyRadioCursor(v1, secret, { seedId: 'seed-1', viewer: 'anon', nowMs: now + 1000 }), /Invalid radio cursor/)
})

test('POST /radio/:seedId & /next deliver vector tracks, drain reserve without extra Vectorize queries, and drop NSFW candidates', async () => {
	const songs: FixtureSong[] = [
		{ Id: 'seed01', Address: 'creator0', Username: 'seed_user', Title: 'Neon Drive', Song_1: 'm0', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-01T00:00:00Z', Public: 1, Plays: 40, Instrumental: 0, Tags: 'synthwave,night', kv: readyKv() },
		{ Id: 'cand01', Address: 'creator1', Username: 'alice', Title: 'Midnight Pulse', Song_1: 'm1', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-09T00:00:00Z', Public: 1, Plays: 2, Instrumental: 0, Tags: 'synthwave,night', kv: readyKv() },
		{ Id: 'cand02', Address: 'creator2', Username: 'bob', Title: 'Chrome Horizon', Song_1: 'm2', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-05T00:00:00Z', Public: 1, Plays: 15, Instrumental: 0, Tags: 'synthwave', kv: readyKv() },
		{ Id: 'cand03', Address: 'creator3', Username: 'cara', Title: 'Unsafe Song', Song_1: 'm3', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-06T00:00:00Z', Public: 1, Plays: 0, Instrumental: 0, Tags: 'synthwave', kv: readyKv({ nsfw: { safe: false, categories: ['S1'] } }) },
		{ Id: 'cand04', Address: 'creator4', Username: 'dan', Title: 'Starlight Run', Song_1: 'm4', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-07T00:00:00Z', Public: 1, Plays: 5, Instrumental: 0, Tags: 'synthwave,retro', kv: readyKv() },
		{ Id: 'cand05', Address: 'creator5', Username: 'eve', Title: 'Cyber Drift', Song_1: 'm5', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-08T00:00:00Z', Public: 1, Plays: 1, Instrumental: 0, Tags: 'synthwave,night', kv: readyKv() },
	]

	const mock = makeMockEnv({
		songs,
		vectorBySeed: {
			seed01: {
				s: [
					{ id: 'cand01', score: 0.92 },
					{ id: 'cand02', score: 0.90 },
					{ id: 'cand03', score: 0.89 },
					{ id: 'cand04', score: 0.88 },
					{ id: 'cand05', score: 0.87 },
				],
				t: [
					{ id: 'cand01', score: 0.85 },
					{ id: 'cand02', score: 0.84 },
					{ id: 'cand04', score: 0.83 },
					{ id: 'cand05', score: 0.82 },
				],
			},
		},
	})

	const startRes = await app.fetch(
		new Request('https://api.smol.xyz/radio/seed01', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ limit: 2, sessionSeed: 'session-test-seed-1' }),
		}),
		mock.env
	)
	assert.equal(startRes.status, 200)
	assert.equal(startRes.headers.get('Cache-Control'), 'private, no-store')
	const page1 = await startRes.json() as RadioResponse
	assert.equal(page1.source, 'vector')
	assert.equal(page1.tracks.length, 2)
	assert.ok(page1.cursor)
	assert.ok(!page1.tracks.some((t) => t.Id === 'cand03'), 'NSFW track must be filtered out')
	assert.equal(mock.vectorCalls, 4, 'Start queries 4 Vectorize modalities')

	// Second page should drain frozen reserve with ZERO additional Vectorize queries
	const nextRes = await app.fetch(
		new Request('https://api.smol.xyz/radio/seed01/next', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ cursor: page1.cursor, limit: 2 }),
		}),
		mock.env
	)
	assert.equal(nextRes.status, 200)
	const page2 = await nextRes.json() as RadioResponse
	assert.equal(page2.tracks.length, 2)
	assert.equal(mock.vectorCalls, 4, 'Reserve drain must not invoke Vectorize again')
	const seen = new Set([...page1.tracks.map((t) => t.Id), ...page2.tracks.map((t) => t.Id)])
	assert.equal(seen.size, 4, 'No duplicate tracks across pages')
	assert.ok(!seen.has('cand03'))
	const decode = (cursor: string | null) => JSON.parse(Buffer.from(cursor!.split('.')[0], 'base64url').toString('utf8')) as RadioCursorPayload
	const [first, second] = [decode(page1.cursor), decode(page2.cursor)]
	assert.equal(first.issuedAt, first.startedAt)
	assert.equal(second.startedAt, first.startedAt)
	assert.ok(second.issuedAt >= first.issuedAt, 'each page re-signs the cursor with a fresh expiry')
})

test('unindexed brand-new song uses instant D1 tag fallback instead of 409; private song returns 404', async () => {
	const songs: FixtureSong[] = [
		{ Id: 'fresh01', Address: 'creator0', Username: 'newbie', Title: 'Fresh Drop', Song_1: 'm0', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-10T09:00:00Z', Public: 1, Plays: 0, Instrumental: 0, Tags: 'lofi,chill', kv: { nsfw: { safe: true, categories: [] }, search: { status: 'queued', version: SEARCH_INDEX_VERSION } } as WorkflowSteps },
		{ Id: 'match01', Address: 'creator1', Username: 'chillmaker', Title: 'Rainy Beats', Song_1: 'm1', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-09T00:00:00Z', Public: 1, Plays: 3, Instrumental: 0, Tags: 'lofi,jazz', kv: readyKv() },
		{ Id: 'priv01', Address: 'creator2', Username: 'secret', Title: 'Secret Track', Song_1: 'm2', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-09T00:00:00Z', Public: 0, Plays: 0, Instrumental: 0, Tags: 'lofi', kv: readyKv() },
	]
	const mock = makeMockEnv({ songs })

	const res = await app.fetch(
		new Request('https://api.smol.xyz/radio/fresh01', { method: 'POST' }),
		mock.env
	)
	assert.equal(res.status, 200)
	const body = await res.json() as RadioResponse
	assert.equal(body.source, 'tags')
	assert.deepEqual(body.tracks.map((t) => t.Id), ['match01'])

	const privRes = await app.fetch(
		new Request('https://api.smol.xyz/radio/priv01', { method: 'POST' }),
		mock.env
	)
	assert.equal(privRes.status, 404)
})

test('Anchored Drift expands from accepted hop and enforces tag+instrumental gate for hop-only candidates', async () => {
	const songs: FixtureSong[] = [
		{ Id: 'seed01', Address: 'c0', Username: 'u0', Title: 'Seed', Song_1: 'm0', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-01T00:00:00Z', Public: 1, Plays: 20, Instrumental: 0, Tags: 'indie,dream pop', kv: readyKv() },
		{ Id: 'hop01', Address: 'c1', Username: 'u1', Title: 'Hop Song', Song_1: 'm1', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-02T00:00:00Z', Public: 1, Plays: 10, Instrumental: 0, Tags: 'indie,shoegaze', kv: readyKv() },
		{ Id: 'goodHop', Address: 'c2', Username: 'u2', Title: 'Dreamy Indie', Song_1: 'm2', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-03T00:00:00Z', Public: 1, Plays: 2, Instrumental: 0, Tags: 'indie,dream pop', kv: readyKv() },
		{ Id: 'badHopOffGenre', Address: 'c3', Username: 'u3', Title: 'Death Metal', Song_1: 'm3', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-03T00:00:00Z', Public: 1, Plays: 0, Instrumental: 0, Tags: 'metal,thrash', kv: readyKv() },
		{ Id: 'badHopInst', Address: 'c4', Username: 'u4', Title: 'Indie Instrumental', Song_1: 'm4', Mint_Token: null, Mint_Amm: null, Created_At: '2026-12-03T00:00:00Z', Public: 1, Plays: 0, Instrumental: 1, Tags: 'indie,dream pop', kv: readyKv() },
	]
	const mock = makeMockEnv({
		songs,
		vectorBySeed: {
			seed01: {
				s: [{ id: 'hop01', score: 0.9 }],
				t: [{ id: 'hop01', score: 0.8 }],
			},
			hop01: {
				s: [
					{ id: 'goodHop', score: 0.92 },
					{ id: 'badHopOffGenre', score: 0.95 },
					{ id: 'badHopInst', score: 0.94 },
				],
				t: [
					{ id: 'goodHop', score: 0.85 },
					{ id: 'badHopOffGenre', score: 0.88 },
					{ id: 'badHopInst', score: 0.87 },
				],
			},
		},
	})

	const startRes = await app.fetch(
		new Request('https://api.smol.xyz/radio/seed01', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ limit: 5 }),
		}),
		mock.env
	)
	const page1 = await startRes.json() as RadioResponse
	assert.deepEqual(page1.tracks.map((t) => t.Id), ['hop01'])

	const nextRes = await app.fetch(
		new Request('https://api.smol.xyz/radio/seed01/next', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ cursor: page1.cursor, acceptedIds: ['hop01'] }),
		}),
		mock.env
	)
	assert.equal(nextRes.status, 200)
	const page2 = await nextRes.json() as RadioResponse
	assert.deepEqual(page2.tracks.map((t) => t.Id), ['goodHop'])
})

test('EXTRA_CORS_ORIGINS allows preview subdomain when configured and denies when unset', () => {
	assert.equal(allowedCorsOrigin('https://radio.smol.xyz', false), null)
	assert.equal(allowedCorsOrigin('https://radio.smol.xyz', false, 'https://radio.smol.xyz'), 'https://radio.smol.xyz')
	assert.equal(allowedCorsOrigin('https://evil.example', false, 'https://radio.smol.xyz'), null)
})
