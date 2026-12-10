import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { after, before } from 'node:test'
import { StrKey } from '@stellar/stellar-sdk/base'
import { sign } from 'hono/jwt'
import { NATIVE_AUDIENCE, NATIVE_ISSUER } from '../src/middleware/native-auth'
import { createAuthToken, createMockExecutionContext, createSqliteD1, installCloudflareStubs } from './helpers/harness'

const SCHEMA = readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8')
const MIGRATION_0009 = readFileSync(join(__dirname, '..', 'migrations', '0009_sql_audit.sql'), 'utf8')
const SECRET = 'sql-audit-jwt-secret-0123456789abc'
const NATIVE_JWT_SECRET = 'sql-audit-native-secret-0123456789'
const OWNER = StrKey.encodeContract(Buffer.alloc(32, 21))
const CREATOR = StrKey.encodeContract(Buffer.alloc(32, 22))
const id = (n: number | string) => String(n).padStart(64, '0')

let worker: typeof import('../src/index')
let search: typeof import('../src/utils/search')
let chainTarget: typeof import('../src/utils/chain-target')
let mintEligibility: typeof import('../src/utils/mint-eligibility')
let accountDeletion: typeof import('../src/utils/account-deletion')
let cleanup: () => void

before(async () => {
	cleanup = installCloudflareStubs().cleanup
	worker = await import('../src/index')
	search = await import('../src/utils/search')
	chainTarget = await import('../src/utils/chain-target')
	mintEligibility = await import('../src/utils/mint-eligibility')
	accountDeletion = await import('../src/utils/account-deletion')
})

after(() => cleanup())

function harness() {
	const db = new DatabaseSync(':memory:')
	db.exec(SCHEMA)
	const { d1, stats } = createSqliteD1(db)
	const env = {
		SECRET,
		NATIVE_JWT_SECRET,
		NATIVE_API_ENABLED: 'true',
		SMOL_D1: d1,
		SMOL_KV: { get: async () => null },
	} as unknown as Env

	const smol = (smolId: string, fields: { Title?: string; Public?: number; Address?: string; Mint_Token?: string | null; Mint_Amm?: string | null; Created_At?: string; Instrumental?: number } = {}) =>
		db.prepare(`INSERT INTO Smols (Id, Title, Song_1, "Address", Public, Mint_Token, Mint_Amm, Created_At, Instrumental) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(smolId, fields.Title ?? `Song ${smolId.slice(-4)}`, `song-${smolId}`, fields.Address ?? CREATOR, fields.Public ?? 1,
				fields.Mint_Token ?? null, fields.Mint_Amm ?? null, fields.Created_At ?? '2026-01-01 00:00:00', fields.Instrumental ?? 0)
	const moderate = (targetId: string, status = 'removed') =>
		db.prepare(`INSERT INTO ContentModeration (target_id, status, reason, updated_at) VALUES (?, ?, 'test', '2026-01-01')`).run(targetId, status)

	async function request(path: string, options: { method?: string; token?: string } = {}) {
		const ctx = createMockExecutionContext()
		const response = await worker.app.fetch(new Request(`https://api.smol.xyz${path}`, {
			method: options.method ?? 'GET',
			headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
		}), env, ctx.ctx)
		await ctx.flush()
		return response
	}

	async function nativeToken(address: string, sid: string) {
		const now = new Date()
		const exp = new Date(now.getTime() + 3600_000)
		db.prepare(`INSERT INTO NativeSessions (sid, address, key_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
			.run(sid, address, `key-${sid}`, `user_${sid}`, now.toISOString(), exp.toISOString())
		return sign({ sub: address, sid, aud: NATIVE_AUDIENCE, iss: NATIVE_ISSUER, exp: Math.floor(exp.getTime() / 1000) }, NATIVE_JWT_SECRET, 'HS256')
	}

	const plan = (sql: string, ...args: unknown[]) =>
		(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as Array<{ detail: string }>).map(({ detail }) => detail).join('\n')

	return { db, env, stats, smol, moderate, request, nativeToken, plan }
}

test('lexicalPrefixRange builds the exclusive code point successor and refuses NUL or lone surrogates', () => {
	const { lexicalPrefixRange } = search
	assert.deepEqual(lexicalPrefixRange('ab'), { upper: 'ac' })
	assert.deepEqual(lexicalPrefixRange('a%'), { upper: 'a&' })
	assert.deepEqual(lexicalPrefixRange('é'), { upper: 'ê' })
	assert.deepEqual(lexicalPrefixRange('a\u{10FFFF}'), { upper: 'b' })
	assert.deepEqual(lexicalPrefixRange('\u{10FFFF}\u{10FFFF}'), { upper: null })
	assert.deepEqual(lexicalPrefixRange('a퟿'), { upper: 'a' }, 'the successor skips the surrogate block')
	assert.deepEqual(lexicalPrefixRange('a\u{1F600}'), { upper: 'a\u{1F601}' })
	assert.equal(lexicalPrefixRange('a\0b'), null)
	assert.equal(lexicalPrefixRange('a\uD800'), null)
})

test('findLexicalTitleMatches uses idx_smols_public_title_lower and matches what LIKE matched', async () => {
	const h = harness()
	const titles = ['Moon', 'moonlight', 'MOON river', 'Mo%n', 'Mo_n', 'Mo\\n', 'Moo', 'moonz', 'Éclair', 'éclair', 'a\u{10FFFF}z', '\u{10FFFF}\u{10FFFF}x', 'n\0ul']
	titles.forEach((Title, n) => h.smol(id(n + 1), { Title, Created_At: `2026-01-${String(n + 1).padStart(2, '0')} 00:00:00` }))
	h.smol(id(90), { Title: 'moon private', Public: 0 })
	h.smol(id(91), { Title: 'moon removed' })
	h.moderate(id(91))
	h.smol(id(92), { Title: 'moon instrumental', Instrumental: 1, Created_At: '2026-02-01 00:00:00' })
	h.smol(id(93), { Title: 'moon blocked', Address: OWNER })
	h.db.prepare(`INSERT INTO BlockedUsers (blocker_address, blocked_address, created_at) VALUES (?, ?, '2026-01-01')`).run(CREATOR, OWNER)
	h.db.exec('ANALYZE')

	const run = async (query: string, options: { viewer?: string; instrumental?: boolean } = {}) =>
		(await search.findLexicalTitleMatches(h.env, query, options)).map(({ Id, exact }) => {
			const title = (h.db.prepare('SELECT Title FROM Smols WHERE Id = ?').get(Id) as { Title: string }).Title
			return exact ? `=${title}` : title
		})

	assert.deepEqual(await run('Moon'), ['=Moon', 'moon instrumental', 'moonz', 'MOON river', 'moonlight', 'moon blocked'], 'exact first, then newest; ASCII case folded')
	assert.deepEqual(await run('moon', { viewer: CREATOR, instrumental: true }), ['moon instrumental'], 'viewer block and instrumental bindings stay in order')
	assert.deepEqual(await run('moon', { viewer: CREATOR, instrumental: false }), ['=Moon', 'moonz', 'MOON river', 'moonlight'])
	assert.deepEqual(await run('mo%'), ['Mo%n'], '% is literal')
	assert.deepEqual(await run('mo_'), ['Mo_n'], '_ is literal')
	assert.deepEqual(await run('mo\\'), ['Mo\\n'], 'backslash is literal')
	assert.deepEqual(await run('éc'), ['éclair'], 'non-ASCII is not case folded, matching SQLite LOWER')
	assert.deepEqual(await run('Éc'), ['Éclair'])
	assert.deepEqual(await run('a\u{10FFFF}'), ['a\u{10FFFF}z'])
	assert.deepEqual(await run('\u{10FFFF}\u{10FFFF}'), ['\u{10FFFF}\u{10FFFF}x'], 'no upper bound when the prefix is all U+10FFFF')
	assert.deepEqual(await run('n\0u'), ['n\0ul'], 'a NUL query keeps the LIKE predicate')
	assert.deepEqual(await run('m'), [], 'one-character queries are skipped')

	const sql = h.stats.statements.find((statement) => statement.includes('LOWER(Title) >= ?'))!
	const detail = h.plan(sql, 'moon', 'moon', 'moop', 10)
	assert.match(detail, /USING INDEX idx_smols_public_title_lower \(<expr>>\? AND <expr><\?\)/)
})

test('readMintFacts is one batch on idx_smols_minted_prefix, omits moderated songs, and still sees moderated mint holders', async () => {
	const h = harness()
	const prefix = 'abcdefabcdef'
	const fresh = `${prefix}${'1'.repeat(52)}`
	const tokenHolder = `${prefix}${'2'.repeat(52)}`
	const ammHolder = `${'f'.repeat(12)}${'3'.repeat(52)}`
	const legacy = `${'f'.repeat(12)}\u{10FFFF}`
	const removed = id('5')
	h.smol(fresh)
	h.smol(tokenHolder, { Mint_Token: 'CTOKEN' })
	h.smol(ammHolder, { Mint_Amm: 'CAMM' })
	h.smol(legacy, { Mint_Token: 'CLEGACY' })
	h.smol(removed)
	h.moderate(tokenHolder)
	h.moderate(removed)
	h.db.exec('ANALYZE')

	assert.deepEqual(await mintEligibility.readMintFacts(h.env, []), { rows: new Map(), mintedByPrefix: new Map() })
	assert.equal(h.stats.statements.length, 0, 'no ids, no query')

	const facts = await mintEligibility.readMintFacts(h.env, [fresh, ammHolder, removed, fresh])
	assert.equal(h.stats.statements.length, 2, 'both reads in one batch')
	assert.deepEqual([...facts.rows.keys()].sort(), [ammHolder, fresh].sort(), 'the moderated song is omitted')
	assert.deepEqual(facts.mintedByPrefix.get(prefix), [tokenHolder], 'a moderated minted song still holds its prefix')
	assert.deepEqual(facts.mintedByPrefix.get('f'.repeat(12))!.sort(), [ammHolder, legacy].sort(), 'Mint_Amm-only and non-hex holders count')
	assert.throws(() => mintEligibility.assertMintVisible([removed], facts), (error: { code?: string }) => error.code === 'not_found')
	assert.throws(() => mintEligibility.assertMintEligible([fresh], facts), (error: { code?: string; ids?: string[] }) =>
		error.code === 'prefix_minted' && error.ids?.[0] === tokenHolder)

	const prefixSql = h.stats.statements.find((statement) => statement.includes('substr(Id, 1, 12) IN'))!
	assert.match(h.plan(prefixSql, JSON.stringify([prefix])), /SEARCH Smols USING INDEX idx_smols_minted_prefix \(<expr>=\?\)/)
})

test('readChainTarget hides moderated mixtapes and drops moderated tracks, including an owner\'s explicit track ids', async () => {
	const h = harness()
	const [a, b, c] = [id('a1'), id('a2'), id('a3')]
	h.smol(a, { Address: OWNER })
	h.smol(b, { Address: OWNER })
	h.smol(c, { Address: OWNER, Public: 0 })
	h.moderate(b)
	h.db.prepare(`INSERT INTO Mixtapes (Id, Title, Desc, Smols, "Address") VALUES ('mixlive', 'Live', '', ?, ?), ('mixgone', 'Gone', '', ?, ?)`)
		.run(`${a},${b},${c}`, OWNER, `${a},${c}`, OWNER)
	h.moderate('mixgone')

	const live = await chainTarget.readChainTarget(h.env, { mixtapeId: 'mixlive' }, OWNER)
	assert.deepEqual(live.tracks.map(({ Id }) => Id), [a], 'moderated and private songs are not targets')
	assert.equal(live.incompleteMembership, true)

	await assert.rejects(chainTarget.readChainTarget(h.env, { mixtapeId: 'mixgone' }, OWNER), (error: { status?: number }) => error.status === 404)
	await assert.rejects(chainTarget.readChainTarget(h.env, { mixtapeId: 'mixgone' }, CREATOR), (error: { status?: number }) => error.status === 404)

	const explicit = await chainTarget.readChainTarget(h.env, { trackIds: [a, b, c] }, OWNER)
	assert.deepEqual(explicit.tracks.map(({ Id }) => Id), [a, c], 'the owner still sees a private song, never a moderated one')
	const stranger = await chainTarget.readChainTarget(h.env, { trackIds: [a, b, c] }, CREATOR)
	assert.deepEqual(stranger.tracks.map(({ Id }) => Id), [a])
})

test('GET /:id reads moderation, row, block and like in one batch and keeps profile reads best-effort', async () => {
	const h = harness()
	const liked = id('b1')
	h.smol(liked)
	h.db.prepare(`INSERT INTO Users (Username, "Address") VALUES ('creator', ?)`).run(CREATOR)
	h.db.prepare(`INSERT INTO Likes (Id, "Address", Liked_At) VALUES (?, ?, CURRENT_TIMESTAMP)`).run(liked, OWNER)
	const web = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })

	const ok = await h.request(`/${liked}?no_view=1`, { token: web })
	assert.equal(ok.status, 200)
	const body = await ok.json() as { liked?: boolean; d1?: { Username?: string } }
	assert.equal(body.liked, true)
	assert.equal(body.d1?.Username, 'creator')
	assert.equal((await (await h.request(`/${liked}?no_view=1`)).json() as { liked?: boolean }).liked, false)

	h.moderate(id('b2'))
	assert.equal((await h.request(`/${id('b2')}?no_view=1`, { token: web })).status, 404, 'a tombstone with no row is a 404')

	const native = await h.nativeToken(OWNER, 'sid-block')
	assert.equal((await h.request(`/v1/ios/smols/${liked}?no_view=1`, { token: native })).status, 200)
	h.db.prepare(`INSERT INTO BlockedUsers (blocker_address, blocked_address, created_at) VALUES (?, ?, '2026-01-01')`).run(OWNER, CREATOR)
	assert.equal((await h.request(`/v1/ios/smols/${liked}?no_view=1`, { token: native })).status, 404, 'a blocked creator is hidden')
	assert.equal((await h.request(`/${liked}?no_view=1`, { token: web })).status, 200, 'web viewers have no block list')

	h.db.exec('DROP TABLE Users')
	h.db.exec('DROP TABLE AccountStatus')
	const degraded = await h.request(`/${liked}?no_view=1`)
	assert.equal(degraded.status, 200, 'a failed profile read never fails the detail')
	assert.equal((await degraded.json() as { d1?: { Username?: string | null } }).d1?.Username ?? null, null)
})

test('PUT /likes/:id toggles atomically and only likes visible songs', async () => {
	const h = harness()
	const song = id('c1')
	h.smol(song)
	const web = await createAuthToken(OWNER, SECRET, 'tester', { db: h.db })
	const likes = () => (h.db.prepare(`SELECT count(*) AS n FROM Likes WHERE Id = ? AND "Address" = ?`).get(song, OWNER) as { n: number }).n
	const put = (smolId: string, token = web) => h.request(`/likes/${smolId}`, { method: 'PUT', token })

	assert.equal((await put(song)).status, 204)
	assert.equal(likes(), 1)
	assert.equal((await put(song)).status, 204)
	assert.equal(likes(), 0)

	const [first, second] = await Promise.all([put(song), put(song)])
	assert.deepEqual([first.status, second.status], [204, 204])
	assert.equal(likes(), 0, 'two toggles cancel out instead of collapsing into one like')

	assert.equal((await put(song)).status, 204)
	h.moderate(song)
	assert.equal((await put(song)).status, 204, 'unliking a hidden song still works')
	assert.equal(likes(), 0)
	assert.equal((await put(song)).status, 404, 'a moderated song cannot be liked')
	assert.equal(likes(), 0)
	assert.equal((await put(id('c9'))).status, 404, 'a missing song cannot be liked')
	assert.equal((await h.request(`/likes/${song}`, { method: 'PUT' })).status, 401)
})

test('runAccountDeletionCleanup reports the claimed page and the cron drain stops on a short page, the round cap, or the time budget', async () => {
	const h = harness()
	const due = new Date(Date.now() - 1000).toISOString()
	const insert = h.db.prepare(`INSERT INTO AccountDeletionCleanup (receipt_id, kind, target_id, data, next_attempt_at) VALUES ('receipt', 'mixtape', ?, '{}', ?)`)
	h.db.prepare(`INSERT INTO AccountDeletionReceipts (id, deleted_at) VALUES ('receipt', '2026-01-01T00:00:00.000Z')`).run()
	const pending = () => (h.db.prepare(`SELECT count(*) AS n FROM AccountDeletionCleanup`).get() as { n: number }).n
	for (let n = 0; n < 45; n++) insert.run(`mix-${n}`, due)

	assert.equal(await accountDeletion.runAccountDeletionCleanup(h.env, undefined, Date.now()), accountDeletion.ACCOUNT_DELETION_CLEANUP_PAGE)
	assert.equal(pending(), 25, 'a finished page deletes its jobs')

	let rounds = 0
	const counted = { ...h.env, SMOL_D1: new Proxy(h.env.SMOL_D1, {
		get(target, key, receiver) {
			if (key !== 'prepare') return Reflect.get(target, key, receiver)
			return (sql: string) => {
				if (sql.includes('UPDATE AccountDeletionCleanup SET next_attempt_at = ?1')) rounds++
				return target.prepare(sql)
			}
		},
	}) } as Env

	await accountDeletion.drainAccountDeletionCleanup(counted, { maxRounds: 3 })
	assert.equal(rounds, 2, '25 due jobs: one full page, then a short page ends the drain')

	assert.equal(pending(), 0)
	for (let n = 45; n < 150; n++) insert.run(`mix-${n}`, due)
	rounds = 0
	await accountDeletion.drainAccountDeletionCleanup(counted, { maxRounds: 3 })
	assert.equal(rounds, 3, 'the round cap bounds the drain')
	assert.equal(pending(), 45)

	rounds = 0
	let clock = Date.now()
	await accountDeletion.drainAccountDeletionCleanup(counted, { maxRounds: 3, budgetMs: 25_000, now: () => (clock += 15_000) })
	assert.equal(rounds, 1, 'an exhausted time budget starts no new page')
	assert.equal(pending(), 25)
})

test('0009 upgrades the 0008 objects to exactly the fresh schema and keeps the late-insert epoch trigger', () => {
	const objects = (db: DatabaseSync) => db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
	const fresh = new DatabaseSync(':memory:')
	fresh.exec(SCHEMA)

	const upgraded = new DatabaseSync(':memory:')
	upgraded.exec(SCHEMA)
	upgraded.exec(`
		DROP INDEX idx_smols_minted_prefix;
		DROP INDEX idx_smols_public_title_lower;
		CREATE INDEX idx_users_address ON Users("Address");
		CREATE INDEX idx_mixtapes_visibility_created ON Mixtapes(Visibility, Created_At DESC, Id DESC);
		CREATE INDEX idx_likes_address_id ON Likes("Address", Id);
		CREATE INDEX idx_smols_minted_created ON Smols(Created_At DESC, Id DESC) WHERE Mint_Token IS NOT NULL;
		DROP TRIGGER trg_mixtape_epoch_smol_insert;
		CREATE TRIGGER trg_mixtape_epoch_smol_insert AFTER INSERT ON Smols
		WHEN NEW.Public = 1 AND EXISTS (SELECT 1 FROM Mixtapes WHERE instr(',' || replace(Smols, ' ', '') || ',', ',' || NEW.Id || ',') > 0)
		BEGIN UPDATE MixtapeState SET Epoch = Epoch + 1 WHERE Id = 1; END;
	`)
	upgraded.exec(MIGRATION_0009)
	upgraded.exec(MIGRATION_0009)
	assert.deepEqual(objects(upgraded), objects(fresh), '0009 is idempotent and lands on schema.sql')
	assert.ok((upgraded.prepare(`SELECT count(*) AS n FROM sqlite_stat1`).get() as { n: number }).n > 0, '0009 refreshes planner statistics')

	const epoch = () => (upgraded.prepare('SELECT Epoch FROM MixtapeState WHERE Id = 1').get() as { Epoch: number }).Epoch
	const late = id('d1')
	upgraded.prepare(`INSERT INTO Mixtapes (Id, Title, Desc, Smols, "Address") VALUES ('mixlate', 'Late', '', ?, ?)`).run(` ${late} , ${id('d2')}`, OWNER)
	const before = epoch()
	upgraded.prepare(`INSERT INTO Smols (Id, Title, Song_1, "Address", Public) VALUES (?, 'late', 's', ?, 0)`).run(id('d2'), CREATOR)
	assert.equal(epoch(), before, 'a private late insert leaves the cache epoch alone')
	upgraded.prepare(`INSERT INTO Smols (Id, Title, Song_1, "Address", Public) VALUES (?, 'late', 's', ?, 1)`).run(late, CREATOR)
	assert.equal(epoch(), before + 1, 'a public late insert of an edge-padded CSV member bumps the epoch')
	upgraded.prepare(`INSERT INTO Smols (Id, Title, Song_1, "Address", Public) VALUES (?, 'other', 's', ?, 1)`).run(id('d3'), CREATOR)
	assert.equal(epoch(), before + 1, 'a non-member insert leaves the cache epoch alone')
})
