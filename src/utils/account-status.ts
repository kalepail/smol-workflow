import { HTTPException } from 'hono/http-exception'

export async function assertActiveAccount(db: D1Database, address: string) {
	const row = await db.prepare("SELECT 1 FROM AccountStatus WHERE address = ? AND status <> 'active'")
		.bind(address).first()
	if (row) throw new HTTPException(403, { message: 'Account unavailable' })
}
