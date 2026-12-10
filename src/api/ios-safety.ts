import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { nativeSession, requireNativeAuth } from '../middleware/native-auth'
import { requireAdmin } from '../middleware/auth'
import { privateNoStore, readJsonBody, runBackground } from '../utils/http'
import { purgeCacheByTags } from '../utils/cache'
import { artistSmolsCacheTag, playlistCacheTags } from '../utils/cache-tags'
import { queueSearchDeletionById, queueSearchIndexingById } from '../utils/search'
import { getPlaylistTitlesForSmol, type DeletableSmol } from './smols'
import { verifyAccountDeletionProof } from './ios-auth'
import { getAccountDeletion, runAccountDeletionCleanup } from '../utils/account-deletion'
import { noOpenMintBatch } from '../utils/mint-eligibility'
import { limitContentReport } from '../utils/rate-limit'

const safety = new Hono<HonoEnv>()
export const moderationAdmin = new Hono<HonoEnv>()

function field(value: unknown, label: string, max: number, optional = false): string | null {
	if (optional && (value === undefined || value === null || value === '')) return null
	if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
		throw new HTTPException(400, { message: `Invalid ${label}` })
	}
	return value.trim()
}

function identifier(value: unknown, label: string) {
	const id = field(value, label, 128)!
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HTTPException(400, { message: `Invalid ${label}` })
	return id
}

safety.post('/reports', requireNativeAuth, limitContentReport, async (c) => {
	const body = await readJsonBody(c)
	const targetType = body.targetType === 'song' ? 'smol' : body.targetType
	if (targetType !== 'smol' && targetType !== 'mixtape' && targetType !== 'user') {
		throw new HTTPException(400, { message: 'Invalid targetType' })
	}
	const targetId = identifier(body.targetId, 'targetId')
	const reason = field(body.reason, 'reason', 128)
	const details = field(body.details ?? body.detail, 'details', 2000, true)
	const key = c.req.header('Idempotency-Key') ?? null
	if (key !== null && !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) {
		throw new HTTPException(400, { message: 'Invalid Idempotency-Key' })
	}
	const id = crypto.randomUUID()
	const address = nativeSession(c).address
	const db = c.env.SMOL_D1
	const insert = db.prepare(`
		INSERT INTO UserReports (id, reporter_address, target_type, target_id, reason, details, created_at, request_key)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (reporter_address, request_key) DO NOTHING
	`).bind(id, address, targetType, targetId, reason, details, new Date().toISOString(), key)
	if (key === null) {
		await insert.run()
		return c.json({ id, status: 'open' }, 201)
	}
	const [, existing] = await db.batch<{ id: string; target_type: string; target_id: string; reason: string; details: string | null }>([
		insert,
		db.prepare('SELECT id, target_type, target_id, reason, details FROM UserReports WHERE reporter_address = ? AND request_key = ?')
			.bind(address, key),
	])
	const report = existing.results[0]
	if (report.target_type !== targetType || report.target_id !== targetId || report.reason !== reason || report.details !== details) {
		return c.json({ error: 'Idempotency-Key already used for a different report', code: 'IDEMPOTENCY_CONFLICT' }, 409)
	}
	return c.json({ id: report.id, status: 'open' }, 201)
})

/** Generous cap on the unpaginated blocked-users list (live D1 max: 0). */
export const MAX_BLOCKS_LIST = 1000

safety.get('/blocks', requireNativeAuth, async (c) => {
	const { results } = await c.env.SMOL_D1.prepare(`
		SELECT blocked_address AS address, created_at AS createdAt FROM BlockedUsers
		WHERE blocker_address = ? ORDER BY created_at DESC, blocked_address
		LIMIT ?
	`).bind(nativeSession(c).address, MAX_BLOCKS_LIST).all()
	return c.json({ blocks: results })
})

async function blockedAddress(c: Context<HonoEnv>) {
	const fromRequest = c.req.param('address') ?? c.req.query('address') ?? (await readJsonBody(c)).address
	const blocked = identifier(fromRequest, 'address')
	if (blocked === nativeSession(c).address) throw new HTTPException(400, { message: 'Cannot block your own account' })
	return blocked
}

async function addBlock(c: Context<HonoEnv>) {
	const blocked = await blockedAddress(c)
	await c.env.SMOL_D1.prepare('INSERT OR IGNORE INTO BlockedUsers (blocker_address, blocked_address, created_at) VALUES (?, ?, ?)')
		.bind(nativeSession(c).address, blocked, new Date().toISOString()).run()
	return c.body(null, 204)
}

async function removeBlock(c: Context<HonoEnv>) {
	const blocked = await blockedAddress(c)
	await c.env.SMOL_D1.prepare('DELETE FROM BlockedUsers WHERE blocker_address = ? AND blocked_address = ?')
		.bind(nativeSession(c).address, blocked).run()
	return c.body(null, 204)
}

safety.put('/blocks', requireNativeAuth, addBlock)
safety.put('/blocks/:address', requireNativeAuth, addBlock)
safety.delete('/blocks', requireNativeAuth, removeBlock)
safety.delete('/blocks/:address', requireNativeAuth, removeBlock)

safety.post('/push/tokens', requireNativeAuth, async (c) => {
	const body = await readJsonBody(c)
	const { address, sid } = nativeSession(c)
	const deviceToken = field(body.deviceToken, 'deviceToken', 512, true)
	const activityToken = field(body.liveActivityToken, 'liveActivityToken', 512, true)
	const smolId = body.smolId == null ? null : identifier(body.smolId, 'smolId')
	const environment = body.environment ?? 'production'
	if ((!deviceToken && !activityToken) || Boolean(activityToken) !== Boolean(smolId)
		|| (environment !== 'production' && environment !== 'sandbox')) {
		throw new HTTPException(400, { message: 'Invalid push token registration' })
	}
	const id = body.id === undefined ? crypto.randomUUID() : identifier(body.id, 'id')
	const now = new Date().toISOString()
	const result = await c.env.SMOL_D1.prepare(`
		INSERT INTO DevicePushTokens (id, address, device_token, live_activity_token, smol_id, environment, created_at, updated_at, session_id)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8
		WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?2 AND status <> 'active')
			AND EXISTS (SELECT 1 FROM NativeSessions WHERE sid = ?8 AND revoked_at IS NULL AND expires_at > ?7)
			AND (?5 IS NULL OR EXISTS (SELECT 1 FROM PendingSmols WHERE id = ?5 AND address = ?2 AND superseded_by IS NULL))
		ON CONFLICT (id) DO UPDATE SET device_token = excluded.device_token, live_activity_token = excluded.live_activity_token,
			smol_id = excluded.smol_id, environment = excluded.environment, updated_at = excluded.updated_at,
			session_id = excluded.session_id
		WHERE DevicePushTokens.address = excluded.address
	`).bind(id, address, deviceToken, activityToken, smolId, environment, now, sid).run()
	if (!result.meta.changes) return c.json({ error: 'Push registration or generation not found' }, 404)
	return c.json({ id }, 201)
})

safety.delete('/push/tokens', requireNativeAuth, async (c) => {
	const id = identifier(c.req.query('id') ?? (await readJsonBody(c)).id, 'id')
	await c.env.SMOL_D1.prepare('DELETE FROM DevicePushTokens WHERE address = ? AND id = ?')
		.bind(nativeSession(c).address, id).run()
	return c.body(null, 204)
})

moderationAdmin.post('/moderate', privateNoStore, requireAdmin, async (c) => {
	const body = await readJsonBody(c)
	const id = identifier(body.targetId ?? body.id, 'targetId')
	const status = body.status
	if (status !== 'held' && status !== 'removed' && status !== 'active') {
		throw new HTTPException(400, { message: 'Invalid moderation status' })
	}
	const db = c.env.SMOL_D1
	const smol = await db.prepare('SELECT Address, Song_1, Song_2, Public FROM Smols WHERE Id = ?')
		.bind(id).first<DeletableSmol>()
	const [updated] = await db.batch([
		db.prepare(`
			INSERT INTO ContentModeration (target_id, status, reason, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(target_id) DO UPDATE SET status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at
			WHERE ContentModeration.reason IS NOT 'account_deleted'
		`).bind(id, status, field(body.reason, 'reason', 500, true), new Date().toISOString()),
		db.prepare('UPDATE MixtapeState SET Epoch = Epoch + 1 WHERE Id = 1'),
	])

	if (!updated.meta.changes) return c.json({ error: 'Content was deleted with its account' }, 409)

	const tags = ['public-smols', 'mixtapes', `mixtape:${id}`, `smol:${id}:anonymous`, `smol:${id}:media`]
	if (smol) {
		tags.push(artistSmolsCacheTag(smol.Address), ...await playlistCacheTags(await getPlaylistTitlesForSmol(c.env, id)))
		for (const musicId of [smol.Song_1, smol.Song_2]) if (musicId) tags.push(`song:${musicId}:media`)
		runBackground(c, status === 'active' && smol.Public === 1
			? queueSearchIndexingById(c.env, id)
			: queueSearchDeletionById(c.env, id))
	}
	const cachePurged = await purgeCacheByTags(tags)
	return c.json({ targetId: id, status, cachePurged })
})

safety.get('/account/deletions/:id', async (c) => {
	const receipt = await getAccountDeletion(c.env.SMOL_D1, c.req.param('id'))
	if (!receipt) return c.json({ error: 'Deletion receipt not found' }, 404)
	if (receipt.status === 'deleting') runBackground(c, runAccountDeletionCleanup(c.env, receipt.receiptId))
	return c.json(receipt)
})

safety.delete('/account', requireNativeAuth, async (c) => {
	const body = await readJsonBody(c)
	const proof = await verifyAccountDeletionProof(c, body)
	const db = c.env.SMOL_D1
	const { address, sid } = nativeSession(c)
	const now = new Date().toISOString()
	const receiptId = proof.challengeId
	// Only the request that consumed the challenge may create the receipt and enqueue cleanup.
	const attemptId = crypto.randomUUID()
	const unminted = 'SELECT s.Id FROM Smols s WHERE s.Address = ?1 AND s.Mint_Token IS NULL AND s.Mint_Amm IS NULL'
	const pending = `SELECT id FROM PendingSmols WHERE address = ?1
		UNION SELECT smol_id FROM GenerationReceipts WHERE owner = ?1 AND status = 'admitting'`
	const admitted = `EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status = 'deleted' AND reason = ?2)
		AND EXISTS (SELECT 1 FROM AuthChallenges WHERE id = ?2 AND consumption_id = ?3)`
	const guarded = (sql: string) => db.prepare(`${sql} AND ${admitted}`).bind(address, receiptId, attemptId)
	const enqueue = (kind: string, query: string) => db.prepare(`
		INSERT INTO AccountDeletionCleanup (receipt_id, kind, target_id, data, next_attempt_at)
		SELECT ?2, '${kind}', job.target_id, job.data, ?4 FROM (${query}) job WHERE ${admitted}
	`).bind(address, receiptId, attemptId, now)
	const [, deletion, , publishedJobs, pendingJobs, mixtapeJobs, catalogJobs] = await db.batch([
		proof.claim(attemptId),
		db.prepare(`INSERT INTO AccountStatus (address, status, reason, updated_at)
			SELECT ?1, 'deleted', ?2, ?4 WHERE EXISTS (SELECT 1 FROM AuthChallenges WHERE id = ?2 AND consumption_id = ?3)
			AND EXISTS (SELECT 1 FROM NativeSessions WHERE sid = ?5 AND address = ?1 AND revoked_at IS NULL AND expires_at > ?4)
			ON CONFLICT (address) DO UPDATE SET status = 'deleted', reason = excluded.reason, updated_at = excluded.updated_at
			WHERE AccountStatus.status = 'active'`).bind(address, receiptId, attemptId, now, sid),
		db.prepare(`INSERT INTO AccountDeletionReceipts (id, deleted_at) SELECT ?2, ?4 WHERE ${admitted}`)
			.bind(address, receiptId, attemptId, now),
		enqueue('smol', `SELECT s.Id AS target_id, json_object('address', ?1, 'song1', s.Song_1, 'song2', s.Song_2,
			'playlists', (SELECT json_group_array(Title) FROM Playlists WHERE Id = s.Id)) AS data
			FROM Smols s WHERE s.Id IN (${unminted})`),
		enqueue('pending', `SELECT id AS target_id, json_object('address', ?1) AS data FROM (${pending})`),
		enqueue('mixtape', "SELECT Id AS target_id, '{}' AS data FROM Mixtapes WHERE Address = ?1"),
		enqueue('catalog', `SELECT ?1 AS target_id,
			json_object(
				'retainedSmolIds', (SELECT json_group_array(Id) FROM Smols WHERE Address = ?1 AND (Mint_Token IS NOT NULL OR Mint_Amm IS NOT NULL))
			) AS data
			WHERE EXISTS (SELECT 1 FROM Smols WHERE Address = ?1) OR EXISTS (SELECT 1 FROM Mixtapes WHERE Address = ?1)`),
		db.prepare(`UPDATE NativeSessions SET revoked_at = ?4 WHERE address = ?1 AND revoked_at IS NULL AND ${admitted}`)
			.bind(address, receiptId, attemptId, now),
		db.prepare(`UPDATE WebSessions SET revoked_at = ?4 WHERE address = ?1 AND revoked_at IS NULL AND ${admitted}`)
			.bind(address, receiptId, attemptId, now),
		guarded(`DELETE FROM Likes WHERE (Address = ?1 OR Id IN (${unminted}))`),
		guarded(`DELETE FROM Playlists WHERE Id IN (${unminted})`),
		guarded('DELETE FROM MixtapeRetryClaim WHERE Mixtape_Id IN (SELECT Id FROM Mixtapes WHERE Address = ?1)'),
		guarded('DELETE FROM MixtapeDrafts WHERE "Address" = ?1'),
		guarded('DELETE FROM Mixtapes WHERE Address = ?1'),
		guarded('DELETE FROM DevicePushTokens WHERE address = ?1'),
		guarded('DELETE FROM BlockedUsers WHERE (blocker_address = ?1 OR blocked_address = ?1)'),
		guarded("UPDATE Users SET Username = 'Deleted account' WHERE Address = ?1"),
		// Media tombstones cover old share URLs and warm edge cache entries during asset cleanup.
		db.prepare(`INSERT INTO ContentModeration (target_id, status, reason, updated_at)
			SELECT Id, 'removed', 'account_deleted', ?4 FROM (
				${unminted} UNION ${pending}
				UNION SELECT 'audio:' || Song_1 FROM Smols WHERE Id IN (${unminted})
				UNION SELECT 'audio:' || Song_2 FROM Smols WHERE Id IN (${unminted}) AND Song_2 IS NOT NULL
			) WHERE ${admitted} AND Id IS NOT NULL
			ON CONFLICT (target_id) DO UPDATE SET status = 'removed', reason = 'account_deleted', updated_at = excluded.updated_at`)
			.bind(address, receiptId, attemptId, now),
		guarded('DELETE FROM GenerationReceipts WHERE owner = ?1'),
		guarded('DELETE FROM PendingSmols WHERE address = ?1'),
		guarded(`DELETE FROM Smols WHERE Id IN (${unminted} AND ${noOpenMintBatch('s.Id')})`),
		// The remaining unminted rows are hidden while their mint receipts reconcile.
		guarded(`UPDATE Smols SET Public = 0 WHERE Id IN (${unminted})`),
		guarded('UPDATE MixtapeState SET Epoch = Epoch + 1 WHERE Id = 1'),
	])
	if (!deletion.meta.changes) return c.json({ error: 'Invalid proof or account unavailable' }, 400)
	if ([publishedJobs, pendingJobs, mixtapeJobs, catalogJobs].every((job) => !job.meta.changes)) {
		return c.json({ receiptId, status: 'deleted', deletedAt: now })
	}
	runBackground(c, runAccountDeletionCleanup(c.env, receiptId))
	return c.json({ receiptId, status: 'deleting', deletedAt: now }, 202)
})

export default safety
