export const USERNAME_MIN = 2
export const USERNAME_MAX = 32
export const USERNAME_MAX_RAW_LENGTH = 128
export const USERNAME_MAX_RAW_BYTES = 256
export const USERNAME_HELP_MESSAGE = 'Username must be 2-32 characters: letters, numbers, spaces, dots, dashes or underscores.'

// Runs after the outer spaces are trimmed and inner runs collapse, so a space is always single and interior.
const USERNAME_PATTERN = /^[A-Za-z0-9 _.-]{2,32}$/
const HAS_ALNUM_PATTERN = /[A-Za-z0-9]/
// Control characters, line/paragraph separators, BiDi overrides/isolates/marks, zero-width/BOM,
// combining marks, or any whitespace other than plain ASCII space (0x20).
const DISALLOWED_RAW_CHARS = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF\p{M}]|[^\S ]/u

/**
 * Compared against `usernameKey()` (lowercase with spaces, `.`, `_`, `-` stripped).
 * First two groups protect system sentinels and legacy fallbacks; remaining entries prevent
 * basic staff/system impersonation on new writes. Existing legacy rows are never rewritten.
 */
const RESERVED_KEYS = new Set([
	'deleted', 'deletedaccount',
	'smol', 'smolxyz',
	'admin', 'administrator', 'support', 'moderator', 'official', 'staff', 'system',
	'anonymous', 'unknown', 'null', 'undefined',
])

export type UsernameFailureReason = 'type' | 'length' | 'format' | 'reserved'

export type UsernameResult =
	| { ok: true; username: string }
	| { ok: false; reason: UsernameFailureReason }

export function usernameKey(name: string): string {
	return name.toLowerCase().replace(/[ ._-]/g, '')
}

export function parseUsername(input: unknown): UsernameResult {
	if (typeof input !== 'string') return { ok: false, reason: 'type' }
	if (input.length > USERNAME_MAX_RAW_LENGTH || new TextEncoder().encode(input).byteLength > USERNAME_MAX_RAW_BYTES) {
		return { ok: false, reason: 'length' }
	}
	if (DISALLOWED_RAW_CHARS.test(input)) return { ok: false, reason: 'format' }
	const name = input.normalize('NFKC').replace(/^ +| +$/g, '').replace(/ {2,}/g, ' ')
	if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) return { ok: false, reason: 'length' }
	if (!USERNAME_PATTERN.test(name) || !HAS_ALNUM_PATTERN.test(name)) return { ok: false, reason: 'format' }
	if (RESERVED_KEYS.has(usernameKey(name))) return { ok: false, reason: 'reserved' }
	return { ok: true, username: name }
}

/** Public display helper for stored values (legacy rows included). Never returns empty string. */
export function displayUsername(stored: unknown): string | null {
	if (typeof stored !== 'string') return null
	const trimmed = stored.trim()
	return trimmed.length > 0 ? trimmed : null
}

/** Canonical SQL projection for a joined `Users u` + optional `AccountStatus a` pair. */
export const USERNAME_COLUMN_SQL = `CASE WHEN a.status = 'deleted' THEN 'Deleted account' ELSE NULLIF(TRIM(u.Username), '') END AS Username`
