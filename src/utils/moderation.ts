import type { Context } from 'hono'
import type { HonoEnv } from '../types'

/** Aliases are from fixed repository queries. The viewer is always a SQL binding. */
export function catalogFilter(alias: string, viewer?: string) {
	const moderation = `NOT EXISTS (
		SELECT 1 FROM ContentModeration cm WHERE cm.target_id = ${alias}.Id AND cm.status IN ('held', 'removed')
	)`
	if (!viewer) return { sql: moderation, bindings: [] }
	return {
		sql: `${moderation} AND NOT EXISTS (
			SELECT 1 FROM BlockedUsers b WHERE b.blocker_address = ? AND b.blocked_address = ${alias}.Address
		)`,
		bindings: [viewer],
	}
}

export function catalogViewer(c: Context<HonoEnv>) {
	return c.get('nativeSession')?.address
}

export function isModerated(db: D1Database, id: string) {
	return db.prepare("SELECT 1 FROM ContentModeration WHERE target_id = ? AND status IN ('held', 'removed')")
		.bind(id).first()
}

export async function isAudioModerated(db: D1Database, musicId: string, sourceId?: string) {
	// Preserve a take that is still referenced by an allowed Smol, including shared unlisted links.
	const row = await db.prepare(`
		SELECT (
			EXISTS (SELECT 1 FROM ContentModeration WHERE target_id IN (?2, ?3) AND status IN ('held', 'removed'))
			OR EXISTS (
				SELECT 1 FROM Smols s JOIN ContentModeration cm ON cm.target_id = s.Id
				WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND cm.status IN ('held', 'removed')
			)
		) AND NOT EXISTS (
			SELECT 1 FROM Smols s
			WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND ${catalogFilter('s').sql}
		) AS blocked
	`).bind(musicId, `audio:${musicId}`, sourceId ?? null).first<{ blocked: number }>()
	return row?.blocked === 1
}
