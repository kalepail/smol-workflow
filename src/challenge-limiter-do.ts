import { DurableObject } from 'cloudflare:workers'

/**
 * Sliding windows every key must satisfy: a short burst cap and a sustained cap. Both sit far above
 * what one person needs (one challenge per passkey attempt, retries and cancellations included).
 */
export const CHALLENGE_LIMITS = [
	{ limit: 10, windowMs: 10_000 },
	{ limit: 60, windowMs: 10 * 60_000 },
] as const

const LONGEST_WINDOW_MS = Math.max(...CHALLENGE_LIMITS.map((window) => window.windowMs))

export type ChallengeLimitResult = { allowed: true } | { allowed: false; retryAfter: number }

/**
 * Exact sliding-window log for anonymous passkey challenge issuance. Callers address one instance
 * per limiter key with `idFromName`, so every edge location shares one count. Only admitted requests
 * are recorded: a refused client gets its slot back exactly when its `retryAfter` has passed. An alarm
 * deletes the instance's storage once its newest hit ages out, so idle keys keep nothing.
 */
export class ChallengeLimiterDO extends DurableObject<Env> {
	/** Record one challenge, or refuse it with the whole seconds until a slot frees in every window. */
	async take(nowMs = Date.now()): Promise<ChallengeLimitResult> {
		const sql = this.ctx.storage.sql
		const result = this.ctx.storage.transactionSync((): ChallengeLimitResult => {
			sql.exec('CREATE TABLE IF NOT EXISTS hits (at_ms INTEGER NOT NULL)')
			sql.exec('DELETE FROM hits WHERE at_ms <= ?', nowMs - LONGEST_WINDOW_MS)
			const newestFirst = sql.exec<{ at_ms: number }>('SELECT at_ms FROM hits ORDER BY at_ms DESC')
				.toArray().map((row) => Number(row.at_ms))
			let waitMs = 0
			for (const { limit, windowMs } of CHALLENGE_LIMITS) {
				const inWindow = newestFirst.filter((atMs) => atMs > nowMs - windowMs)
				// A slot frees when the limit-th newest hit leaves the window.
				if (inWindow.length >= limit) waitMs = Math.max(waitMs, inWindow[limit - 1] + windowMs - nowMs)
			}
			if (waitMs > 0) return { allowed: false, retryAfter: Math.ceil(waitMs / 1000) }
			sql.exec('INSERT INTO hits (at_ms) VALUES (?)', nowMs)
			return { allowed: true }
		})
		if (result.allowed) await this.ctx.storage.setAlarm(nowMs + LONGEST_WINDOW_MS)
		return result
	}

	async alarm() {
		const sql = this.ctx.storage.sql
		sql.exec('CREATE TABLE IF NOT EXISTS hits (at_ms INTEGER NOT NULL)')
		const newest = sql.exec<{ at_ms: number | null }>('SELECT MAX(at_ms) AS at_ms FROM hits').one().at_ms
		if (newest !== null && Number(newest) + LONGEST_WINDOW_MS > Date.now()) {
			await this.ctx.storage.setAlarm(Number(newest) + LONGEST_WINDOW_MS)
			return
		}
		await this.ctx.storage.deleteAll()
	}
}
