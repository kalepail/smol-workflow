import { Hono, type Context } from 'hono'
import type { HonoEnv } from '../types'
import { catalogPagination, buildCursorWhereClause, paginate } from '../utils/pagination'
import { playlistCacheTag } from '../utils/cache-tags'
import { catalogFilter, catalogViewer } from '../utils/moderation'
import { publicCache } from '../utils/public-cache'
import { loadUsernames } from '../utils/usernames'

const playlists = new Hono<HonoEnv>()

interface User {
	Username: string
	Address: string
}

interface Smol {
	Id: string
	Title: string
	Song_1: string
	Address: string
	Plays: number
	Views: number
	Mint_Token: string | null
	Mint_Amm: string | null
	Created_At: string
	Public: number
}

export async function getPlaylist(c: Context<HonoEnv, '/:title'>) {
	const { env } = c
	const playlistTitle = c.req.param('title')
	const { limit, cursor, scope } = catalogPagination(c)

	const filter = catalogFilter('s', catalogViewer(c))
	const [where, ...cursorBindings] = buildCursorWhereClause(cursor, `p.Title = ? AND +s.Public = 1 AND ${filter.sql}`, 's.')
	const { results } = await env.SMOL_D1.prepare(`
		SELECT s.Id, s.Title, s.Song_1, s.Address, s.Plays, s.Views, s.Mint_Token, s.Mint_Amm, s.Created_At, s.Public
		FROM Playlists p CROSS JOIN Smols s ON s.Id = p.Id
		WHERE ${where}
		ORDER BY s.Created_At DESC, s.Id DESC
		LIMIT ?
	`).bind(playlistTitle, ...filter.bindings, ...cursorBindings, limit + 1).all<Smol>()
	const { items: smolsFromDb, pagination } = paginate(results, limit, scope)

	const addresses = [...new Set(smolsFromDb.map((smol) => smol.Address))].filter(Boolean)
	const names = await loadUsernames(env, addresses)
	const users: User[] = []
	for (const address of addresses) {
		const name = names.get(address)
		if (name) users.push({ Username: name, Address: address })
	}

	const response = c.json({ smols: smolsFromDb, users, pagination })
	response.headers.append('Cache-Tag', `playlists,${await playlistCacheTag(playlistTitle)}`)
	return response
}
playlists.get('/:title', publicCache, getPlaylist)

export default playlists
