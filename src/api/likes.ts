import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { parseAuth } from '../middleware/auth'
import { catalogFilter, catalogViewer } from '../utils/moderation'
import { privateNoStore } from '../utils/http'

const likes = new Hono<HonoEnv>()

// Get user's likes (never shared-cached)
export async function getLikes(c: Context<HonoEnv, '/'>) {
	const filter = catalogFilter('s', catalogViewer(c))
	const { results } = await c.env.SMOL_D1.prepare(`
		SELECT l.Id
		FROM Likes l
		INNER JOIN Smols s ON s.Id = l.Id
		WHERE l."Address" = ? AND ${filter.sql}
		ORDER BY l.Liked_At DESC, l.rowid DESC
	`)
		.bind(c.get('jwtPayload')!.sub, ...filter.bindings)
		.all<{ Id: string }>()

	return c.json(results.map((like) => like.Id))
}
likes.get('/', privateNoStore, parseAuth, getLikes)

// Toggle like
export async function putLike(c: Context<HonoEnv, '/:id'>) {
	const { env, req } = c
	const id = req.param('id')
	const payload = c.get('jwtPayload')!

	const deleteResult = await env.SMOL_D1.prepare(
		`DELETE FROM Likes WHERE Id = ?1 AND "Address" = ?2`
	)
		.bind(id, payload.sub)
		.run()

	// Like state is only ever served from private/no-store responses, so there is no shared cache to purge.
	if (deleteResult.meta.changes > 0) {
		return c.body(null, 204)
	}

	const filter = catalogFilter('Smols', catalogViewer(c))
	const smol = await env.SMOL_D1.prepare(
		`SELECT 1 FROM Smols WHERE Id = ? AND ${filter.sql}`
	)
		.bind(id, ...filter.bindings)
		.first()

	if (!smol) {
		throw new HTTPException(404, { message: 'Smol not found' })
	}

	await env.SMOL_D1.prepare(
		`INSERT OR IGNORE INTO Likes (Id, "Address", Liked_At) VALUES (?1, ?2, CURRENT_TIMESTAMP)`
	)
		.bind(id, payload.sub)
		.run()

	return c.body(null, 204)
}
likes.put('/:id', parseAuth, putLike)

export async function setLike(c: Context<HonoEnv, '/:id'>) {
	const id = c.req.param('id')
	const address = catalogViewer(c)!
	const filter = catalogFilter('s', address)
	const [visible] = await c.env.SMOL_D1.batch([
		c.env.SMOL_D1.prepare(`SELECT 1 FROM Smols s WHERE s.Id = ? AND ${filter.sql}`)
			.bind(id, ...filter.bindings),
		c.env.SMOL_D1.prepare(`
			INSERT OR IGNORE INTO Likes (Id, Address, Liked_At)
			SELECT s.Id, ?, CURRENT_TIMESTAMP FROM Smols s WHERE s.Id = ? AND ${filter.sql}
				AND NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active')
		`).bind(address, id, ...filter.bindings, address),
	])
	if (!visible.results.length) throw new HTTPException(404, { message: 'Smol not found' })
	return c.body(null, 204)
}

export async function deleteLike(c: Context<HonoEnv, '/:id'>) {
	await c.env.SMOL_D1.prepare('DELETE FROM Likes WHERE Id = ? AND Address = ?')
		.bind(c.req.param('id'), catalogViewer(c)!).run()
	return c.body(null, 204)
}

export default likes
