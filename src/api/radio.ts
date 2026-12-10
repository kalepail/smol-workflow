import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { HonoEnv } from '../types'
import { catalogViewer } from '../utils/moderation'
import { privateNoStore } from '../utils/http'
import { nextRadioStationBatch, startRadioStation } from '../utils/radio'

const radio = new Hono<HonoEnv>()

async function readOptionalJsonBody(c: Context<HonoEnv>): Promise<Record<string, unknown>> {
	const raw = await c.req.text()
	if (!raw.trim()) return {}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new HTTPException(400, { message: 'Invalid JSON body' })
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new HTTPException(400, { message: 'Invalid JSON body' })
	}
	return parsed as Record<string, unknown>
}

export async function postStartRadio(c: Context<HonoEnv, '/:seedId'>) {
	const body = await readOptionalJsonBody(c)
	const response = await startRadioStation(c.env, {
		seedId: c.req.param('seedId'),
		viewer: catalogViewer(c),
		mode: body.mode,
		discovery: body.discovery,
		limit: body.limit,
		sessionSeed: body.sessionSeed,
	})
	return c.json(response)
}

export async function postNextRadio(c: Context<HonoEnv, '/:seedId/next'>) {
	const body = await readOptionalJsonBody(c)
	if (typeof body.cursor !== 'string' || !body.cursor.trim()) {
		throw new HTTPException(400, { message: 'Missing radio cursor' })
	}
	const response = await nextRadioStationBatch(c.env, {
		seedId: c.req.param('seedId'),
		cursor: body.cursor,
		viewer: catalogViewer(c),
		limit: body.limit,
		acceptedIds: body.acceptedIds,
		likedIds: body.likedIds,
		skippedIds: body.skippedIds,
	})
	return c.json(response)
}

radio.use('*', privateNoStore)
radio.post('/:seedId', postStartRadio)
radio.post('/:seedId/next', postNextRadio)

export default radio
