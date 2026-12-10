import { cleanDeletedSmol } from '../api/smols'
import { purgeCacheByTags } from './cache'
import { artistSmolsCacheTag, playlistCacheTags } from './cache-tags'
import { isDurableObjectId } from './durable-object-id'
import { isWorkflowNotFoundError } from './workflow-errors'
import { noOpenMintBatch } from './mint-eligibility'
import { queueSearchDeletionById } from './search'

type CleanupJob = {
	receipt_id: string
	kind: 'smol' | 'pending' | 'mixtape' | 'catalog'
	target_id: string
	data: string
	deleted_at: string
}

type SongCleanup = {
	address: string
	song1?: string | null
	song2?: string | null
	playlists?: string[]
	musicIds?: string[]
}

const jobKey = 'receipt_id = ? AND kind = ? AND target_id = ?'
// Public catalog entries live for at most 90s, including stale-while-revalidate.
// Media cache hits pass the synchronous tombstone checks even when global purge is unavailable.
const CATALOG_CACHE_GRACE_MS = 2 * 60_000

export async function getAccountDeletion(db: D1Database, id: string) {
	if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null
	const receipt = await db.prepare(`
		SELECT r.deleted_at AS deletedAt, EXISTS (
			SELECT 1 FROM AccountDeletionCleanup WHERE receipt_id = r.id
		) AS pending FROM AccountDeletionReceipts r WHERE r.id = ?
	`).bind(id).first<{ deletedAt: string; pending: number }>()
	return receipt && { receiptId: id, status: receipt.pending ? 'deleting' : 'deleted', deletedAt: receipt.deletedAt }
}

// An open mint leases the song row until the mint workflow records a terminal phase.
async function reconcileDeletingSong(db: D1Database, id: string, address: string) {
	const [_, retained] = await db.batch<{ mintOpen: number }>([
		db.prepare(`DELETE FROM Smols WHERE Id = ?1 AND Address = ?2
			AND Mint_Token IS NULL AND Mint_Amm IS NULL AND ${noOpenMintBatch('?1')}`).bind(id, address),
		db.prepare(`SELECT NOT (${noOpenMintBatch('?1')}) AS mintOpen FROM Smols WHERE Id = ?1 AND Address = ?2`)
			.bind(id, address),
	])
	return retained.results[0]
}

async function cleanJob(env: Env, job: CleanupJob, lease: string): Promise<{ tags: string[]; pending?: boolean }> {
	const id = job.target_id
	if (job.kind === 'catalog') {
		const data = JSON.parse(job.data) as { retainedSmolIds?: unknown }
		const retainedTags = Array.isArray(data.retainedSmolIds)
			? data.retainedSmolIds
				.filter((smolId): smolId is string => typeof smolId === 'string' && smolId.length > 0)
				.map((smolId) => `smol:${smolId}:anonymous`)
			: []
		return { tags: ['public-smols', 'mixtapes', 'playlists', artistSmolsCacheTag(id), ...retainedTags] }
	}
	if (job.kind === 'mixtape') return { tags: [`mixtape:${id}`] }
	if (job.kind === 'pending') {
		try {
			const instance = await env.WORKFLOW.get(id)
			const { status } = await instance.status()
			if (status !== 'terminated' && status !== 'complete' && status !== 'errored') await instance.terminate()
		} catch (error) {
			if (!isWorkflowNotFoundError(error)) throw error
		}
	}
	const data = JSON.parse(job.data) as SongCleanup
	if (job.kind === 'smol') {
		const retained = await reconcileDeletingSong(env.SMOL_D1, id, data.address)
		if (retained) {
			await queueSearchDeletionById(env, id)
			const tags = [artistSmolsCacheTag(data.address), 'public-smols', 'mixtapes',
				`smol:${id}:anonymous`, `smol:${id}:media`, ...await playlistCacheTags(data.playlists ?? [])]
			for (const take of [data.song1, data.song2]) if (take) tags.push(`song:${take}:media`)
			return { tags, pending: Boolean(retained.mintOpen) }
		}
	}
	if (!data.musicIds) {
		const kv = await env.SMOL_KV.get<WorkflowSteps>(id, 'json')
		const steps = isDurableObjectId(id)
			? await env.DURABLE_OBJECT.get(env.DURABLE_OBJECT.idFromString(id)).getSteps() as WorkflowSteps
			: null
		data.musicIds = [...new Set([data.song1, data.song2,
			...(kv?.songs ?? []).map((song) => song?.music_id),
			...(steps?.songs ?? []).map((song) => song?.music_id),
		].filter((musicId): musicId is string => typeof musicId === 'string' && musicId.length > 0))]
		// Save the full asset list before removing KV/DO metadata needed by any retry.
		await env.SMOL_D1.prepare(`UPDATE AccountDeletionCleanup SET data = ? WHERE ${jobKey} AND next_attempt_at = ?`)
			.bind(JSON.stringify(data), job.receipt_id, job.kind, id, lease).run()
	}
	const tags = await cleanDeletedSmol(env, {
		Id: id, Address: data.address, Song_1: data.song1 ?? null, Song_2: data.song2 ?? null,
	}, data.musicIds)
	return { tags: [...tags, ...await playlistCacheTags(data.playlists ?? [])] }
}

/** Jobs claimed per page. A full page means more due work may remain. */
export const ACCOUNT_DELETION_CLEANUP_PAGE = 20

/**
 * The request drains due work immediately. The scheduled handler retries interrupted or failed jobs.
 * Returns how many jobs this page claimed.
 */
export async function runAccountDeletionCleanup(env: Env, receiptId?: string, nowMs = Date.now()): Promise<number> {
	const db = env.SMOL_D1
	const now = new Date(nowMs).toISOString()
	const lease = new Date(nowMs + 5 * 60_000).toISOString()
	const claim = await db.prepare(`
		UPDATE AccountDeletionCleanup SET next_attempt_at = ?1 WHERE (receipt_id, kind, target_id) IN (
			SELECT receipt_id, kind, target_id FROM AccountDeletionCleanup
			WHERE next_attempt_at <= ?2 AND (?3 IS NULL OR receipt_id = ?3)
			ORDER BY next_attempt_at, kind LIMIT ?4
		) RETURNING receipt_id, kind, target_id, data,
			(SELECT deleted_at FROM AccountDeletionReceipts WHERE id = receipt_id) AS deleted_at
	`).bind(lease, now, receiptId ?? null, ACCOUNT_DELETION_CLEANUP_PAGE).all<CleanupJob>()
	const completed = (await Promise.all(claim.results.map(async (job) => {
		try {
			return { job, ...await cleanJob(env, job, lease) }
		} catch (error) {
			console.warn('Account deletion cleanup will retry:', job.kind, error)
			return null
		}
	}))).filter((entry) => entry !== null)
	if (!completed.length) return claim.results.length
	const purged = await purgeCacheByTags(completed.flatMap(({ tags }) => tags))
	const finished = completed.filter(({ pending }) => !pending)
	if (!finished.length) return claim.results.length
	await db.batch(finished.map(({ job }) => {
		const key = [job.receipt_id, job.kind, job.target_id, lease]
		const retryAt = Date.parse(job.deleted_at) + CATALOG_CACHE_GRACE_MS
		if (purged || retryAt <= nowMs) {
			return db.prepare(`DELETE FROM AccountDeletionCleanup WHERE ${jobKey} AND next_attempt_at = ?`).bind(...key)
		}
		return db.prepare(`UPDATE AccountDeletionCleanup SET next_attempt_at = ? WHERE ${jobKey} AND next_attempt_at = ?`)
			.bind(new Date(retryAt).toISOString(), ...key)
	}))
	return claim.results.length
}

/**
 * Scheduled drain: a few pages per run, so a large account clears in hours rather than days. Each
 * page fans out storage calls per job, so the round and time caps keep the run inside the
 * invocation's subrequest budget, which the other scheduled tasks share.
 */
export async function drainAccountDeletionCleanup(env: Env, { maxRounds = 3, budgetMs = 25_000, now = Date.now } = {}) {
	const startedAt = now()
	for (let round = 0; round < maxRounds; round++) {
		if (round > 0 && now() - startedAt >= budgetMs) return
		if (await runAccountDeletionCleanup(env, undefined, now()) < ACCOUNT_DELETION_CLEANUP_PAGE) return
	}
}
