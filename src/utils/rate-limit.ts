import type { Context, MiddlewareHandler, Next } from 'hono'
import type { HonoEnv } from '../types'
import type { RateLimitPolicyName, RateLimitResult } from '../rate-limiter-do'

const LIMITER_TIMEOUT_MS = 3_000

/** The limiter key for a client IP. IPv6 clients are grouped by /64, the block one subscriber controls. */
export function ipRateLimitKey(ip: string | undefined): string {
	if (!ip) return 'unknown'
	if (!ip.includes(':') || ip.includes('.')) return ip
	const [head, tail] = ip.toLowerCase().split('::')
	const left = head ? head.split(':') : []
	const right = tail ? tail.split(':') : []
	const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
	return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

export function authenticatedSubject(c: Context<HonoEnv>): string | null {
	const nativeAddress = c.get('nativeSession')?.address?.trim()
	if (nativeAddress) return nativeAddress
	const webSub = c.get('jwtPayload')?.sub?.trim()
	return webSub || null
}

/**
 * Build the Durable Object instance name for a policy.
 *
 * - `auth-challenge` keeps the exact pre-v5 `auth-challenge:<ip>` naming so existing live DO
 *   instances remain addressed continuously across the `ChallengeLimiterDO -> RateLimiterDO` rename.
 * - Every other policy is keyed per authenticated user when signed in, and per IP (/64 for IPv6)
 *   otherwise.
 */
export function rateLimitInstanceName(
	policy: RateLimitPolicyName,
	subject: string | null | undefined,
	ip: string | undefined,
): string {
	if (policy === 'auth-challenge') {
		return `auth-challenge:${ipRateLimitKey(ip)}`
	}
	if (subject) {
		return `${policy}:user:${subject}`
	}
	return `${policy}:ip:${ipRateLimitKey(ip)}`
}

/** One exact count per key across every location. Any limiter failure or stall admits the request. */
export async function takeRateLimitSlot(
	env: Env,
	policy: RateLimitPolicyName,
	subject: string | null | undefined,
	ip: string | undefined,
): Promise<RateLimitResult | null> {
	const namespace = env.RATE_LIMITER
	if (!namespace) {
		console.error(`Rate limiter (${policy}) unavailable; admitting request:`, 'binding missing')
		return null
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const name = rateLimitInstanceName(policy, subject, ip)
		const stub = namespace.get(namespace.idFromName(name))
		return await Promise.race([
			stub.take(policy),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`no answer in ${LIMITER_TIMEOUT_MS} ms`)), LIMITER_TIMEOUT_MS)
			}),
		])
	} catch (error) {
		console.error(
			`Rate limiter (${policy}) unavailable; admitting request:`,
			error instanceof Error ? error.message : 'UnknownError',
		)
		return null
	} finally {
		clearTimeout(timer)
	}
}

export function rateLimitMiddleware(
	policy: RateLimitPolicyName,
	message: string,
	options: { keyMode?: 'subject-or-ip' | 'ip-only' } = {},
): MiddlewareHandler<HonoEnv> {
	const keyMode = options.keyMode ?? 'subject-or-ip'
	return async (c: Context<HonoEnv>, next: Next) => {
		const subject = keyMode === 'ip-only' ? null : authenticatedSubject(c)
		const slot = await takeRateLimitSlot(c.env, policy, subject, c.req.header('cf-connecting-ip'))
		if (slot && !slot.allowed) {
			const cacheControl = subject ? 'private, no-store' : 'no-store'
			return c.text(message, 429, {
				'Retry-After': String(slot.retryAfter),
				'Cache-Control': cacheControl,
				'CDN-Cache-Control': 'no-store',
			})
		}
		await next()
	}
}

export const limitMixtapeWrite = rateLimitMiddleware(
	'mixtape-ai',
	'Too many mixtape updates; try again shortly',
)
export const limitSearch = rateLimitMiddleware(
	'search',
	'Too many search requests; try again shortly',
)
export const limitContentReport = rateLimitMiddleware(
	'content-report',
	'Too many reports submitted; try again shortly',
)
export const limitUsernameChange = rateLimitMiddleware(
	'username-change',
	'Too many username changes; try again shortly',
)
