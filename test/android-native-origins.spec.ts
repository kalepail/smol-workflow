import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Address, StrKey, xdr } from '@stellar/stellar-sdk/base'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { app } from '../src/index'
import { parseAndroidOrigins } from '../src/utils/android-origins'
import { contractDataKey, storageKey, type LedgerPage } from '../src/utils/chain'
import { createMockExecutionContext, createSqliteD1 } from './helpers/harness'
import { createPasskeyFixture } from './helpers/passkeys'

vi.mock('cloudflare:workers', () => ({ env: {}, DurableObject: class {}, WorkflowEntrypoint: class {} }))
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class extends Error {} }))
afterEach(() => vi.restoreAllMocks())

const https = 'https://smol.xyz'
// Public Apple WebAuthn Root CA vector plus synthetic digests for a second pin and an unknown signer.
const firstHash = 'CRXdXAeijbVJ0fZ3u1p11L--lWGnc0JDJ3YungL5uyk'
const secondHash = Buffer.alloc(32, 2).toString('base64url')
const firstAndroid = `android:apk-key-hash:${firstHash}`
const secondAndroid = `android:apk-key-hash:${secondHash}`
const unknownAndroid = `android:apk-key-hash:${Buffer.alloc(32, 3).toString('base64url')}`
const configuredHashes = `${firstHash},${secondHash}`
const schema = readFileSync('schema.sql', 'utf8')
const username = 'Pixel'

type Passkey = ReturnType<typeof createPasskeyFixture>
type AccountSource = 'stored' | 'passkey-kit' | 'smart-account-kit'
type Challenge = { challenge: string; challengeId: string; rpId: string }

async function expectStatus(response: Response, status: number) {
	expect(response.status, await response.clone().text()).toBe(status)
}

function setup(hashes = configuredHashes) {
	const db = new DatabaseSync(':memory:')
	onTestFinished(() => db.close())
	db.exec(schema)
	const { d1 } = createSqliteD1(db)
	const entries: LedgerPage['entries'] = []
	const env = {
		SMOL_D1: d1, ANDROID_APK_KEY_HASHES: hashes, AUTH_CHALLENGE_LIMITER: { limit: async () => ({ success: true }) },
		SECRET: 'web-fixture-key', NATIVE_JWT_SECRET: 'native-fixture-key',
		KALE_WORKER: { readEntries: async ({ keys }: { keys: string[] }) => ({
			latestLedger: 1000, archiveAware: true, entries: entries.filter((entry) => keys.includes(entry.key)),
		}) },
	} as unknown as Env

	async function request(path: string, method = 'GET', body?: unknown, token?: string) {
		const context = createMockExecutionContext()
		const response = await app.request(`https://api.smol.xyz${path}`, {
			method, body: body === undefined ? undefined : JSON.stringify(body),
			headers: { Origin: https, 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
		}, env, context.ctx)
		await context.flush()
		return response
	}

	async function challenge(purpose: string, token?: string, prefix = '/v1/ios'): Promise<Challenge> {
		const response = await request(`${prefix}/auth/challenge`, 'POST', { purpose }, token)
		await expectStatus(response, 200)
		return response.json()
	}

	const exchange = (type: 'signup' | 'signin', { challengeId }: Challenge, response: unknown) =>
		request('/v1/ios/auth/exchange', 'POST', { type, challengeId, response, username })
	const remove = (token: string, { challengeId }: Challenge, response: unknown) =>
		request('/v1/ios/account', 'DELETE', { challengeId, response }, token)
	return { db, entries, request, challenge, exchange, remove }
}

function ledgerEntry(key: xdr.LedgerKey, val: xdr.ScVal): LedgerPage['entries'][number] {
	const data = key.contractData()
	return {
		key: key.toXDR('base64'),
		xdr: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
			ext: new xdr.ExtensionPoint(0), contract: data.contract(), key: data.key(), durability: data.durability(), val,
		})).toXDR('base64'),
		lastModifiedLedgerSeq: 995, liveUntilLedgerSeq: 0,
	}
}

function seedAccount(h: ReturnType<typeof setup>, passkey: Passkey, source: AccountSource) {
	const { address: derivedAddress, credentialId, keyId, publicPoint, cosePublicKey } = passkey
	const address = source === 'smart-account-kit' ? StrKey.encodeContract(publicPoint.subarray(1, 33)) : derivedAddress
	h.db.prepare('INSERT INTO Users (Address, Username, Key_Id, Passkey_Public_Key) VALUES (?, ?, ?, ?)')
		.run(address, username, source === 'passkey-kit' ? null : keyId, source === 'stored' ? cosePublicKey.toString('base64url') : null)
	if (source === 'passkey-kit') {
		const key = contractDataKey(address, storageKey('Secp256r1', xdr.ScVal.scvBytes(credentialId)))
		h.entries.push(ledgerEntry(key, xdr.ScVal.scvVec([xdr.ScVal.scvVoid(), xdr.ScVal.scvBytes(publicPoint)])))
	} else if (source === 'smart-account-kit') {
		const ruleId = xdr.ScVal.scvU32(1)
		const ids = contractDataKey(address, storageKey('Ids', storageKey('Default')))
		const signers = contractDataKey(address, storageKey('Signers', ruleId))
		const signer = storageKey('External', new Address(address).toScVal(), xdr.ScVal.scvBytes(Buffer.concat([publicPoint, credentialId])))
		h.entries.push(ledgerEntry(ids, xdr.ScVal.scvVec([ruleId])), ledgerEntry(signers, xdr.ScVal.scvVec([signer])))
	}
	return { address, keyId, username }
}

const originCases = [
	{ label: 'first Android pin', origin: firstAndroid, hashes: configuredHashes },
	{ label: 'second Android pin', origin: secondAndroid, hashes: configuredHashes },
	{ label: 'HTTPS with Android pins', origin: https, hashes: configuredHashes },
	{ label: 'HTTPS with empty config', origin: https, hashes: '' },
]

test('parses canonical hashes in order and normalizes whitespace and duplicate entries', () => {
	expect(parseAndroidOrigins(` ${firstHash}, ${secondHash} , ${firstHash}\n`)).toEqual([firstAndroid, secondAndroid])
	for (const empty of ['', ' \t\n', undefined]) expect(parseAndroidOrigins(empty)).toEqual([])
})

test.each([
	'*', firstAndroid, `${firstHash}=`, firstHash.replace('-', '+'), firstHash.replace('-', '/'),
	`${firstHash.slice(0, -1)}l`, Buffer.alloc(31).toString('base64url'), Buffer.alloc(33).toString('base64url'),
	`${firstHash},`, `,${firstHash}`, `${firstHash}, ,${secondHash}`, `${firstHash},bad`,
])('rejects malformed Android hash config %s', (value) => {
	expect(() => parseAndroidOrigins(value)).toThrow('ANDROID_APK_KEY_HASHES')
})

test.each(originCases)('native signup verifies $label and consumes its own challenge once', async ({ origin, hashes }) => {
	const h = setup(hashes)
	const key = createPasskeyFixture()
	const wrongPurpose = await h.challenge('signin')
	await expectStatus(await h.exchange('signup', wrongPurpose, key.registration(wrongPurpose.challenge, { origin })), 400)
	const signup = await h.challenge('signup')
	expect(signup.rpId).toBe('smol.xyz')
	const response = key.registration(signup.challenge, { origin })
	await expectStatus(await h.exchange('signup', signup, response), 200)
	await expectStatus(await h.exchange('signup', signup, response), 400)
	expect(h.db.prepare('SELECT Address, Key_Id, Passkey_Public_Key FROM Users').get()).toEqual({
		Address: key.address, Key_Id: key.keyId, Passkey_Public_Key: key.cosePublicKey.toString('base64url'),
	})
})

test('native signup rejects an unknown or altered origin, a wrong RP and missing UV', async () => {
	const h = setup()
	const key = createPasskeyFixture()
	const signup = await h.challenge('signup')
	const wrongOrigins = [unknownAndroid, `${firstAndroid}=`, firstAndroid.toLowerCase(), `${https}/`, 'https://api.smol.xyz']
	for (const options of [
		...wrongOrigins.map((origin) => ({ origin })),
		{ origin: firstAndroid, rpId: 'noot.smol.xyz' },
		{ origin: firstAndroid, userVerified: false },
	]) {
		await expectStatus(await h.exchange('signup', signup, key.registration(signup.challenge, options)), 400)
	}
	expect(h.db.prepare('SELECT COUNT(*) AS n FROM Users').get()?.n).toBe(0)
	expect(h.db.prepare('SELECT consumed_at FROM AuthChallenges WHERE id = ?').get(signup.challengeId)?.consumed_at).toBeNull()
})

test.each(['', `${firstHash},bad`])('empty or malformed runtime config accepts only HTTPS (%j)', async (hashes) => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const h = setup(hashes)
	const key = createPasskeyFixture()
	const signup = await h.challenge('signup')
	await expectStatus(await h.exchange('signup', signup, key.registration(signup.challenge, { origin: firstAndroid })), 400)
	await expectStatus(await h.exchange('signup', signup, key.registration(signup.challenge)), 200)
	if (hashes) expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('ANDROID_APK_KEY_HASHES') }))
	else expect(log).not.toHaveBeenCalled()
})

const sources: AccountSource[] = ['stored', 'passkey-kit', 'smart-account-kit']
test.each(sources.flatMap((source) => originCases.map((entry) => ({ source, ...entry }))))(
	'native $source sign-in and deletion with $label retain the account and credential binding',
	async ({ source, origin, hashes }) => {
		const h = setup(hashes)
		const key = createPasskeyFixture()
		const account = seedAccount(h, key, source)
		const signin = await h.challenge('signin')
		const submitSignin = (options: Parameters<Passkey['assertion']>[1]) =>
			h.exchange('signin', signin, key.assertion(signin.challenge, { origin, ...options }))
		const invalidAssertions = [{ origin: unknownAndroid }, { rpId: 'noot.smol.xyz' }, { userVerified: false }]
		for (const options of invalidAssertions) await expectStatus(await submitSignin(options), 400)
		const session = await submitSignin({})
		await expectStatus(session, 200)
		const { token, user } = await session.json() as { token: string; user: unknown }
		expect(user).toEqual(account)

		const otherKey = createPasskeyFixture()
		seedAccount(h, otherKey, 'stored')
		const otherSignin = await h.challenge('signin')
		const otherSession = await h.exchange('signin', otherSignin, otherKey.assertion(otherSignin.challenge, { origin }))
		await expectStatus(otherSession, 200)
		const { token: otherToken } = await otherSession.json() as { token: string }
		const deletion = await h.challenge('delete-account', token)
		const proof = key.assertion(deletion.challenge, { origin })
		await expectStatus(await h.remove(otherToken, deletion, proof), 400)
		await expectStatus(await h.remove(token, deletion, otherKey.assertion(deletion.challenge, { origin })), 400)
		for (const options of invalidAssertions) {
			await expectStatus(await h.remove(token, deletion, key.assertion(deletion.challenge, { origin, ...options })), 400)
		}
		const deleted = await h.remove(token, deletion, proof)
		await expectStatus(deleted, 200)
		expect(await deleted.json()).toMatchObject({ receiptId: deletion.challengeId, status: 'deleted' })
		await expectStatus(await h.request('/v1/ios/session', 'GET', undefined, token), 401)
		await expectStatus(await h.request('/v1/ios/session', 'GET', undefined, otherToken), 200)
	},
)

test.each(sources)('web %s login rejects the approved Android origin and accepts HTTPS for the same credential', async (source) => {
	const h = setup()
	const key = createPasskeyFixture()
	const { address: contractId, keyId } = seedAccount(h, key, source)
	const { challenge, challengeId } = await h.challenge('signin', undefined, '')
	const login = (origin: string) => h.request('/login', 'POST', {
		type: 'connect', contractId, keyId, challengeId, response: key.assertion(challenge, { origin }),
		protocol: source === 'stored' ? undefined : source,
	})
	await expectStatus(await login(firstAndroid), 400)
	await expectStatus(await login(https), 200)
})

test('GET /v1/ios/config adds Android requirements alongside the iOS fields', async () => {
	const h = setup('')
	const response = await h.request('/v1/ios/config')
	await expectStatus(response, 200)
	expect(await response.json()).toEqual({
		minIosVersion: '26.1', minAppVersion: '1.0.0', android: { minSdk: 31, minAppVersion: '1.0.0' },
		providers: ['aisonggenerator', 'elevenlabs'],
		legal: { termsUrl: 'https://smol.xyz/terms', privacyUrl: 'https://smol.xyz/privacy', supportEmail: 'support@smol.xyz' },
	})
	await expectStatus(await h.request('/v1/mobile/config'), 404)
})
