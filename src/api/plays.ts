import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { optionalAuth } from '../middleware/auth'
import { catalogFilter, catalogViewer, isSmolPlaybackRestricted } from '../utils/moderation'

const plays = new Hono<HonoEnv>()

const MUSIC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const PLAY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const DEFAULT_PLAY_COOLDOWN_SECONDS = 30
const PLAY_ID_DEDUPE_SECONDS = 300
const DEFAULT_PLAY_RATE_LIMIT_PER_MINUTE = 30
const MAX_PLAY_BODY_BYTES = 1024
const PLAY_GATE_SHARD_COUNT = 64

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback
	const parsed = Number(raw.trim())
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback
	return Math.floor(parsed)
}

async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
	const bytes = new Uint8Array(digest)
	let hex = ''
	for (let i = 0; i < 16; i++) {
		hex += bytes[i].toString(16).padStart(2, '0')
	}
	return hex
}

function resolveCallerIdentity(c: Context<HonoEnv>): string {
	const jwtSub = c.get('jwtPayload')?.sub
	if (jwtSub) {
		return `u:${jwtSub}`
	}
	// Only the edge-set cf-connecting-ip is trusted. A client-supplied x-forwarded-for would let a
	// caller mint a fresh play-dedupe identity per request once the beacon counts plays.
	const cfIp = c.req.header('cf-connecting-ip')?.trim()
	if (cfIp) {
		return `ip:${cfIp}`
	}
	return 'anon'
}

function getPlayGateShardName(callerHash: string): string {
	const prefix = parseInt(callerHash.slice(0, 2), 16)
	const shard = Number.isFinite(prefix) ? prefix % PLAY_GATE_SHARD_COUNT : 0
	return `play-gate:${String(shard).padStart(2, '0')}`
}

async function readBoundedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!body) {
		return ''
	}
	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let totalBytes = 0
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			if (!value || value.byteLength === 0) continue
			totalBytes += value.byteLength
			if (totalBytes > maxBytes) {
				await reader.cancel('Play beacon body exceeded max size').catch(() => {})
				throw new HTTPException(413, { message: `Play beacon body must be ${maxBytes} bytes or less` })
			}
			chunks.push(value)
		}
	} finally {
		reader.releaseLock()
	}
	if (totalBytes === 0) {
		return ''
	}
	const combined = new Uint8Array(totalBytes)
	let offset = 0
	for (const chunk of chunks) {
		combined.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(combined)
}

async function readPlayBeacon(c: Context<HonoEnv>) {
	// Reject oversized declared Content-Length BEFORE reading any stream bytes or invoking any DO
	const contentLengthRaw = c.req.header('content-length')?.trim()
	if (contentLengthRaw !== undefined && contentLengthRaw !== '') {
		if (!/^\d+$/.test(contentLengthRaw) || Number(contentLengthRaw) > MAX_PLAY_BODY_BYTES) {
			throw new HTTPException(413, { message: `Play beacon body must be ${MAX_PLAY_BODY_BYTES} bytes or less` })
		}
	}

	// Enforce the 1 KiB body-size cap BEFORE returning on X-Play-Id so oversized chunked bodies
	// always return 413 consistently even when X-Play-Id is also present.
	const raw = await readBoundedText(c.req.raw.body, MAX_PLAY_BODY_BYTES)

	const headerPlayId = c.req.header('x-play-id')?.trim()
	let body: { playId?: unknown; play_id?: unknown; smolId?: unknown } | null = null
	const contentType = (c.req.header('content-type') || '').toLowerCase()
	if (contentType.includes('application/json') && raw.trim()) {
		try {
			body = JSON.parse(raw)
		} catch {
			// The legacy beacon accepts an optional body.
		}
	}
	const candidate = headerPlayId && PLAY_ID_RE.test(headerPlayId) ? headerPlayId : body?.playId ?? body?.play_id
	const playId = typeof candidate === 'string' && PLAY_ID_RE.test(candidate.trim()) ? candidate.trim() : undefined
	const smolId = c.req.header('x-smol-id') ?? body?.smolId
	if (smolId !== undefined && (typeof smolId !== 'string' || !MUSIC_ID_RE.test(smolId))) {
		throw new HTTPException(400, { message: 'Invalid smolId' })
	}
	return { playId, smolId }
}

/**
 * Play-counting beacon (`POST /plays/:musicId`).
 *
 * Bounds optional request bodies to <= 1 KiB (413 on overflow) before any JSON parsing or DO RPC,
 * resolves the selected SMOL and serializes its cooldown and rate limit at the play gate.
 * D1 increments exactly once through the insert trigger on the gate's durable receipt.
 */
export async function recordPlay(c: Context<HonoEnv, '/:musicId'>) {
	const rawMusicId = c.req.param('musicId')?.trim() || ''
	const musicId = rawMusicId.endsWith('.mp3') ? rawMusicId.slice(0, -4) : rawMusicId

	if (!musicId || !MUSIC_ID_RE.test(musicId)) {
		throw new HTTPException(400, { message: 'Invalid musicId' })
	}

	const { playId, smolId: requestedSmol } = await readPlayBeacon(c)

	if (!c.env.USER_QUOTA) {
		throw new HTTPException(503, { message: 'Play beacon admission service unavailable' })
	}

	const db = c.env.SMOL_D1
	const filter = catalogFilter('s', catalogViewer(c))
	const { results: matches } = await db.prepare(`
		SELECT s.Id FROM Smols s
		WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND (?2 IS NULL OR s.Id = ?2) AND ${filter.sql}
		LIMIT 2
	`).bind(musicId, requestedSmol ?? null, ...filter.bindings).all<{ Id: string }>()
	if (matches.length > 1) {
		return c.json({ error: 'Specify the SMOL that was played', code: 'SMOL_ID_REQUIRED' }, 409, { 'Cache-Control': 'no-store' })
	}
	const smolId = matches[0]?.Id
	const missing = () => c.json({ error: 'Song not found' }, 404, { 'Cache-Control': 'no-store' })
	if (!smolId || await isSmolPlaybackRestricted(c.env, smolId)) return missing()

	const callerHash = await sha256Hex(resolveCallerIdentity(c))
	const songDedupeKey = await sha256Hex(`song:${callerHash}:${smolId}`)
	const playIdDedupeKey = playId ? await sha256Hex(`play:${callerHash}:${smolId}:${playId}`) : undefined
	const cooldownSeconds = parsePositiveInt(c.env.PLAY_BEACON_COOLDOWN_SECONDS, DEFAULT_PLAY_COOLDOWN_SECONDS)
	const rateLimitPerMinute = parsePositiveInt(
		c.env.PLAY_BEACON_RATE_LIMIT_PER_MINUTE,
		DEFAULT_PLAY_RATE_LIMIT_PER_MINUTE
	)

	const shardName = getPlayGateShardName(callerHash)
	const shardStub = c.env.USER_QUOTA.get(c.env.USER_QUOTA.idFromName(shardName))

	let admission
	try {
		admission = await shardStub.admitPlayBeacon({
			callerHash,
			songDedupeKey,
			playIdDedupeKey,
			cooldownSeconds,
			playIdTtlSeconds: PLAY_ID_DEDUPE_SECONDS,
			rateLimitPerMinute,
		})
	} catch {
		throw new HTTPException(503, { message: 'Unable to process play beacon right now' })
	}

	if (!admission.admitted) {
		if (admission.deduped) {
			const res = c.json({ ok: true, counted: false, deduped: true, mode: 'beacon' }, 200)
			res.headers.set('Cache-Control', 'no-store')
			return res
		}
		const res = c.json(
			{
				error: 'Too many play beacons',
				code: 'rate_limited',
				retryAfter: admission.retryAfter,
			},
			429
		)
		res.headers.set('Cache-Control', 'no-store')
		res.headers.set('Retry-After', String(admission.retryAfter))
		return res
	}

	const { receiptId } = admission
	let counted: boolean
	try {
		const write = await db.prepare(`
			INSERT INTO PlayReceipts (id, smol_id, expires_at)
			SELECT ?1, s.Id, ?2 FROM Smols s
			WHERE s.Id = ?3 AND (s.Song_1 = ?4 OR s.Song_2 = ?4) AND ${filter.sql}
			ON CONFLICT (id) DO NOTHING
		`).bind(receiptId, Date.now() + (cooldownSeconds + PLAY_ID_DEDUPE_SECONDS + 3600) * 1000,
			smolId, musicId, ...filter.bindings).run()
		counted = write.meta.changes > 0
		if (!counted && !await db.prepare('SELECT 1 FROM PlayReceipts WHERE id = ?').bind(receiptId).first()) return missing()
	} catch {
		throw new HTTPException(503, { message: 'Unable to count play right now' })
	}
	await shardStub.completePlayBeacon(receiptId).catch(() => {})

	return c.json({ ok: true, counted, ...(!counted ? { deduped: true } : {}), mode: 'beacon' }, 200, { 'Cache-Control': 'no-store' })
}
plays.post('/:musicId', optionalAuth, recordPlay)

export default plays
