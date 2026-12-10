import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { StrKey } from '@stellar/stellar-sdk/base'
import type { HonoEnv } from '../types'
import { nativeSession } from '../middleware/native-auth'
import { allowedCorsOrigin } from '../utils/cors'
import { readJsonBody, runBackground } from '../utils/http'
import { purgeCacheByTags } from '../utils/cache'
import { artistSmolsCacheTag, playlistCacheTags } from '../utils/cache-tags'
import { parseUsername } from '../utils/username'

interface RenameStateRow {
	username: string | null
	isInactive: number
	hasPublicSmols: number
	sessionActive?: number
}

const FORBIDDEN_BODY_KEYS = new Set([
	'address', 'Address', 'contractId', 'keyId', 'Key_Id', 'Passkey_Public_Key', 'sub', 'sid',
])

const DB_NOW_ISO_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

function hasJsonContentType(c: Context<HonoEnv>): boolean {
	const ct = c.req.header('Content-Type') ?? ''
	return /^application\/json(?:\s*;|$)/i.test(ct.trim())
}

/**
 * Self-serve username upsert for both `PATCH /account/username` (web) and
 * `PATCH /v1/ios/account/username` (native).
 *
 * Atomic D1 batch guarantees:
 * 1. Preserves `Users.Key_Id` and `Users.Passkey_Public_Key` on conflict, and backfills missing
 *    legacy rows with NULL credential columns.
 * 2. Prevents overwriting or resurrecting a deleted/suspended account if deletion races this write,
 *    and prevents a refused native rename from touching any `NativeSessions` snapshot.
 * 3. Avoids double-unique collisions on `(Username, "Address")` when re-submitting the same name.
 * 4. Conditionally advances `MixtapeState.Epoch` whenever the name changed and the account owns
 *    a non-deleted mixtape or has any public song (retiring cached catalog and mixtape keys).
 * 5. Mirrors the committed name only into active, unexpired `NativeSessions` rows in the same batch.
 */
export async function updateUsername(c: Context<HonoEnv>) {
	const isNative = Boolean(c.get('native'))
	let address: string
	let keyId: string
	let nativeSid: string | null = null
	let nativeExpiresAt: string | null = null

	if (isNative) {
		const session = nativeSession(c)
		address = session.address
		keyId = session.keyId
		nativeSid = session.sid
		nativeExpiresAt = session.expiresAt
	} else {
		// Every cookie-authenticated browser PATCH MUST carry a present allowlisted Origin.
		if (!c.req.header('Authorization')) {
			const origin = c.req.header('Origin')
			if (!origin || !allowedCorsOrigin(origin, c.env.ALLOW_LOCALHOST_ORIGINS === 'true')) {
				throw new HTTPException(403, { message: 'Origin not allowed' })
			}
		}
		const payload = c.get('jwtPayload')
		const sub = typeof payload?.sub === 'string' ? payload.sub : ''
		const key = typeof payload?.key === 'string' ? payload.key.trim() : ''
		const exp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : 0
		const nowSec = Math.floor(Date.now() / 1000)
		if (!sub || !StrKey.isValidContract(sub) || !key || exp <= nowSec) {
			throw new HTTPException(401, { message: 'Invalid token' })
		}
		address = sub
		keyId = payload!.key
	}

	if (!hasJsonContentType(c)) {
		throw new HTTPException(415, { message: 'Content-Type must be application/json' })
	}

	const body = await readJsonBody(c)
	for (const forbidden of FORBIDDEN_BODY_KEYS) {
		if (Object.prototype.hasOwnProperty.call(body, forbidden)) {
			throw new HTTPException(400, { message: 'Unexpected identity field in request body' })
		}
	}

	// Optional client preconditions prevent a stale browser tab from renaming a switched session.
	if (body.expectedContractId !== undefined) {
		if (typeof body.expectedContractId !== 'string' || !body.expectedContractId) {
			throw new HTTPException(400, { message: 'Invalid expectedContractId' })
		}
		if (body.expectedContractId !== address) {
			return c.json({ error: 'Account session changed', code: 'SESSION_MISMATCH' }, 409)
		}
	}
	if (body.expectedKeyId !== undefined) {
		if (typeof body.expectedKeyId !== 'string' || !body.expectedKeyId) {
			throw new HTTPException(400, { message: 'Invalid expectedKeyId' })
		}
		if (body.expectedKeyId !== keyId) {
			return c.json({ error: 'Account session changed', code: 'SESSION_MISMATCH' }, 409)
		}
	}

	const parsed = parseUsername(body.username)
	if (!parsed.ok) {
		return c.json({ error: 'Invalid username', code: 'INVALID_USERNAME', reason: parsed.reason }, 400)
	}
	const { username } = parsed

	const db = c.env.SMOL_D1
	const activeAccountSql = `NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status <> 'active')`
	const activeNativeSessionSql = `EXISTS (
		SELECT 1 FROM NativeSessions
		WHERE sid = ?3 AND address = ?1 AND revoked_at IS NULL AND expires_at > ${DB_NOW_ISO_SQL}
	)`

	const upsertStmt = isNative
		? db.prepare(`
			INSERT INTO Users ("Address", Username)
			SELECT ?1, ?2
			WHERE ${activeAccountSql}
				AND NOT EXISTS (SELECT 1 FROM Users WHERE "Address" = ?1 AND Username = ?2)
				AND ${activeNativeSessionSql}
			ON CONFLICT ("Address") DO UPDATE SET Username = excluded.Username
		`).bind(address, username, nativeSid)
		: db.prepare(`
			INSERT INTO Users ("Address", Username)
			SELECT ?1, ?2
			WHERE ${activeAccountSql}
				AND NOT EXISTS (SELECT 1 FROM Users WHERE "Address" = ?1 AND Username = ?2)
			ON CONFLICT ("Address") DO UPDATE SET Username = excluded.Username
		`).bind(address, username)

	// MUST immediately follow upsertStmt so SQLite `changes()` reflects statement 1's write count.
	// Advances epoch when the creator has any public song or non-deleted mixtape (covers both
	// `publicCache` catalog keys and `mixtapes` epoch-keyed caches).
	const epochStmt = db.prepare(`
		UPDATE MixtapeState SET Epoch = Epoch + 1
		WHERE Id = 1 AND changes() > 0 AND (
			EXISTS (SELECT 1 FROM Smols WHERE "Address" = ?1 AND Public = 1)
			OR EXISTS (
				SELECT 1 FROM Mixtapes
				WHERE "Address" = ?1 AND Deleted_At IS NULL AND Visibility != 'deleted'
			)
			OR EXISTS (
				SELECT 1 FROM MixtapeMember mm
				JOIN Smols s ON s.Id = mm.smol_id
				WHERE s."Address" = ?1 AND s.Public = 1
			)
		)
	`).bind(address)

	// Guarded mirror: never writes on a refused/inactive/logged-out request and skips expired rows.
	const mirrorSessionsStmt = isNative
		? db.prepare(`
			UPDATE NativeSessions SET username = ?2
			WHERE address = ?1 AND revoked_at IS NULL AND expires_at > ${DB_NOW_ISO_SQL} AND username IS NOT ?2
				AND ${activeAccountSql}
				AND ${activeNativeSessionSql}
				AND EXISTS (SELECT 1 FROM Users WHERE "Address" = ?1 AND Username = ?2)
		`).bind(address, username, nativeSid)
		: db.prepare(`
			UPDATE NativeSessions SET username = ?2
			WHERE address = ?1 AND revoked_at IS NULL AND expires_at > ${DB_NOW_ISO_SQL} AND username IS NOT ?2
				AND ${activeAccountSql}
				AND EXISTS (SELECT 1 FROM Users WHERE "Address" = ?1 AND Username = ?2)
		`).bind(address, username)

	const readbackStmt = isNative
		? db.prepare(`
			SELECT
				(SELECT Username FROM Users WHERE "Address" = ?1) AS username,
				EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status <> 'active') AS isInactive,
				EXISTS (SELECT 1 FROM Smols WHERE "Address" = ?1 AND Public = 1) AS hasPublicSmols,
				EXISTS (
					SELECT 1 FROM NativeSessions
					WHERE sid = ?2 AND address = ?1 AND revoked_at IS NULL AND expires_at > ${DB_NOW_ISO_SQL}
				) AS sessionActive
		`).bind(address, nativeSid)
		: db.prepare(`
			SELECT
				(SELECT Username FROM Users WHERE "Address" = ?1) AS username,
				EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?1 AND status <> 'active') AS isInactive,
				EXISTS (SELECT 1 FROM Smols WHERE "Address" = ?1 AND Public = 1) AS hasPublicSmols
		`).bind(address)

	const playlistsStmt = db.prepare(`
		SELECT DISTINCT p.Title
		FROM Playlists p
		JOIN Smols s ON s.Id = p.Id
		WHERE s."Address" = ?1 AND s.Public = 1
		LIMIT 90
	`).bind(address)

	const [upsert, epoch, , state, playlists] = await db.batch([
		upsertStmt,
		epochStmt,
		mirrorSessionsStmt,
		readbackStmt,
		playlistsStmt,
	])

	const row = (state.results[0] as RenameStateRow | undefined) ?? null
	if (isNative && !row?.sessionActive) {
		return c.json({ error: 'Invalid or missing native session' }, 401)
	}
	if (!row || row.isInactive || row.username !== username) {
		return c.json({ error: 'Account unavailable', code: 'ACCOUNT_UNAVAILABLE' }, 403)
	}

	// Users has zero triggers, so meta.changes === 1 iff the row was inserted or updated.
	const changed = upsert.meta.changes > 0
	const epochBumped = epoch.meta.changes > 0

	if (changed) {
		const tags = [artistSmolsCacheTag(address)]
		if (row.hasPublicSmols) tags.push('public-smols')
		if (epochBumped) tags.push('mixtapes')
		const playlistTitles = (playlists.results as Array<{ Title: string }>).map((p) => p.Title)
		if (playlistTitles.length >= 90) {
			tags.push('playlists')
		} else if (playlistTitles.length > 0) {
			tags.push(...await playlistCacheTags(playlistTitles))
		}
		runBackground(c, purgeCacheByTags(tags))
	}

	if (isNative) {
		return c.json({
			authenticated: true,
			address,
			keyId,
			username,
			expiresAt: nativeExpiresAt,
			changed,
		})
	}

	return c.json({
		authenticated: true,
		contractId: address,
		keyId,
		username,
		changed,
	})
}
