import type { Context } from 'hono'
import type { HonoEnv } from '../types'
import { isNsfwBlocked } from '../ai/nsfw'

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

export function moderatedStatement(db: D1Database, id: string) {
	return db.prepare("SELECT 1 FROM ContentModeration WHERE target_id = ? AND status IN ('held', 'removed')").bind(id)
}

export function isModerated(db: D1Database, id: string) {
	return moderatedStatement(db, id).first()
}

/** A missing verdict on legacy content is allowed. Unsafe, unknown and malformed verdicts are restricted. */
export function isRestrictedNsfw(nsfw: unknown): boolean {
	return nsfw != null && isNsfwBlocked(nsfw)
}

export async function isSmolPlaybackRestricted(env: Env, id: string) {
	const steps = await env.SMOL_KV.get<WorkflowSteps>(id, 'json')
	return isRestrictedNsfw(steps?.nsfw)
}

export async function isAudioModerated(env: Env, musicId: string, sourceId?: string) {
	// Preserve a take that is still referenced by an allowed Smol, including shared unlisted links.
	const row = await env.SMOL_D1.prepare(`
		SELECT (
			EXISTS (SELECT 1 FROM ContentModeration WHERE target_id IN (?2, ?3) AND status IN ('held', 'removed'))
			OR EXISTS (
				SELECT 1 FROM Smols s JOIN ContentModeration cm ON cm.target_id = s.Id
				WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND cm.status IN ('held', 'removed')
			)
		) AND NOT EXISTS (
			SELECT 1 FROM Smols s
			WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND ${catalogFilter('s').sql}
		) AS blocked, (
			SELECT json_group_array(s.Id) FROM Smols s
			WHERE (s.Song_1 = ?1 OR s.Song_2 = ?1) AND ${catalogFilter('s').sql}
		) AS allowed
	`).bind(musicId, `audio:${musicId}`, sourceId ?? null).first<{ blocked: number; allowed: string }>()
	if (row?.blocked === 1) return true
	const references = row?.allowed ? JSON.parse(row.allowed) as string[] : []
	// Source metadata covers audio written before its Smols row, and references cover older objects
	// without source metadata. A shared take remains playable if any visible reference is safe.
	if (!references.length) return sourceId ? isSmolPlaybackRestricted(env, sourceId) : false
	for (let offset = 0; offset < references.length; offset += 100) {
		const ids = references.slice(offset, offset + 100)
		const verdicts = await env.SMOL_KV.get<WorkflowSteps>(ids, 'json')
		if (ids.some((id) => !isRestrictedNsfw(verdicts.get(id)?.nsfw))) return false
	}
	return true
}
