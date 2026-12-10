import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { catalogFilter, isRestrictedNsfw } from './moderation'
import { USERNAME_COLUMN_SQL } from './username'
import {
	extractSmolId,
	isSearchQueryableState,
	MODALITY_WEIGHTS,
	querySimilarModalities,
	SEARCH_INDEX_VERSION,
	SEARCH_MODALITIES,
	SEARCH_RRF_K,
	type SearchModality,
} from './search'

export const RADIO_ALGO_VERSION = 'v1'
export const RADIO_DEFAULT_LIMIT = 10
export const RADIO_MAX_LIMIT = 20
export const RADIO_RESERVE_SIZE = 10
export const RADIO_MAX_ISSUED_IDS = 256
export const RADIO_MAX_EXPANDED_HOPS = 16
/** A cursor expires this long after it was issued, so a station keeps playing while someone listens. */
export const RADIO_CURSOR_TTL_MS = 6 * 60 * 60 * 1000
export const RADIO_VECTOR_TOP_K = 50
const RADIO_SHORTLIST_CAP = 80
const RADIO_FALLBACK_WINDOW = 160
const RADIO_RETRIEVAL_CACHE_TTL_SECONDS = 300
const RADIO_RRF_MAX_SUM = Object.values(MODALITY_WEIGHTS).reduce((acc, w) => acc + w, 0) // 2.5
const RADIO_FEEDBACK_MAX = 8
const DAY_MS = 24 * 60 * 60 * 1000

export type RadioMode = 'close' | 'balanced' | 'discover'
export type RadioSource = 'vector' | 'tags' | 'instrumental'

export type RadioParams = {
	tau: number
	alpha: number
	beta: number
	epsilon: number
}

export type RadioSeedDto = {
	Id: string
	Title: string
	Address: string | null
	Username: string | null
	Song_1: string
	Created_At: string
	Public: number
}

export type RadioTrackDto = {
	Id: string
	Address: string | null
	Username: string | null
	Title: string
	Song_1: string
	Mint_Token: string | null
	Mint_Amm: string | null
	Created_At: string
	Public: number
	Plays: number
}

export type RadioResponse = {
	seed: RadioSeedDto
	tracks: RadioTrackDto[]
	cursor: string | null
	source: RadioSource
	exhausted: boolean
}

export type RadioCursorPayload = {
	v: 2
	seedId: string
	viewer: string
	discovery: number
	startedAt: number
	/** When this cursor was signed: the expiry slides with every page. */
	issuedAt: number
	sessionSeed: string
	issuedIds: string[]
	recentArtists: string[]
	expandedHops: string[]
	reserveIds: string[]
}

export type ModalityRankEntry = {
	smolId: string
	rank: number
	rawScore: number
}

export type CachedNeighborhood = Record<SearchModality, ModalityRankEntry[]>

export type FusedVectorCandidate = {
	smolId: string
	score: number // S(c) in [0, 1]
	styleRank: number | null
	matchedModalities: number
}

export type D1RadioRow = {
	Id: string
	Address: string | null
	Username: string | null
	Title: string
	Song_1: string
	Mint_Token: string | null
	Mint_Amm: string | null
	Created_At: string
	Public: number
	Plays: number | null
	Instrumental: number | null
	Tags: string | null
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value))
}

function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t
}

/**
 * Resolve continuous `discovery` in [0, 1] (default 0.5) from optional `discovery` or `mode`.
 * Supports the v1.1 continuous Discovery slider while accepting `close` / `balanced` / `discover`.
 */
export function resolveDiscoveryLevel(input: { discovery?: unknown; mode?: unknown }): number {
	if (typeof input.discovery === 'number' && Number.isFinite(input.discovery)) {
		return clamp(Math.round(input.discovery * 1000) / 1000, 0, 1)
	}
	if (input.mode === 'close') return 0
	if (input.mode === 'discover') return 1
	if (input.mode === 'balanced' || input.mode === undefined) return 0.5
	throw new HTTPException(400, { message: 'Invalid radio mode' })
}

/** Piecewise-linear interpolation through (close=0, balanced=0.5, discover=1). */
export function radioParamsForDiscovery(discovery: number): RadioParams {
	const d = clamp(discovery, 0, 1)
	if (d <= 0.5) {
		const t = d / 0.5
		return {
			tau: lerp(0.35, 0.28, t),
			alpha: lerp(0.035, 0.08, t),
			beta: lerp(0.01, 0.04, t),
			epsilon: lerp(0.008, 0.02, t),
		}
	}
	const t = (d - 0.5) / 0.5
	return {
		tau: lerp(0.28, 0.24, t),
		alpha: lerp(0.08, 0.12, t),
		beta: lerp(0.04, 0.05, t),
		epsilon: lerp(0.02, 0.035, t),
	}
}

export function clampRadioLimit(limit: unknown): number {
	if (limit === undefined || limit === null) return RADIO_DEFAULT_LIMIT
	if (typeof limit !== 'number' || !Number.isFinite(limit)) {
		throw new HTTPException(400, { message: 'Invalid radio limit' })
	}
	const int = Math.floor(limit)
	if (int < 1) return 1
	return Math.min(int, RADIO_MAX_LIMIT)
}

export function normalizeSessionSeed(input: unknown): string {
	if (typeof input === 'string') {
		const trimmed = input.trim()
		if (/^[a-zA-Z0-9_-]{8,64}$/.test(trimmed)) return trimmed
	}
	return createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 32)
}

export function normalizeTags(rawTags: string | null | undefined, extraStyle?: string[] | null): Set<string> {
	const out = new Set<string>()
	const push = (value: string) => {
		const cleaned = value.trim().toLowerCase().replace(/\s+/g, ' ')
		if (cleaned.length > 0 && cleaned.length <= 48 && out.size < 24) {
			out.add(cleaned)
		}
	}

	if (rawTags && rawTags.trim()) {
		const trimmed = rawTags.trim()
		if (trimmed.startsWith('[')) {
			try {
				const parsed = JSON.parse(trimmed)
				if (Array.isArray(parsed)) {
					for (const item of parsed) {
						if (typeof item === 'string') push(item)
					}
				}
			} catch {
				for (const part of trimmed.split(',')) push(part)
			}
		} else {
			for (const part of trimmed.split(',')) push(part)
		}
	}

	if (Array.isArray(extraStyle)) {
		for (const item of extraStyle) {
			if (typeof item === 'string') push(item)
		}
	}

	return out
}

export function tagJaccard(a: Set<string>, b: Set<string>): { jaccard: number; shared: number } {
	if (a.size === 0 || b.size === 0) return { jaccard: 0, shared: 0 }
	let shared = 0
	for (const item of a) {
		if (b.has(item)) shared += 1
	}
	const union = a.size + b.size - shared
	return { jaccard: union > 0 ? shared / union : 0, shared }
}

/**
 * Normalized 4-modality RRF on a fixed [0, 1] scale (denominator stays 2.5 even on partial failure).
 * Deduplicates by smolId within each modality keeping the best rank.
 */
export function fuseRadioNeighborhood(neighborhood: CachedNeighborhood): Map<string, FusedVectorCandidate> {
	const map = new Map<string, { rrf: number; styleRank: number | null; matchedModalities: number }>()

	for (const modality of SEARCH_MODALITIES) {
		const entries = neighborhood[modality] ?? []
		const weight = MODALITY_WEIGHTS[modality]
		const seen = new Set<string>()

		for (const entry of entries) {
			if (!entry.smolId || seen.has(entry.smolId)) continue
			seen.add(entry.smolId)

			const existing = map.get(entry.smolId) ?? { rrf: 0, styleRank: null, matchedModalities: 0 }
			existing.rrf += weight / (SEARCH_RRF_K + entry.rank)
			existing.matchedModalities += 1
			if (modality === 'style') {
				existing.styleRank = entry.rank
			}
			map.set(entry.smolId, existing)
		}
	}

	const out = new Map<string, FusedVectorCandidate>()
	for (const [smolId, agg] of map) {
		out.set(smolId, {
			smolId,
			score: ((SEARCH_RRF_K + 1) * agg.rrf) / RADIO_RRF_MAX_SUM,
			styleRank: agg.styleRank,
			matchedModalities: agg.matchedModalities,
		})
	}
	return out
}

export function passesRelevanceGate(
	candidate: FusedVectorCandidate,
	tau: number,
	sharedTagCount: number
): boolean {
	if (candidate.score < tau) return false
	if (candidate.styleRank !== null && candidate.styleRank <= 40) return true
	if (candidate.matchedModalities >= 2 && sharedTagCount >= 1) return true
	return false
}

export function computeUnderHeardBoost(plays: number | null | undefined): number {
	const p = Math.max(0, typeof plays === 'number' && Number.isFinite(plays) ? plays : 0)
	return clamp(1 - Math.log1p(p) / Math.log(101), 0, 1)
}

export function computeFreshness(createdAt: string | null | undefined, referenceMs: number): number {
	if (!createdAt) return 0
	const parsed = Date.parse(createdAt)
	if (!Number.isFinite(parsed)) return 0
	const ageDays = Math.max(0, (referenceMs - parsed) / DAY_MS)
	return Math.pow(2, -ageDays / 14)
}

export function computeDiscoveryScore(input: {
	relevance: number
	plays: number | null | undefined
	createdAt: string | null | undefined
	referenceMs: number
	tagJaccardScore: number
	likeCount: number
	params: RadioParams
}): number {
	const u = computeUnderHeardBoost(input.plays)
	const f = computeFreshness(input.createdAt, input.referenceMs)
	const l = Math.min(1, Math.log1p(Math.max(0, input.likeCount)) / Math.log(11))
	return (
		input.relevance
		+ input.params.alpha * u
		+ input.params.beta * (f * u)
		+ 0.03 * input.tagJaccardScore
		+ 0.01 * l
	)
}

export function deterministicJitter(sessionSeed: string, candidateId: string, epsilon: number): number {
	const digest = createHash('sha256')
		.update(`${RADIO_ALGO_VERSION}:${sessionSeed}:${candidateId}`)
		.digest()
	const uint32 = digest.readUInt32BE(0)
	const u = uint32 / 0x100000000 // [0, 1)
	return epsilon * (2 * u - 1)
}

export type SequenceableCandidate = {
	id: string
	address: string | null
	baseScore: number
}

/**
 * Greedy artist-spaced sequencer with deterministic session jitter and optional recent-skip artist penalty.
 * Never picks the same non-null artist back-to-back unless every remaining candidate belongs to that artist.
 */
export function sequenceRadioCandidates<T extends SequenceableCandidate>(
	candidates: T[],
	options: {
		count: number
		sessionSeed: string
		epsilon: number
		recentArtists: string[]
		skippedArtists?: Set<string>
	}
): { selected: T[]; recentArtists: string[] } {
	const pool = [...candidates]
	const selected: T[] = []
	const recent = [...options.recentArtists].slice(0, 3) // [mostRecent, 2Back, 3Back]
	const skippedArtists = options.skippedArtists ?? new Set<string>()
	const jitterById = new Map<string, number>()
	for (const item of pool) {
		jitterById.set(item.id, deterministicJitter(options.sessionSeed, item.id, options.epsilon))
	}

	while (selected.length < options.count && pool.length > 0) {
		const lastArtist = recent[0] || ''
		const twoBack = recent[1] || ''
		const threeBack = recent[2] || ''
		const skipPenaltyActive = selected.length < 3 && skippedArtists.size > 0

		// Hard 1-back exclusion if at least one candidate has a different (or unknown) artist.
		const hasAlternativeArtist = lastArtist
			? pool.some((c) => !c.address || c.address !== lastArtist)
			: false

		let bestIndex = -1
		let bestScore = -Infinity

		for (let i = 0; i < pool.length; i += 1) {
			const c = pool[i]
			if (hasAlternativeArtist && lastArtist && c.address === lastArtist) {
				continue
			}

			let score = c.baseScore + (jitterById.get(c.id) ?? 0)
			if (c.address && twoBack && c.address === twoBack) score -= 0.06
			if (c.address && threeBack && c.address === threeBack) score -= 0.03
			if (skipPenaltyActive && c.address && skippedArtists.has(c.address)) score -= 0.04

			if (
				bestIndex === -1
				|| score > bestScore
				|| (score === bestScore && c.id.localeCompare(pool[bestIndex].id) < 0)
			) {
				bestScore = score
				bestIndex = i
			}
		}

		if (bestIndex === -1) break
		const [chosen] = pool.splice(bestIndex, 1)
		selected.push(chosen)
		recent.unshift(chosen.address ?? '')
		if (recent.length > 3) recent.length = 3
	}

	return { selected, recentArtists: recent }
}

function cursorSecret(env: Env): string {
	const secret = env.SECRET?.trim() || env.NATIVE_JWT_SECRET?.trim()
	if (!secret) {
		throw new HTTPException(503, { message: 'Radio signing secret unavailable' })
	}
	return secret
}

export function signRadioCursor(payload: RadioCursorPayload, secret: string): string {
	const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
	const sig = createHmac('sha256', secret).update(`smol-radio:${encoded}`).digest('base64url')
	return `${encoded}.${sig}`
}

export function verifyRadioCursor(
	token: string,
	secret: string,
	expected: { seedId: string; viewer: string; nowMs?: number }
): RadioCursorPayload {
	if (typeof token !== 'string' || token.length < 16 || token.length > 32_768) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}
	const dot = token.indexOf('.')
	if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) !== -1) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}
	const encoded = token.slice(0, dot)
	const providedSig = token.slice(dot + 1)
	const expectedSig = createHmac('sha256', secret).update(`smol-radio:${encoded}`).digest('base64url')

	const a = Buffer.from(providedSig, 'utf8')
	const b = Buffer.from(expectedSig, 'utf8')
	if (a.length !== b.length || !timingSafeEqual(a, b)) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
	} catch {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}

	const payload = parsed as Partial<RadioCursorPayload>
	if (
		payload.v !== 2
		|| payload.seedId !== expected.seedId
		|| payload.viewer !== expected.viewer
		|| typeof payload.discovery !== 'number'
		|| !Number.isFinite(payload.discovery)
		|| typeof payload.startedAt !== 'number'
		|| !Number.isFinite(payload.startedAt)
		|| typeof payload.issuedAt !== 'number'
		|| !Number.isFinite(payload.issuedAt)
		|| typeof payload.sessionSeed !== 'string'
		|| !Array.isArray(payload.issuedIds)
		|| !Array.isArray(payload.recentArtists)
		|| !Array.isArray(payload.expandedHops)
		|| !Array.isArray(payload.reserveIds)
	) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}

	const nowMs = expected.nowMs ?? Date.now()
	if (nowMs - payload.issuedAt > RADIO_CURSOR_TTL_MS) {
		throw new HTTPException(400, { message: 'Radio session expired' })
	}

	if (payload.issuedIds.length > RADIO_MAX_ISSUED_IDS + 1) {
		throw new HTTPException(400, { message: 'Invalid radio cursor' })
	}

	return {
		v: 2,
		seedId: payload.seedId,
		viewer: payload.viewer,
		discovery: clamp(payload.discovery, 0, 1),
		startedAt: payload.startedAt,
		issuedAt: payload.issuedAt,
		sessionSeed: payload.sessionSeed,
		issuedIds: payload.issuedIds.filter((id): id is string => typeof id === 'string'),
		recentArtists: payload.recentArtists.filter((a): a is string => typeof a === 'string').slice(0, 3),
		expandedHops: payload.expandedHops.filter((id): id is string => typeof id === 'string').slice(0, RADIO_MAX_EXPANDED_HOPS),
		reserveIds: payload.reserveIds.filter((id): id is string => typeof id === 'string').slice(0, RADIO_RESERVE_SIZE * 2),
	}
}

function getEdgeCache(): Cache | undefined {
	if (typeof caches === 'undefined') return undefined
	return (caches as unknown as { default?: Cache }).default
}

async function fetchNeighborhoodCached(
	env: Env,
	sourceId: string
): Promise<{ neighborhood: CachedNeighborhood; failedModalities: SearchModality[] }> {
	const cache = getEdgeCache()
	const cacheKey = new Request(
		`https://radio-cache.internal/v1/${SEARCH_INDEX_VERSION}/${encodeURIComponent(sourceId)}?topK=${RADIO_VECTOR_TOP_K}`,
		{ method: 'GET' }
	)

	if (cache) {
		try {
			const hit = await cache.match(cacheKey)
			if (hit) {
				const cached = await hit.json() as CachedNeighborhood
				return { neighborhood: cached, failedModalities: [] }
			}
		} catch {
			// Cache miss or corrupt entry — fall through to Vectorize.
		}
	}

	const { matchesByModality, failedModalities } = await querySimilarModalities(env, sourceId, {
		topK: RADIO_VECTOR_TOP_K,
	})

	const neighborhood = Object.fromEntries(
		SEARCH_MODALITIES.map((modality) => {
			const matches = matchesByModality[modality]?.matches ?? []
			const entries: ModalityRankEntry[] = []
			const seen = new Set<string>()
			for (const match of matches) {
				const smolId = extractSmolId(match)
				if (!smolId || seen.has(smolId)) continue
				seen.add(smolId)
				entries.push({
					smolId,
					rank: entries.length + 1,
					rawScore: typeof match.score === 'number' ? match.score : 0,
				})
			}
			return [modality, entries]
		})
	) as CachedNeighborhood

	// Never cache partial or total outages.
	if (cache && failedModalities.length === 0) {
		try {
			await cache.put(
				cacheKey,
				new Response(JSON.stringify(neighborhood), {
					headers: {
						'Content-Type': 'application/json',
						'Cache-Control': `public, max-age=${RADIO_RETRIEVAL_CACHE_TTL_SECONDS}`,
					},
				})
			)
		} catch {
			// Best-effort edge cache only.
		}
	}

	return { neighborhood, failedModalities }
}

async function loadSeedRow(env: Env, seedId: string, viewer?: string): Promise<D1RadioRow | null> {
	const filter = catalogFilter('Smols', viewer)
	return await env.SMOL_D1.prepare(`
		SELECT Smols.Id, Smols.Address, Smols.Title, Smols.Song_1, Smols.Mint_Token, Smols.Mint_Amm,
			Smols.Created_At, Smols.Public, Smols.Plays, Smols.Instrumental, Smols.Tags, ${USERNAME_COLUMN_SQL}
		FROM Smols
		LEFT JOIN Users u ON u."Address" = Smols."Address"
		LEFT JOIN AccountStatus a ON a.address = Smols."Address"
		WHERE Smols.Id = ? AND Smols.Public = 1 AND ${filter.sql}
	`)
		.bind(seedId, ...filter.bindings)
		.first<D1RadioRow>()
}

async function loadShortlistRows(env: Env, ids: string[], viewer?: string): Promise<Map<string, D1RadioRow>> {
	if (!ids.length) return new Map()
	const capped = ids.slice(0, RADIO_SHORTLIST_CAP)
	const placeholders = capped.map((_, index) => `?${index + 1}`).join(', ')
	const filter = catalogFilter('Smols', viewer)
	const rows = await env.SMOL_D1.prepare(`
		SELECT Smols.Id, Smols.Address, Smols.Title, Smols.Song_1, Smols.Mint_Token, Smols.Mint_Amm,
			Smols.Created_At, Smols.Public, Smols.Plays, Smols.Instrumental, Smols.Tags, ${USERNAME_COLUMN_SQL}
		FROM Smols
		LEFT JOIN Users u ON u."Address" = Smols."Address"
		LEFT JOIN AccountStatus a ON a.address = Smols."Address"
		WHERE Smols.Id IN (${placeholders}) AND Smols.Public = 1 AND ${filter.sql}
	`)
		.bind(...capped, ...filter.bindings)
		.all<D1RadioRow>()

	return new Map(rows.results.map((row) => [row.Id, row]))
}

async function loadFallbackWindowRows(env: Env, viewer?: string): Promise<D1RadioRow[]> {
	const filter = catalogFilter('Smols', viewer)
	const rows = await env.SMOL_D1.prepare(`
		SELECT Smols.Id, Smols.Address, Smols.Title, Smols.Song_1, Smols.Mint_Token, Smols.Mint_Amm,
			Smols.Created_At, Smols.Public, Smols.Plays, Smols.Instrumental, Smols.Tags, ${USERNAME_COLUMN_SQL}
		FROM Smols
		LEFT JOIN Users u ON u."Address" = Smols."Address"
		LEFT JOIN AccountStatus a ON a.address = Smols."Address"
		WHERE Smols.Public = 1 AND ${filter.sql}
		ORDER BY Smols.Created_At DESC, Smols.Id DESC
		LIMIT ?
	`)
		.bind(...filter.bindings, RADIO_FALLBACK_WINDOW)
		.all<D1RadioRow>()

	return rows.results
}

async function loadLikeCounts(env: Env, ids: string[]): Promise<Map<string, number>> {
	if (!ids.length) return new Map()
	try {
		const placeholders = ids.map((_, index) => `?${index + 1}`).join(', ')
		const rows = await env.SMOL_D1.prepare(`
			SELECT Id, COUNT(DISTINCT "Address") AS LikeCount
			FROM Likes
			WHERE Id IN (${placeholders})
			GROUP BY Id
		`)
			.bind(...ids)
			.all<{ Id: string; LikeCount: number }>()
		return new Map(rows.results.map((r) => [r.Id, Number(r.LikeCount) || 0]))
	} catch {
		return new Map()
	}
}

async function batchReadKvRecords(env: Env, ids: string[]): Promise<Map<string, WorkflowSteps | null>> {
	if (!ids.length) return new Map()
	const kv = env.SMOL_KV as unknown as {
		get: (key: string | string[], type: 'json') => Promise<WorkflowSteps | null | Map<string, WorkflowSteps | null>>
	}
	try {
		const res = await kv.get(ids, 'json')
		if (res instanceof Map) return res
	} catch {
		// Fall through to per-key reads for minimal test mocks.
	}
	const entries = await Promise.all(
		ids.map(async (id) => [id, (await env.SMOL_KV.get<WorkflowSteps>(id, 'json')) ?? null] as const)
	)
	return new Map(entries)
}

function isSafeForRadio(record: WorkflowSteps | null | undefined, requireSearchNotHidden: boolean): boolean {
	if (isRestrictedNsfw(record?.nsfw)) return false
	if (requireSearchNotHidden && record?.search?.status === 'hidden') return false
	return true
}

function toTrackDto(row: D1RadioRow): RadioTrackDto {
	return {
		Id: row.Id,
		Address: row.Address,
		Username: row.Username ?? null,
		Title: row.Title,
		Song_1: row.Song_1,
		Mint_Token: row.Mint_Token,
		Mint_Amm: row.Mint_Amm,
		Created_At: row.Created_At,
		Public: row.Public,
		Plays: Math.max(0, Number(row.Plays) || 0),
	}
}

function toSeedDto(row: D1RadioRow): RadioSeedDto {
	return {
		Id: row.Id,
		Title: row.Title,
		Address: row.Address,
		Username: row.Username ?? null,
		Song_1: row.Song_1,
		Created_At: row.Created_At,
		Public: row.Public,
	}
}

function sanitizeFeedbackIds(raw: unknown, allowedSet: Set<string>): string[] {
	if (!Array.isArray(raw)) return []
	const out: string[] = []
	const seen = new Set<string>()
	for (const item of raw) {
		if (typeof item !== 'string') continue
		if (!allowedSet.has(item) || seen.has(item)) continue
		seen.add(item)
		out.push(item)
		if (out.length >= RADIO_FEEDBACK_MAX) break
	}
	return out
}

async function buildFallbackBatch(input: {
	env: Env
	seedRow: D1RadioRow
	seedTags: Set<string>
	issuedSet: Set<string>
	recentArtists: string[]
	skippedArtists: Set<string>
	sessionSeed: string
	startedAt: number
	params: RadioParams
	desiredCount: number
	viewer?: string
}): Promise<{ ordered: D1RadioRow[]; recentArtists: string[]; source: 'tags' | 'instrumental' }> {
	const windowRows = await loadFallbackWindowRows(input.env, input.viewer)
	const eligible = windowRows.filter((row) => row.Id !== input.seedRow.Id && !input.issuedSet.has(row.Id))
	if (!eligible.length) {
		return { ordered: [], recentArtists: input.recentArtists, source: 'tags' }
	}

	const likeCounts = await loadLikeCounts(input.env, eligible.slice(0, RADIO_SHORTLIST_CAP).map((r) => r.Id))
	const seedInstrumental = Boolean(input.seedRow.Instrumental)

	const scoredTags: Array<{ id: string; address: string | null; baseScore: number; row: D1RadioRow }> = []
	const scoredInstrumental: Array<{ id: string; address: string | null; baseScore: number; row: D1RadioRow }> = []

	for (const row of eligible) {
		const candTags = normalizeTags(row.Tags)
		const { jaccard, shared } = tagJaccard(input.seedTags, candTags)
		const sameInstrumental = Boolean(row.Instrumental) === seedInstrumental

		if (shared >= 1) {
			const relevance = 0.4 + 0.5 * jaccard + (sameInstrumental ? 0.1 : 0)
			const baseScore = computeDiscoveryScore({
				relevance,
				plays: row.Plays,
				createdAt: row.Created_At,
				referenceMs: input.startedAt,
				tagJaccardScore: jaccard,
				likeCount: likeCounts.get(row.Id) ?? 0,
				params: input.params,
			})
			scoredTags.push({ id: row.Id, address: row.Address, baseScore, row })
		} else if (sameInstrumental) {
			const baseScore = computeDiscoveryScore({
				relevance: 0.3,
				plays: row.Plays,
				createdAt: row.Created_At,
				referenceMs: input.startedAt,
				tagJaccardScore: 0,
				likeCount: likeCounts.get(row.Id) ?? 0,
				params: input.params,
			})
			scoredInstrumental.push({ id: row.Id, address: row.Address, baseScore, row })
		}
	}

	const useTags = scoredTags.length > 0
	const candidates = useTags ? scoredTags : scoredInstrumental
	const { selected, recentArtists } = sequenceRadioCandidates(candidates, {
		count: input.desiredCount,
		sessionSeed: input.sessionSeed,
		epsilon: input.params.epsilon,
		recentArtists: input.recentArtists,
		skippedArtists: input.skippedArtists,
	})

	return {
		ordered: selected.map((s) => s.row),
		recentArtists,
		source: useTags ? 'tags' : 'instrumental',
	}
}

async function buildVectorBatch(input: {
	env: Env
	seedRow: D1RadioRow
	seedTags: Set<string>
	hopId: string | null
	issuedSet: Set<string>
	recentArtists: string[]
	skippedArtists: Set<string>
	sessionSeed: string
	startedAt: number
	params: RadioParams
	desiredCount: number
	viewer?: string
}): Promise<{ ordered: D1RadioRow[]; recentArtists: string[]; allModalitiesFailed: boolean }> {
	const [anchorOutcome, hopOutcome] = await Promise.all([
		fetchNeighborhoodCached(input.env, input.seedRow.Id),
		input.hopId ? fetchNeighborhoodCached(input.env, input.hopId) : Promise.resolve(null),
	])

	if (anchorOutcome.failedModalities.length === SEARCH_MODALITIES.length) {
		return { ordered: [], recentArtists: input.recentArtists, allModalitiesFailed: true }
	}

	const anchorFused = fuseRadioNeighborhood(anchorOutcome.neighborhood)
	anchorFused.delete(input.seedRow.Id)

	const hopFused = hopOutcome && hopOutcome.failedModalities.length < SEARCH_MODALITIES.length
		? fuseRadioNeighborhood(hopOutcome.neighborhood)
		: null
	if (hopFused) {
		hopFused.delete(input.seedRow.Id)
		if (input.hopId) hopFused.delete(input.hopId)
	}

	// Build merged shortlist IDs sorted by raw relevance before D1 lookup (excluding already issued).
	const prelim = new Map<string, number>()
	for (const [id, cand] of anchorFused) {
		if (input.issuedSet.has(id)) continue
		prelim.set(id, cand.score)
	}
	if (hopFused) {
		for (const [id, cand] of hopFused) {
			if (input.issuedSet.has(id)) continue
			const prev = prelim.get(id) ?? 0
			prelim.set(id, Math.max(prev, cand.score * 0.85))
		}
	}

	const shortlistIds = [...prelim.entries()]
		.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
		.slice(0, RADIO_SHORTLIST_CAP)
		.map(([id]) => id)

	if (!shortlistIds.length) {
		return { ordered: [], recentArtists: input.recentArtists, allModalitiesFailed: false }
	}

	const [rowMap, likeCounts] = await Promise.all([
		loadShortlistRows(input.env, shortlistIds, input.viewer),
		loadLikeCounts(input.env, shortlistIds),
	])

	const seedInstrumental = Boolean(input.seedRow.Instrumental)
	const eligible: Array<{ id: string; address: string | null; baseScore: number; row: D1RadioRow }> = []

	for (const id of shortlistIds) {
		const row = rowMap.get(id)
		if (!row || row.Public !== 1 || !row.Song_1) continue

		const candTags = normalizeTags(row.Tags)
		const { jaccard, shared } = tagJaccard(input.seedTags, candTags)

		const anchorCand = anchorFused.get(id)
		const hopCand = hopFused?.get(id)
		const anchorPass = anchorCand ? passesRelevanceGate(anchorCand, input.params.tau, shared) : false

		let relevance: number | null = null
		if (anchorPass && anchorCand) {
			relevance = hopCand
				? 0.65 * anchorCand.score + 0.35 * hopCand.score
				: hopFused
					? 0.65 * anchorCand.score
					: anchorCand.score
		} else if (hopCand) {
			// Hop-only discovery requires strict anchor-tag + instrumental guardrails to prevent drift.
			const hopPass = passesRelevanceGate(hopCand, input.params.tau, shared)
			const strongHopStyle = hopCand.styleRank !== null && hopCand.styleRank <= 20
			const sameInstrumental = Boolean(row.Instrumental) === seedInstrumental
			if (hopPass && strongHopStyle && shared >= 1 && jaccard >= 0.25 && sameInstrumental) {
				relevance = 0.35 * hopCand.score
			}
		}

		if (relevance === null) continue

		const baseScore = computeDiscoveryScore({
			relevance,
			plays: row.Plays,
			createdAt: row.Created_At,
			referenceMs: input.startedAt,
			tagJaccardScore: jaccard,
			likeCount: likeCounts.get(id) ?? 0,
			params: input.params,
		})
		eligible.push({ id, address: row.Address, baseScore, row })
	}

	const { selected, recentArtists } = sequenceRadioCandidates(eligible, {
		count: input.desiredCount,
		sessionSeed: input.sessionSeed,
		epsilon: input.params.epsilon,
		recentArtists: input.recentArtists,
		skippedArtists: input.skippedArtists,
	})

	return {
		ordered: selected.map((s) => s.row),
		recentArtists,
		allModalitiesFailed: false,
	}
}

async function filterSafeRowsViaKv(
	env: Env,
	rows: D1RadioRow[],
	requireSearchNotHidden: boolean
): Promise<D1RadioRow[]> {
	if (!rows.length) return []
	const records = await batchReadKvRecords(env, rows.map((r) => r.Id))
	return rows.filter((row) => isSafeForRadio(records.get(row.Id), requireSearchNotHidden))
}

export async function startRadioStation(
	env: Env,
	params: {
		seedId: string
		viewer?: string
		mode?: unknown
		discovery?: unknown
		limit?: unknown
		sessionSeed?: unknown
		nowMs?: number
	}
): Promise<RadioResponse> {
	const seedId = params.seedId?.trim()
	if (!seedId) {
		throw new HTTPException(400, { message: 'Missing seed song ID' })
	}

	const discovery = resolveDiscoveryLevel({ discovery: params.discovery, mode: params.mode })
	const limit = clampRadioLimit(params.limit)
	const sessionSeed = normalizeSessionSeed(params.sessionSeed)
	const startedAt = params.nowMs ?? Date.now()
	const viewerKey = params.viewer ?? 'anon'
	const algoParams = radioParamsForDiscovery(discovery)

	const [seedRow, seedRecord] = await Promise.all([
		loadSeedRow(env, seedId, params.viewer),
		env.SMOL_KV.get<WorkflowSteps>(seedId, 'json'),
	])

	if (!seedRow || seedRow.Public !== 1 || !seedRow.Song_1 || isRestrictedNsfw(seedRecord?.nsfw)) {
		throw new HTTPException(404, { message: 'Smol not found' })
	}

	const seedTags = normalizeTags(seedRow.Tags, seedRecord?.lyrics?.style)
	const issuedSet = new Set<string>([seedId])
	const initialRecentArtists = seedRow.Address ? [seedRow.Address] : []
	const desiredCount = limit + RADIO_RESERVE_SIZE + 4

	let source: RadioSource = 'vector'
	let candidateRows: D1RadioRow[] = []
	let nextRecentArtists = initialRecentArtists

	if (isSearchQueryableState(seedRecord?.search)) {
		const vectorRes = await buildVectorBatch({
			env,
			seedRow,
			seedTags,
			hopId: null,
			issuedSet,
			recentArtists: initialRecentArtists,
			skippedArtists: new Set(),
			sessionSeed,
			startedAt,
			params: algoParams,
			desiredCount,
			viewer: params.viewer,
		})

		if (vectorRes.allModalitiesFailed) {
			const fallbackRes = await buildFallbackBatch({
				env,
				seedRow,
				seedTags,
				issuedSet,
				recentArtists: initialRecentArtists,
				skippedArtists: new Set(),
				sessionSeed,
				startedAt,
				params: algoParams,
				desiredCount,
				viewer: params.viewer,
			})
			candidateRows = fallbackRes.ordered
			nextRecentArtists = fallbackRes.recentArtists
			source = fallbackRes.source
		} else {
			candidateRows = vectorRes.ordered
			nextRecentArtists = vectorRes.recentArtists
			source = 'vector'
		}
	} else {
		const fallbackRes = await buildFallbackBatch({
			env,
			seedRow,
			seedTags,
			issuedSet,
			recentArtists: initialRecentArtists,
			skippedArtists: new Set(),
			sessionSeed,
			startedAt,
			params: algoParams,
			desiredCount,
			viewer: params.viewer,
		})
		candidateRows = fallbackRes.ordered
		nextRecentArtists = fallbackRes.recentArtists
		source = fallbackRes.source
	}

	const safeRows = await filterSafeRowsViaKv(env, candidateRows, source === 'vector')
	const pageRows = safeRows.slice(0, limit)
	const reserveRows = safeRows.slice(limit, limit + RADIO_RESERVE_SIZE)

	// Recompute exact recentArtists for the delivered page only (reserve may be drained later).
	const deliveredRecent = [...initialRecentArtists]
	for (const row of pageRows) {
		deliveredRecent.unshift(row.Address ?? '')
		if (deliveredRecent.length > 3) deliveredRecent.length = 3
	}

	const issuedIds = [seedId, ...pageRows.map((r) => r.Id)]
	const exhausted = pageRows.length === 0 || issuedIds.length >= RADIO_MAX_ISSUED_IDS

	const cursor = exhausted
		? null
		: signRadioCursor(
			{
				v: 2,
				seedId,
				viewer: viewerKey,
				discovery,
				startedAt,
				issuedAt: startedAt,
				sessionSeed,
				issuedIds,
				recentArtists: deliveredRecent,
				expandedHops: [],
				reserveIds: reserveRows.map((r) => r.Id),
			},
			cursorSecret(env)
		)

	return {
		seed: toSeedDto(seedRow),
		tracks: pageRows.map(toTrackDto),
		cursor,
		source,
		exhausted,
	}
}

export async function nextRadioStationBatch(
	env: Env,
	params: {
		seedId: string
		cursor: string
		viewer?: string
		limit?: unknown
		acceptedIds?: unknown
		likedIds?: unknown
		skippedIds?: unknown
		nowMs?: number
	}
): Promise<RadioResponse> {
	const seedId = params.seedId?.trim()
	if (!seedId) {
		throw new HTTPException(400, { message: 'Missing seed song ID' })
	}

	const viewerKey = params.viewer ?? 'anon'
	const nowMs = params.nowMs ?? Date.now()
	const state = verifyRadioCursor(params.cursor, cursorSecret(env), {
		seedId,
		viewer: viewerKey,
		nowMs,
	})

	const limit = clampRadioLimit(params.limit)
	const [seedRow, seedRecord] = await Promise.all([
		loadSeedRow(env, seedId, params.viewer),
		env.SMOL_KV.get<WorkflowSteps>(seedId, 'json'),
	])

	if (!seedRow || seedRow.Public !== 1 || !seedRow.Song_1 || isRestrictedNsfw(seedRecord?.nsfw)) {
		throw new HTTPException(404, { message: 'Smol not found' })
	}

	if (state.issuedIds.length >= RADIO_MAX_ISSUED_IDS) {
		return {
			seed: toSeedDto(seedRow),
			tracks: [],
			cursor: null,
			source: isSearchQueryableState(seedRecord?.search) ? 'vector' : 'tags',
			exhausted: true,
		}
	}

	const issuedSet = new Set(state.issuedIds)
	const likedIds = sanitizeFeedbackIds(params.likedIds, issuedSet)
	const acceptedIds = sanitizeFeedbackIds(params.acceptedIds, issuedSet)
	const skippedIds = sanitizeFeedbackIds(params.skippedIds, issuedSet)

	// Look up artists for skippedIds so we can cool down skipped artists briefly.
	const skippedArtists = new Set<string>()
	if (skippedIds.length > 0) {
		const skippedRows = await loadShortlistRows(env, skippedIds, params.viewer)
		for (const row of skippedRows.values()) {
			if (row.Address) skippedArtists.add(row.Address)
		}
	}

	const remainingBudget = Math.max(0, RADIO_MAX_ISSUED_IDS - state.issuedIds.length)
	const targetLimit = Math.min(limit, remainingBudget)

	// Fast path: drain frozen reserve first when we have enough & no fresh skip feedback invalidating it.
	const usableReserveIds = state.reserveIds.filter((id) => !issuedSet.has(id))
	if (usableReserveIds.length >= targetLimit && skippedArtists.size === 0) {
		const reserveMap = await loadShortlistRows(env, usableReserveIds, params.viewer)
		const orderedReserve = usableReserveIds
			.map((id) => reserveMap.get(id))
			.filter((row): row is D1RadioRow => Boolean(row && row.Public === 1 && row.Song_1))

		const vectorReady = isSearchQueryableState(seedRecord?.search)
		const safeReserve = await filterSafeRowsViaKv(env, orderedReserve, vectorReady)

		if (safeReserve.length >= targetLimit) {
			const pageRows = safeReserve.slice(0, targetLimit)
			const remainingReserve = safeReserve.slice(targetLimit).map((r) => r.Id)
			const nextRecent = [...state.recentArtists]
			for (const row of pageRows) {
				nextRecent.unshift(row.Address ?? '')
				if (nextRecent.length > 3) nextRecent.length = 3
			}
			const nextIssued = [...state.issuedIds, ...pageRows.map((r) => r.Id)]
			const exhausted = nextIssued.length >= RADIO_MAX_ISSUED_IDS
			const cursor = exhausted
				? null
				: signRadioCursor(
					{
						...state,
						issuedAt: nowMs,
						issuedIds: nextIssued,
						recentArtists: nextRecent,
						reserveIds: remainingReserve,
					},
					cursorSecret(env)
				)

			return {
				seed: toSeedDto(seedRow),
				tracks: pageRows.map(toTrackDto),
				cursor,
				source: vectorReady ? 'vector' : 'tags',
				exhausted,
			}
		}
	}

	// Pick at most one new accepted hop (prefer latest liked track, else latest accepted track).
	const expandedSet = new Set(state.expandedHops)
	const hopCandidates = [...likedIds.reverse(), ...acceptedIds.reverse()]
	const hopId =
		state.expandedHops.length < RADIO_MAX_EXPANDED_HOPS
			? hopCandidates.find((id) => id !== seedId && !expandedSet.has(id)) ?? null
			: null

	const seedTags = normalizeTags(seedRow.Tags, seedRecord?.lyrics?.style)
	const algoParams = radioParamsForDiscovery(state.discovery)
	const desiredCount = targetLimit + RADIO_RESERVE_SIZE + 4

	let source: RadioSource = 'vector'
	let candidateRows: D1RadioRow[] = []

	if (isSearchQueryableState(seedRecord?.search)) {
		const vectorRes = await buildVectorBatch({
			env,
			seedRow,
			seedTags,
			hopId,
			issuedSet,
			recentArtists: state.recentArtists,
			skippedArtists,
			sessionSeed: state.sessionSeed,
			startedAt: state.startedAt,
			params: algoParams,
			desiredCount,
			viewer: params.viewer,
		})

		if (vectorRes.allModalitiesFailed) {
			const fallbackRes = await buildFallbackBatch({
				env,
				seedRow,
				seedTags,
				issuedSet,
				recentArtists: state.recentArtists,
				skippedArtists,
				sessionSeed: state.sessionSeed,
				startedAt: state.startedAt,
				params: algoParams,
				desiredCount,
				viewer: params.viewer,
			})
			candidateRows = fallbackRes.ordered
			source = fallbackRes.source
		} else {
			candidateRows = vectorRes.ordered
			source = 'vector'
		}
	} else {
		const fallbackRes = await buildFallbackBatch({
			env,
			seedRow,
			seedTags,
			issuedSet,
			recentArtists: state.recentArtists,
			skippedArtists,
			sessionSeed: state.sessionSeed,
			startedAt: state.startedAt,
			params: algoParams,
			desiredCount,
			viewer: params.viewer,
		})
		candidateRows = fallbackRes.ordered
		source = fallbackRes.source
	}

	const safeRows = await filterSafeRowsViaKv(env, candidateRows, source === 'vector')
	const pageRows = safeRows.slice(0, targetLimit)
	const reserveRows = safeRows.slice(targetLimit, targetLimit + RADIO_RESERVE_SIZE)

	const nextRecent = [...state.recentArtists]
	for (const row of pageRows) {
		nextRecent.unshift(row.Address ?? '')
		if (nextRecent.length > 3) nextRecent.length = 3
	}

	const nextIssued = [...state.issuedIds, ...pageRows.map((r) => r.Id)]
	const nextExpandedHops = hopId ? [...state.expandedHops, hopId] : state.expandedHops
	const exhausted = pageRows.length === 0 || nextIssued.length >= RADIO_MAX_ISSUED_IDS

	const cursor = exhausted
		? null
		: signRadioCursor(
			{
				...state,
				issuedAt: nowMs,
				issuedIds: nextIssued,
				recentArtists: nextRecent,
				expandedHops: nextExpandedHops,
				reserveIds: reserveRows.map((r) => r.Id),
			},
			cursorSecret(env)
		)

	return {
		seed: toSeedDto(seedRow),
		tracks: pageRows.map(toTrackDto),
		cursor,
		source,
		exhausted,
	}
}
