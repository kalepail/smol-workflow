import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { nativeSession, requireNativeAuth } from '../middleware/native-auth'
import { requireAdmin } from '../middleware/auth'
import { privateNoStore, readJsonBody, runBackground } from '../utils/http'
import { purgeCacheByTags } from '../utils/cache'
import { artistSmolsCacheTag, playlistCacheTags } from '../utils/cache-tags'
import { queueSearchDeletionById, queueSearchIndexingById } from '../utils/search'
import { cleanDeletedSmol, getPlaylistTitlesForSmol, type DeletableSmol } from './smols'
import { verifyAccountDeletionProof } from './ios-auth'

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

safety.post('/reports', requireNativeAuth, async (c) => {
	const body = await readJsonBody(c)
	const targetType = body.targetType
	if (targetType !== 'smol' && targetType !== 'mixtape' && targetType !== 'user') {
		throw new HTTPException(400, { message: 'Invalid targetType' })
	}
	const targetId = identifier(body.targetId, 'targetId')
	const reason = field(body.reason, 'reason', 128)
	const details = field(body.details, 'details', 2000, true)
	const id = crypto.randomUUID()
	await c.env.SMOL_D1.prepare(`
		INSERT INTO UserReports (id, reporter_address, target_type, target_id, reason, details, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).bind(id, nativeSession(c).address, targetType, targetId, reason, details, new Date().toISOString()).run()
	return c.json({ id, status: 'open' }, 201)
})

safety.get('/blocks', requireNativeAuth, async (c) => {
	const { results } = await c.env.SMOL_D1.prepare(`
		SELECT blocked_address AS address, created_at AS createdAt FROM BlockedUsers
		WHERE blocker_address = ? ORDER BY created_at DESC, blocked_address
	`).bind(nativeSession(c).address).all()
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

safety.delete('/account', requireNativeAuth, async (c) => {
	const body = await readJsonBody(c)
	if (body.response !== undefined || body.challengeId !== undefined) await verifyAccountDeletionProof(c, body)
	else if (body.confirm !== true) throw new HTTPException(400, { message: 'Account deletion requires confirmation' })

	const db = c.env.SMOL_D1
	const { address } = nativeSession(c)
	const now = new Date().toISOString()
	const receiptId = crypto.randomUUID()
	// Preserve the same in-flight mint guard as the existing song deletion route.
	const unminted = `SELECT s.Id FROM Smols s WHERE s.Address = ?1 AND s.Mint_Token IS NULL AND s.Mint_Amm IS NULL
		AND NOT EXISTS (SELECT 1 FROM MintBatchStatus WHERE Phase IN ('existing', 'queued', 'submitting', 'submitted', 'confirmed')
			AND instr(Ids, '"' || substr(s.Id, 1, 12)) > 0)`
	const owned = (sql: string) => db.prepare(sql).bind(address)
	const [, , , removedPlaylists, , removedMixtapes, , , , , , removedPending, removedSmols] = await db.batch([
		db.prepare(`INSERT INTO AccountStatus (address, status, reason, updated_at) VALUES (?1, 'deleted', ?2, ?3)
			ON CONFLICT (address) DO UPDATE SET status = 'deleted', reason = excluded.reason, updated_at = excluded.updated_at
			WHERE AccountStatus.status <> 'deleted'`).bind(address, receiptId, now),
		db.prepare('UPDATE NativeSessions SET revoked_at = ? WHERE address = ? AND revoked_at IS NULL').bind(now, address),
		owned(`DELETE FROM Likes WHERE Address = ?1 OR Id IN (${unminted})`),
		owned(`DELETE FROM Playlists WHERE Id IN (${unminted}) RETURNING Title`),
		owned('DELETE FROM MixtapeRetryClaim WHERE Mixtape_Id IN (SELECT Id FROM Mixtapes WHERE Address = ?1)'),
		owned('DELETE FROM Mixtapes WHERE Address = ?1 RETURNING Id'),
		owned('DELETE FROM DevicePushTokens WHERE address = ?1'),
		owned('DELETE FROM BlockedUsers WHERE blocker_address = ?1 OR blocked_address = ?1'),
		owned('DELETE FROM GenerationReceipts WHERE owner = ?1'),
		owned("UPDATE Users SET Username = 'Deleted account' WHERE Address = ?1"),
		// Media tombstones cover old share URLs and warm edge cache entries during asset cleanup.
		db.prepare(`INSERT INTO ContentModeration (target_id, status, reason, updated_at)
			SELECT Id, 'removed', 'account_deleted', ?2 FROM (
				${unminted} UNION SELECT id FROM PendingSmols WHERE address = ?1
				UNION SELECT 'audio:' || Song_1 FROM Smols WHERE Id IN (${unminted})
				UNION SELECT 'audio:' || Song_2 FROM Smols WHERE Id IN (${unminted}) AND Song_2 IS NOT NULL
			) WHERE true ON CONFLICT (target_id) DO UPDATE SET status = 'removed', reason = 'account_deleted', updated_at = excluded.updated_at`)
			.bind(address, now),
		owned('DELETE FROM PendingSmols WHERE address = ?1 RETURNING id'),
		owned(`DELETE FROM Smols WHERE Id IN (${unminted}) RETURNING Id, Address, Public, Song_1, Song_2, Mint_Token, Mint_Amm`),
		db.prepare('UPDATE MixtapeState SET Epoch = Epoch + 1 WHERE Id = 1'),
	])
	const deleted = removedSmols.results as unknown as DeletableSmol[]
	const pending = (removedPending.results as { id: string }[]).map(({ id }) => id)
	const mixtapeTags = (removedMixtapes.results as { Id: string }[]).map(({ Id }) => `mixtape:${Id}`)
	const titles = (removedPlaylists.results as { Title: string }[]).map(({ Title }) => Title)
	const receipt = await db.prepare('SELECT reason, updated_at FROM AccountStatus WHERE address = ?')
		.bind(address).first<{ reason: string; updated_at: string }>()
	runBackground(c, (async () => {
		const pendingResults = await Promise.allSettled(pending.map(async (id) => {
			try {
				await (await c.env.WORKFLOW.get(id)).terminate()
			} finally {
				await cleanDeletedSmol(c.env, {
					Id: id, Address: address, Public: 0, Song_1: null, Song_2: null, Mint_Token: null, Mint_Amm: null,
				})
			}
		}))
		for (const outcome of pendingResults) {
			if (outcome.status === 'rejected') console.warn('Could not terminate a deleted account generation')
		}
		const smolTags = await Promise.all(deleted.map((row) => cleanDeletedSmol(c.env, row)))
		await purgeCacheByTags(['public-smols', 'mixtapes', artistSmolsCacheTag(address), ...mixtapeTags,
			...pending.map((id) => `smol:${id}:media`), ...smolTags.flat(), ...await playlistCacheTags(titles)])
	})())
	return c.json({ receiptId: receipt?.reason ?? receiptId, status: 'deleted', deletedAt: receipt?.updated_at ?? now })
})

export default safety
