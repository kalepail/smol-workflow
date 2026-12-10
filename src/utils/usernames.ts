import { displayUsername } from './username'

/** D1 enforces 100 bound parameters per statement; 90 leaves room for filter bindings. */
export const D1_IN_CHUNK_SIZE = 90

/**
 * Bulk-load public display names for a deduplicated set of creator addresses using a single
 * CTE query per 90-address chunk. Joins both `Users` and `AccountStatus` consistently so a
 * deleted creator resolves to `'Deleted account'` even without a `Users` row.
 */
export async function loadUsernames(
	env: Env,
	addresses: Iterable<string | null | undefined>,
): Promise<Map<string, string>> {
	const unique = [...new Set([...addresses].filter((addr): addr is string => Boolean(addr)))]
	if (unique.length === 0) return new Map()

	const reads: Promise<D1Result<{ Address: string; Username: string | null }>>[] = []
	for (let i = 0; i < unique.length; i += D1_IN_CHUNK_SIZE) {
		const chunk = unique.slice(i, i + D1_IN_CHUNK_SIZE)
		const values = chunk.map(() => '(?)').join(',')
		reads.push(
			env.SMOL_D1.prepare(`
				WITH addrs(address) AS (VALUES ${values})
				SELECT addrs.address AS Address,
					CASE WHEN a.status = 'deleted' THEN 'Deleted account' ELSE NULLIF(TRIM(u.Username), '') END AS Username
				FROM addrs
				LEFT JOIN Users u ON u."Address" = addrs.address
				LEFT JOIN AccountStatus a ON a.address = addrs.address
			`).bind(...chunk).all<{ Address: string; Username: string | null }>(),
		)
	}

	const names = new Map<string, string>()
	for (const batch of await Promise.all(reads)) {
		for (const row of batch.results) {
			const name = displayUsername(row.Username)
			if (name) names.set(row.Address, name)
		}
	}
	return names
}
