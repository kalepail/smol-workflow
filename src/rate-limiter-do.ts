import { DurableObject } from 'cloudflare:workers'

export interface RateLimitWindow {
	readonly limit: number
	readonly windowMs: number
}

/**
 * Named sliding-window rate-limit policies. Every window sits far above real human use so a normal
 * person never hits one, while abusive loops or broken clients are capped with an exact Retry-After.
 */
export const RATE_LIMIT_POLICIES = {
	// Exact per-IP passkey challenge issuance (web + native).
	'auth-challenge': [
		{ limit: 10, windowMs: 10_000 },
		{ limit: 60, windowMs: 10 * 60_000 },
	],
	// Mixtape create/update writes that can trigger a Workers AI deduplication call (live D1 max: 2/day).
	'mixtape-ai': [
		{ limit: 30, windowMs: 10 * 60_000 },
		{ limit: 100, windowMs: 60 * 60_000 },
	],
	// Semantic search & similar-song queries (Workers AI embedding + 3x Vectorize per request).
	search: [
		{ limit: 60, windowMs: 60_000 },
		{ limit: 300, windowMs: 10 * 60_000 },
	],
	// Native content moderation reports (D1 writes into moderation queue; live D1 total: 0).
	'content-report': [
		{ limit: 20, windowMs: 10 * 60_000 },
		{ limit: 60, windowMs: 60 * 60_000 },
	],
	// Display-name updates (D1 write + global MixtapeState.Epoch bump + CDN tag purges).
	'username-change': [
		{ limit: 10, windowMs: 10 * 60_000 },
		{ limit: 30, windowMs: 24 * 60 * 60_000 },
	],
} as const satisfies Record<string, readonly RateLimitWindow[]>

export type RateLimitPolicyName = keyof typeof RATE_LIMIT_POLICIES

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfter: number }

function longestWindowMs(windows: readonly RateLimitWindow[]): number {
	return Math.max(...windows.map((window) => window.windowMs))
}

// Pre-v5 ChallengeLimiterDO instances only had the `hits` table and used auth-challenge's 10-minute window.
const LEGACY_CHALLENGE_LONGEST_WINDOW_MS = longestWindowMs(RATE_LIMIT_POLICIES['auth-challenge'])

/**
 * Exact sliding-window rate limiter backed by per-key SQLite Durable Object storage.
 *
 * Callers address one instance per `(policy, subject|ip)` key with `idFromName`, so every edge
 * location shares one exact count. Only admitted requests are recorded: a refused client gets its
 * slot back exactly when `retryAfter` has elapsed. An alarm deletes the instance's storage once its
 * newest hit ages out of the policy's longest window, so idle keys retain nothing.
 *
 * Renamed from `ChallengeLimiterDO` via Wrangler migration `v5`: existing `auth-challenge:<ip>`
 * instances keep their `hits (at_ms INTEGER NOT NULL)` table without data loss.
 */
export class RateLimiterDO extends DurableObject<Env> {
	/** Record one request under `policy`, or refuse it with whole seconds until a slot frees in every window. */
	async take(policy: RateLimitPolicyName = 'auth-challenge', nowMs = Date.now()): Promise<RateLimitResult> {
		const windows = RATE_LIMIT_POLICIES[policy]
		if (!windows) {
			throw new Error(`Unknown rate limit policy: ${String(policy)}`)
		}
		const maxWindowMs = longestWindowMs(windows)
		const sql = this.ctx.storage.sql
		const result = this.ctx.storage.transactionSync((): RateLimitResult => {
			sql.exec('CREATE TABLE IF NOT EXISTS hits (at_ms INTEGER NOT NULL)')
			sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)')
			sql.exec('DELETE FROM hits WHERE at_ms <= ?', nowMs - maxWindowMs)
			const newestFirst = sql.exec<{ at_ms: number }>('SELECT at_ms FROM hits ORDER BY at_ms DESC')
				.toArray().map((row) => Number(row.at_ms))
			let waitMs = 0
			for (const { limit, windowMs } of windows) {
				const inWindow = newestFirst.filter((atMs) => atMs > nowMs - windowMs)
				// A slot frees when the limit-th newest hit leaves the window.
				if (inWindow.length >= limit) waitMs = Math.max(waitMs, inWindow[limit - 1] + windowMs - nowMs)
			}
			if (waitMs > 0) return { allowed: false, retryAfter: Math.ceil(waitMs / 1000) }
			sql.exec('INSERT INTO hits (at_ms) VALUES (?)', nowMs)
			sql.exec(
				`INSERT INTO meta (key, value) VALUES ('longest_window_ms', ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
				maxWindowMs,
			)
			return { allowed: true }
		})
		if (result.allowed) await this.ctx.storage.setAlarm(nowMs + maxWindowMs)
		return result
	}

	async alarm() {
		const sql = this.ctx.storage.sql
		sql.exec('CREATE TABLE IF NOT EXISTS hits (at_ms INTEGER NOT NULL)')
		sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)')
		const metaRow = sql.exec<{ value: number }>(`SELECT value FROM meta WHERE key = 'longest_window_ms'`).toArray()[0]
		const maxWindowMs = metaRow ? Number(metaRow.value) : LEGACY_CHALLENGE_LONGEST_WINDOW_MS
		const newest = sql.exec<{ at_ms: number | null }>('SELECT MAX(at_ms) AS at_ms FROM hits').one().at_ms
		if (newest !== null && Number(newest) + maxWindowMs > Date.now()) {
			await this.ctx.storage.setAlarm(Number(newest) + maxWindowMs)
			return
		}
		await this.ctx.storage.deleteAll()
	}
}
