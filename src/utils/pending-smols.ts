import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import type { HonoEnv } from '../types'

export function insertPendingSmol(db: D1Database, id: string, address: string, provider: MusicProvider) {
	const now = new Date().toISOString()
	return db.prepare(`
		INSERT OR IGNORE INTO PendingSmols (id, address, provider, created_at, updated_at)
		SELECT ?1, ?2, ?3, ?4, ?4
		WHERE NOT EXISTS (SELECT 1 FROM Smols WHERE Id = ?1)
			AND NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?2 AND status <> 'active')
	`).bind(id, address, provider, now)
}

/** Generous bound on pending/recent-failed generations returned per user (live D1 max: 0). */
export const MAX_PENDING_SMOLS_LIST = 200

export async function getPendingSmols(c: Context<HonoEnv>) {
	const address = c.get('jwtPayload')?.sub
	if (!address) throw new HTTPException(401, { message: 'User authentication required' })
	const { results } = await c.env.SMOL_D1.prepare(`
		SELECT id, title, has_image, status, provider, created_at, updated_at, superseded_by
		FROM PendingSmols WHERE address = ? AND superseded_by IS NULL
			AND (status <> 'failed' OR updated_at >= ?)
			AND NOT EXISTS (SELECT 1 FROM GenerationReceipts WHERE smol_id = PendingSmols.id AND status = 'admitting')
		ORDER BY created_at DESC, id DESC
		LIMIT ?
	`).bind(address, new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(), MAX_PENDING_SMOLS_LIST).all()
	return c.json({ pending: results.map((row) => ({ ...row, has_image: row.has_image === 1 })) })
}

export async function updatePendingSmol(
	db: D1Database, id: string, progress: { status?: string; title?: string; image?: boolean },
) {
	await db.prepare(`
		UPDATE PendingSmols SET status = COALESCE(?, status), title = COALESCE(?, title),
			has_image = COALESCE(?, has_image), updated_at = ?
		WHERE id = ?
	`).bind(progress.status ?? null, progress.title ?? null, progress.image === undefined ? null : Number(progress.image),
		new Date().toISOString(), id).run()
}

export async function markGenerationFailed(db: D1Database, id: string) {
	await db.batch([
		db.prepare("UPDATE PendingSmols SET status = 'failed', updated_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), id),
		db.prepare("UPDATE GenerationReceipts SET status = 'failed' WHERE smol_id = ? AND status <> 'published'").bind(id),
	])
}
