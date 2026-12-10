import type { Context, Next } from 'hono'
import type { HonoEnv } from '../types'
import { allowedCorsOrigin } from './cors'
import { runBackground } from './http'

/** Browser and edge both get 30 s; Cache-Tag purges evict the edge copy early. */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=30, s-maxage=30, stale-while-revalidate=60'

function edgeCache(): Cache | undefined {
	return typeof caches === 'undefined' ? undefined : (caches as unknown as { default?: Cache }).default
}

/** One shared copy serves every origin, so it must not carry the first requester's CORS headers. */
export function stripOriginSpecificHeaders(headers: Headers): Headers {
	const clean = new Headers(headers)
	for (const name of [...clean.keys()]) {
		if (name.startsWith('access-control-')) clean.delete(name)
	}
	clean.delete('Vary')
	return clean
}

const CATALOG_EPOCH_PARAM = '__cat_epoch'

async function readCatalogEpoch(env: Env | undefined): Promise<number | null> {
	if (!env?.SMOL_D1) return null
	try {
		const row = await env.SMOL_D1.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').first<{ Epoch: number }>()
		return typeof row?.Epoch === 'number' ? row.Epoch : null
	} catch {
		return null
	}
}

/**
 * Origin-neutral public list cache on `caches.default`. The key is the request URL plus the
 * committed catalog epoch captured BEFORE reading D1 (no Origin, Cookie or Authorization),
 * preventing a pre-commit GET from refilling a purged key after a rename or account deletion.
 */
export async function publicCache(c: Context<HonoEnv, string>, next: Next) {
	const cache = edgeCache()
	const origin = c.req.header('Origin')
	const isListedOrigin =
		!origin
		|| allowedCorsOrigin(
			origin,
			c.env.ALLOW_LOCALHOST_ORIGINS === 'true',
			(c.env as { EXTRA_CORS_ORIGINS?: string }).EXTRA_CORS_ORIGINS
		) !== null
	if (!cache || !isListedOrigin) return next()

	const epoch = await readCatalogEpoch(c.env)
	const keyUrl = new URL(c.req.url)
	keyUrl.searchParams.delete(CATALOG_EPOCH_PARAM)
	if (epoch !== null) keyUrl.searchParams.set(CATALOG_EPOCH_PARAM, String(epoch))
	const key = new Request(keyUrl.toString(), { method: 'GET' })
	const hit = await cache.match(key)
	if (hit) {
		return new Response(hit.body, { status: hit.status, headers: stripOriginSpecificHeaders(hit.headers) })
	}

	await next()
	if (c.res.status !== 200 || c.req.method !== 'GET') return
	c.res.headers.set('Cache-Control', PUBLIC_CACHE_CONTROL)
	const copy = new Response(c.res.clone().body, { status: 200, headers: stripOriginSpecificHeaders(c.res.headers) })
	runBackground(c, cache.put(key, copy))
}
