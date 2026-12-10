/**
 * Native clients stop replaying unconfirmed generation Idempotency-Keys after 24 hours
 * (iOS `GenerationSubmission.replayWindow`, Android `GenerationReducer.SUBMISSION_REPLAY_MS`),
 * and failed `PendingSmols` cards expire after 7 days. Retaining receipts for 14 days matches
 * `UserQuotaDO` reservation retention and stays 14x longer than any client reader.
 */
export const GENERATION_RECEIPT_RETENTION_MS = 14 * 24 * 60 * 60_000

/**
 * Hourly pruning of aged-out `GenerationReceipts` rows. Any orphaned `PendingSmols` row tied to
 * an expired abandoned `'admitting'` receipt is deleted first in the same batch so pruning can
 * never expose an unstarted generation in `GET /created/pending` or `POST /retry/:id`.
 */
export async function pruneExpiredGenerationReceipts(db: D1Database, now = Date.now()): Promise<void> {
	const cutoff = new Date(now - GENERATION_RECEIPT_RETENTION_MS).toISOString()
	await db.batch([
		db.prepare(`
			DELETE FROM PendingSmols
			WHERE id IN (
				SELECT smol_id FROM GenerationReceipts
				WHERE status = 'admitting' AND created_at <= ?1
			)
		`).bind(cutoff),
		db.prepare('DELETE FROM GenerationReceipts WHERE created_at <= ?1').bind(cutoff),
	])
}
