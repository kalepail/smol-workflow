const SESSION_HISTORY_MS = 30 * 24 * 60 * 60_000

export async function pruneAuthRecords(db: D1Database, now = Date.now()) {
	const cutoff = new Date(now - SESSION_HISTORY_MS).toISOString()
	const staleSession = 'expires_at <= ?1 OR revoked_at <= ?1'

	await db.batch([
		db.prepare('DELETE FROM AuthChallenges WHERE expires_at <= ?').bind(new Date(now).toISOString()),
		db.prepare(`DELETE FROM DevicePushTokens WHERE session_id IN (
			SELECT sid FROM NativeSessions WHERE ${staleSession}
		)`).bind(cutoff),
		db.prepare(`DELETE FROM NativeSessions WHERE ${staleSession}`).bind(cutoff),
		db.prepare(`DELETE FROM WebSessions WHERE ${staleSession}`).bind(cutoff),
	])
}
