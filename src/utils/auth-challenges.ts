import type { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { normalizeBase64UrlId } from '../passkey'
import type { HonoEnv } from '../types'

export const AUTH_RP_ID = 'smol.xyz'
export const AUTH_ORIGIN = 'https://smol.xyz'

type Purpose = 'signin' | 'signup' | 'delete-account'
type Binding = {
	purpose: Purpose
	channel: 'web' | 'native'
	subject?: string
	operation?: string
}

export async function issueAuthChallenge(db: D1Database, binding: Binding) {
	const id = crypto.randomUUID()
	const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
	const now = Date.now()
	const expiresAt = new Date(now + 5 * 60_000).toISOString()
	await db.prepare(`
		INSERT INTO AuthChallenges (id, challenge, purpose, channel, rp_id, subject, operation, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).bind(id, challenge, binding.purpose, binding.channel, AUTH_RP_ID, binding.subject ?? null,
		binding.operation ?? null, new Date(now).toISOString(), expiresAt).run()
	return { challengeId: id, challenge, rpId: AUTH_RP_ID, expiresAt }
}

type ChallengeRow = {
	id: string
	purpose: string
	channel: string
	rp_id: string
	subject: string | null
	operation: string | null
	expires_at: string
	consumed_at: string | null
}

function invalidChallenge(): never {
	throw new HTTPException(400, { message: 'Invalid, expired, or already used passkey challenge' })
}

/**
 * Every challenge is issued by this server and named by its id. Select it before verification, then
 * consume it only after the proof succeeds.
 */
export async function prepareAuthChallenge(
	db: D1Database,
	response: unknown,
	binding: Binding,
	options: { challengeId: unknown; requireSubject?: boolean },
) {
	if (typeof options.challengeId !== 'string' || !options.challengeId) return invalidChallenge()
	let challenge: string
	try {
		const credential = response as { response?: { clientDataJSON?: unknown } } | null
		const encoded = normalizeBase64UrlId(credential?.response?.clientDataJSON)
		const clientData = JSON.parse(encoded?.buffer.toString('utf8') ?? '')
		const nonce = normalizeBase64UrlId(clientData?.challenge)
		if (!nonce || nonce.buffer.length < 16) invalidChallenge()
		challenge = clientData.challenge
	} catch {
		return invalidChallenge()
	}

	const row = await db.prepare('SELECT * FROM AuthChallenges WHERE id = ? AND challenge = ?')
		.bind(options.challengeId, challenge).first<ChallengeRow>()
	if (!row
		|| row.purpose !== binding.purpose || row.channel !== binding.channel || row.rp_id !== AUTH_RP_ID
		|| (row.subject !== null && row.subject !== binding.subject)
		|| (options.requireSubject && row.subject !== binding.subject)
		|| row.operation !== (binding.operation ?? null)
		|| row.consumed_at !== null || row.expires_at <= new Date().toISOString()) {
		return invalidChallenge()
	}

	return {
		challenge,
		claim(consumptionId: string | null = null) {
			const now = new Date().toISOString()
			return db.prepare(`
				UPDATE AuthChallenges SET consumed_at = ?, consumption_id = ?
				WHERE challenge = ? AND purpose = ? AND channel = ? AND rp_id = ?
					AND subject IS ? AND operation IS ? AND consumed_at IS NULL AND expires_at > ?
			`).bind(now, consumptionId, challenge, binding.purpose, binding.channel, AUTH_RP_ID,
				row.subject, row.operation, now)
		},
		async consume() {
			const result = await this.claim().run()
			if (result.meta.changes !== 1) invalidChallenge()
		},
	}
}

/** Challenges are anonymous D1 writes, so each client IP gets a bounded issuance rate. */
export async function limitChallengeIssuance(c: Context<HonoEnv>, next: Next) {
	const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
	const { success } = await c.env.AUTH_CHALLENGE_LIMITER.limit({ key: `auth-challenge:${ip}` })
	if (!success) return c.text('Too many passkey challenges; try again shortly', 429, { 'Retry-After': '60' })
	await next()
}
