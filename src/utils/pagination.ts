/**
 * Pagination utilities for cursor-based pagination
 * Uses Created_At timestamp + Id for stable, unique ordering
 */

import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'

export interface PaginationParams {
	limit: number
	cursor?: string
}

export interface CursorData {
	createdAt: string
	id: string
	scope?: string
}

export interface LikeCursorData {
	likedAt: string
	rowid: number
	scope?: string
}

export interface PaginationResponse {
	nextCursor: string | null
	hasMore: boolean
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

/**
 * Parse and validate pagination query parameters
 */
export function parsePaginationParams(url: URL): PaginationParams {
	const limitParam = url.searchParams.get('limit')
	const cursor = url.searchParams.get('cursor') || undefined

	let limit = DEFAULT_LIMIT
	if (limitParam) {
		const parsed = parseInt(limitParam, 10)
		if (!isNaN(parsed) && parsed > 0) {
			limit = Math.min(parsed, MAX_LIMIT)
		}
	}

	return { limit, cursor }
}

function decodeCursorScope(cursor: string): string | undefined {
	try {
		const data = JSON.parse(atob(cursor)) as { scope?: unknown }
		return typeof data?.scope === 'string' ? data.scope : undefined
	} catch {
		return undefined
	}
}

/**
 * Encode cursor data to base64 string
 */
export function catalogPagination(c: Context<HonoEnv>) {
	const url = new URL(c.req.url)
	const { limit, cursor } = parsePaginationParams(url)
	const native = c.get('native')
	const path = url.pathname === '/v1/ios/smols' ? '/' : url.pathname
	const view = JSON.stringify([path, encodeURIComponent(url.searchParams.get('q')?.trim() ?? ''), c.get('nativeSession')?.address ?? null])
	const scope = native ? view : undefined
	const cursorScope = cursor ? decodeCursorScope(cursor) : undefined
	// The guest feed can fall back to the equivalent web feed during a native API outage.
	if (cursorScope && cursorScope !== (path === '/' ? view : scope)) {
		throw new HTTPException(400, { message: 'Cursor belongs to a different catalog view' })
	}
	return { limit, cursor, scope }
}

export function encodeCursor(createdAt: string, id: string, scope?: string): string {
	const data: CursorData = { createdAt, id, scope }
	return btoa(JSON.stringify(data))
}

/**
 * Decode cursor string to cursor data
 * Returns null if cursor is invalid
 */
export function decodeCursor(cursor: string): CursorData | null {
	try {
		const decoded = atob(cursor)
		const data = JSON.parse(decoded) as CursorData
		if (data.createdAt && data.id) {
			return data
		}
		return null
	} catch {
		return null
	}
}

/**
 * Split a `LIMIT limit + 1` result into one page. The extra row only proves that another page
 * exists, so `hasMore` is exact (no empty trailing page when the total is a multiple of `limit`).
 */
export function paginate<T extends { Created_At: string; Id: string }>(
	rows: T[],
	limit: number,
	scope?: string,
): { items: T[]; pagination: PaginationResponse } {
	const items = rows.slice(0, limit)
	const last = items[items.length - 1]
	const hasMore = rows.length > limit && last !== undefined
	return {
		items,
		pagination: { nextCursor: hasMore ? encodeCursor(last.Created_At, last.Id, scope) : null, hasMore },
	}
}

/**
 * Build WHERE clause conditions for cursor-based pagination
 * Returns array of [sql, ...bindings]
 * @param cursor - The cursor string from the previous page
 * @param additionalConditions - Additional WHERE conditions to append
 * @param tablePrefix - Table prefix for Created_At and Id columns (e.g., 's.' for Smols table alias)
 */
export function buildCursorWhereClause(
	cursor: string | undefined,
	additionalConditions?: string,
	tablePrefix: string = ''
): [string, string, string, string] | [string] {
	if (!cursor) {
		if (additionalConditions) {
			return [additionalConditions]
		}
		return ['1=1'] // No conditions
	}

	const cursorData = decodeCursor(cursor)
	if (!cursorData) {
		// Invalid cursor, ignore it
		if (additionalConditions) {
			return [additionalConditions]
		}
		return ['1=1']
	}

	// Build cursor condition: (Created_At < ? OR (Created_At = ? AND Id < ?))
	// This works with DESC ordering to get items older than the cursor
	const cursorCondition = `(${tablePrefix}Created_At < ? OR (${tablePrefix}Created_At = ? AND ${tablePrefix}Id < ?))`

	if (additionalConditions) {
		return [
			`${additionalConditions} AND ${cursorCondition}`,
			cursorData.createdAt,
			cursorData.createdAt,
			cursorData.id,
		]
	}

	return [cursorCondition, cursorData.createdAt, cursorData.createdAt, cursorData.id]
}

export function encodeLikeCursor(likedAt: string, rowid: number, scope?: string): string {
	const data: LikeCursorData = { likedAt, rowid, scope }
	return btoa(JSON.stringify(data))
}

export function decodeLikeCursor(cursor: string): LikeCursorData | null {
	try {
		const data = JSON.parse(atob(cursor)) as Partial<LikeCursorData>
		if (
			typeof data.likedAt === 'string'
			&& typeof data.rowid === 'number'
			&& Number.isSafeInteger(data.rowid)
			&& data.rowid > 0
		) {
			return {
				likedAt: data.likedAt,
				rowid: data.rowid,
				scope: typeof data.scope === 'string' ? data.scope : undefined,
			}
		}
		return null
	} catch {
		return null
	}
}

export function paginateLikes<T extends { _Liked_At: string; _Like_Rowid: number }>(
	rows: T[],
	limit: number,
	scope?: string,
): { items: T[]; pagination: PaginationResponse } {
	const items = rows.slice(0, limit)
	const last = items[items.length - 1]
	const hasMore = rows.length > limit && last !== undefined
	return {
		items,
		pagination: {
			nextCursor: hasMore ? encodeLikeCursor(last._Liked_At, last._Like_Rowid, scope) : null,
			hasMore,
		},
	}
}

export function buildLikeCursorWhereClause(
	cursor: string | undefined,
	additionalConditions: string,
	tablePrefix: string = 'l.',
): [string, string, number] | [string] {
	if (!cursor) {
		return [additionalConditions]
	}

	const cursorData = decodeLikeCursor(cursor)
	if (!cursorData) {
		return [additionalConditions]
	}

	return [
		`${additionalConditions} AND (${tablePrefix}Liked_At, ${tablePrefix}rowid) < (?, ?)`,
		cursorData.likedAt,
		cursorData.rowid,
	]
}
