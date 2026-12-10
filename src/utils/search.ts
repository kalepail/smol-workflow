import { catalogFilter } from './moderation'
import { USERNAME_COLUMN_SQL } from './username'
import { createHash } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { buildCursorWhereClause, paginate, type PaginationResponse } from './pagination'

export const SEARCH_INDEX_VERSION = 'v2'

const EMBEDDING_MODEL = '@cf/baai/bge-m3'
// Replaces @cf/meta/llama-3.2-3b-instruct, which Workers AI deprecated on 2026-11-20.
export const TAG_EXTRACTION_MODEL = '@cf/google/gemma-4-26b-a4b-it'
const SEARCH_TOP_K = 100
export const SEARCH_RRF_K = 60
const SEARCH_MAX_LIMIT = 20
const SEARCH_MAX_QUERY_LENGTH = 300
const SEARCH_HYDRATION_BATCH = 40
const SEARCH_FINALIZE_DELAY_SECONDS = 8
const SEARCH_FINALIZE_MAX_DELAY_SECONDS = 90
const SEARCH_FINALIZE_MAX_ATTEMPTS = 12
const SEARCH_FINALIZE_QUEUED_RETRY_LIMIT = 3
const SEARCH_PENDING_STALE_MS = 30 * 60 * 1000
const SEARCH_BACKFILL_UPSERT_BATCH_SIZE = 12
const SEARCH_DLQ_CRON_REPLAY_LIMIT = 10
const SEARCH_LEXICAL_TITLE_LIMIT = 10
const SEARCH_LEXICAL_EXACT_BOOST = 0.03
const SEARCH_LEXICAL_PREFIX_BOOST = 0.015
const MAX_LYRICS_CHARS = 5000
const MAX_TAG_EXTRACTION_LYRICS_CHARS = 3000

export const SEARCH_MODALITIES = ['style', 'title', 'lyrics', 'description'] as const

export const MODALITY_WEIGHTS = {
	style: 1,
	title: 0.7,
	lyrics: 0.5,
	description: 0.3,
} as const

const MODALITY_CODES: Record<SearchModality, string> = {
	style: 's',
	title: 't',
	lyrics: 'l',
	description: 'd',
}

export type SearchModality = typeof SEARCH_MODALITIES[number]

type StoredSmolRecord = WorkflowSteps

export type SmolIndexSource = {
	id: string
	title: string
	public: boolean
	instrumental: boolean
	prompt?: string
	description?: string
	lyrics?: AiSongGeneratorLyrics
}

export type ParsedSearchHints = {
	instrumental?: boolean
	lyricPresence?: SearchStoredMetadata['lyric_presence'][]
	brightness?: SearchStoredMetadata['brightness_level']
	energy?: SearchStoredMetadata['energy_level']
	modality?: SearchStoredMetadata['modality_guess']
	excludeModality?: SearchStoredMetadata['modality_guess']
}

type SearchTextFields = Record<SearchModality, string>

export type RankedCandidate = {
	smolId: string
	score: number
	modalityScores: Partial<Record<SearchModality, number>>
}

type SearchQueueDisposition =
	| { action: 'ack' }
	| { action: 'retry'; delaySeconds: number }
	| { action: 'dlq'; delaySeconds: number }

type SearchMutationProgress = {
	isProcessed: boolean
	mutationId?: string
	processedMutation?: string
	requestedAt?: number
	processedAt?: number
	vectorCount?: number
	dimensions?: number
}

type PreparedSearchUpsert = {
	source: SmolIndexSource
	sourceHash: string
	metadata: SearchStoredMetadata
	texts: SearchTextFields
	vectorIds: string[]
}

type BatchQueueSkipReason = 'current' | 'pending' | 'missing'

export type BatchQueueResult = {
	queuedIds: string[]
	skipped: Record<BatchQueueSkipReason, number>
}

type ReconcileSkipReason = 'current' | 'hidden' | 'pending' | 'missing' | 'no_state'

export type SearchReconcileResult = {
	readyIds: string[]
	requeuedIds: string[]
	skipped: Record<ReconcileSkipReason, number>
}

type SearchIndexDescribeSnapshot = {
	processedUpToMutation?: unknown
	processedUpToDatetime?: unknown
	vectorCount?: unknown
	dimensions?: unknown
}

export type SearchMetadataExtraction = Pick<
	SearchStoredMetadata,
	| 'style_primary'
	| 'mood_primary'
	| 'theme_primary'
	| 'lyric_presence'
	| 'brightness_level'
	| 'energy_level'
	| 'modality_guess'
>

type AiJsonGenerationOutput = {
	response?: string | Record<string, unknown>
}

type TagExtractionOutput = Ai_Cf_Google_Gemma_4_26B_A4B_It_Output & AiJsonGenerationOutput

// gemma-4 returns an OpenAI-style chat completion; older text-generation models
// returned `{ response }`. Accept both so a model swap cannot silently drop tags.
export function extractTextGenerationContent(response: unknown): string | Record<string, unknown> | undefined {
	if (!response || typeof response !== 'object') {
		return undefined
	}

	const output = response as TagExtractionOutput
	const content = output.choices?.[0]?.message?.content
	if (typeof content === 'string' && content.trim()) {
		return content
	}

	return output.response
}

type SmolSearchRow = {
	Id: string
	Address: string | null
	Username: string | null
	Title: string
	Song_1: string
	Mint_Token: string | null
	Mint_Amm: string | null
	Created_At: string
	Public: number
}

type SearchBackfillPageRow = {
	Id: string
	Created_At: string
}

type SearchBackfillCronStatus = 'idle' | 'waiting' | 'complete'

type SearchBackfillCronStats = {
	page_size: number
	queued: number
	ready: number
	requeued: number
	pending: number
	has_more: boolean
}

type SearchBackfillCronState = {
	version: string
	status: SearchBackfillCronStatus
	cursor?: string
	updated_at: string
	last_stats?: Partial<SearchBackfillCronStats>
}

export type SearchBackfillCronResult = {
	status: 'disabled' | SearchBackfillCronStatus
	cursor?: string
	updatedAt?: string
	pageSize: number
	queued: number
	ready: number
	requeued: number
	pending: number
	hasMore: boolean
}

export type SearchResultItem = {
	Id: string
	Address: string | null
	Username: string | null
	Title: string
	Song_1: string
	Mint_Token: string | null
	Mint_Amm: string | null
	Created_At: string
	Public: number
	score: number
	explanation: {
		matchedFields: SearchModality[]
		style?: string[]
		mood?: string
		theme?: string
	}
}

export type SearchResponse = {
	results: SearchResultItem[]
}

const ACK_QUEUE_MESSAGE: SearchQueueDisposition = { action: 'ack' }
const SEARCH_BACKFILL_CRON_STATE_KEY = '__internal:search-backfill:v2'
const SEARCH_BACKFILL_CRON_PAGE_LIMIT = 20
const SEARCH_BACKFILL_CRON_MAX_WAVES = 5

function logSearchEvent(event: string, details: Record<string, unknown>): void {
	console.log({
		event,
		search_version: SEARCH_INDEX_VERSION,
		...details,
	})
}

function nowIso(): string {
	return new Date().toISOString()
}

function parseEnvBoolean(value: unknown, fallback = false): boolean {
	if (typeof value !== 'string') {
		return fallback
	}

	const normalized = normalizeText(value).toLowerCase()
	if (normalized === 'true') {
		return true
	}

	if (normalized === 'false') {
		return false
	}

	return fallback
}

function toSearchBackfillCronResult(state: SearchBackfillCronState | null): SearchBackfillCronResult {
	// Tolerates the older state shape (stall history, nested reconcile stats) still stored in KV.
	const stats = (state?.last_stats ?? {}) as Partial<SearchBackfillCronStats> & { reconcile?: { ready?: number; requeued?: number; skipped?: { pending?: number } } }
	return {
		status: state?.status ?? 'idle',
		cursor: state?.cursor,
		updatedAt: state?.updated_at,
		pageSize: stats.page_size ?? 0,
		queued: stats.queued ?? 0,
		ready: stats.ready ?? stats.reconcile?.ready ?? 0,
		requeued: stats.requeued ?? stats.reconcile?.requeued ?? 0,
		pending: stats.pending ?? stats.reconcile?.skipped?.pending ?? 0,
		hasMore: stats.has_more ?? state?.status !== 'complete',
	}
}

const DISABLED_SEARCH_BACKFILL_CRON_RESULT: SearchBackfillCronResult = {
	status: 'disabled', pageSize: 0, queued: 0, ready: 0, requeued: 0, pending: 0, hasMore: false,
}

export function normalizeText(input: string | undefined | null): string {
	return (input ?? '')
		.replace(/\s+/g, ' ')
		.trim()
}

export function truncateText(input: string, maxChars: number): string {
	if (input.length <= maxChars) {
		return input
	}

	return `${input.slice(0, maxChars).trim()}…`
}

export function uniqueStrings(values: Array<string | undefined | null>): string[] {
	return [...new Set(values.map((value) => normalizeText(value)).filter(Boolean))]
}

function chunkArray<T>(values: T[], size: number): T[][] {
	if (size < 1) {
		throw new Error('chunkArray size must be positive')
	}

	const chunks: T[][] = []
	for (let index = 0; index < values.length; index += size) {
		chunks.push(values.slice(index, index + size))
	}
	return chunks
}

function buildSearchSourceHash(source: SmolIndexSource): string {
	return createHash('sha256')
		.update(JSON.stringify({
			id: source.id,
			title: normalizeText(source.title),
			public: source.public,
			instrumental: source.instrumental,
			prompt: normalizeText(source.prompt),
			description: normalizeText(source.description),
			lyrics_title: normalizeText(source.lyrics?.title),
			lyrics: normalizeText(source.lyrics?.lyrics),
			style: uniqueStrings(source.lyrics?.style ?? []),
		}))
		.digest('hex')
}

export function clampSearchLimit(limit: number | undefined): number {
	if (!limit || Number.isNaN(limit) || limit < 1) {
		return 10
	}

	return Math.min(limit, SEARCH_MAX_LIMIT)
}

function encodeVectorBaseId(smolId: string): string {
	const normalized = normalizeText(smolId)
	if (!normalized) {
		throw new Error('Cannot build a vector id for an empty smol id')
	}

	if (/^[0-9a-f]+$/i.test(normalized) && normalized.length % 2 === 0) {
		return Buffer.from(normalized, 'hex').toString('base64url')
	}

	return Buffer.from(normalized, 'utf8').toString('base64url')
}

function buildVectorId(smolId: string, modality: SearchModality): string {
	return `${encodeVectorBaseId(smolId)}:${MODALITY_CODES[modality]}`
}

function getVectorIdsForSmol(smolId: string): string[] {
	return SEARCH_MODALITIES.map((modality) => buildVectorId(smolId, modality))
}

function getSearchIndex(env: Env): Vectorize {
	return env.SMOL_SEARCH_INDEX
}

export function isSearchQueryableState(
	search: SearchState | undefined
): search is SearchState & { indexed_at: string } {
	return Boolean(
		search
		&& search.version === SEARCH_INDEX_VERSION
		&& search.status !== 'hidden'
		&& search.indexed_at
	)
}

function buildBaseSearchState(status: SearchStatus): SearchState {
	const timestamp = nowIso()

	return {
		status,
		version: SEARCH_INDEX_VERSION,
		queued_at: status === 'queued' ? timestamp : undefined,
		indexed_at: status === 'ready' ? timestamp : undefined,
	}
}

export function createQueuedSearchState(): SearchState {
	return buildBaseSearchState('queued')
}

export function createHiddenSearchState(): SearchState {
	return buildBaseSearchState('hidden')
}

async function getStoredSmolRecord(env: Env, smolId: string): Promise<StoredSmolRecord | null> {
	return await env.SMOL_KV.get(smolId, 'json') as StoredSmolRecord | null
}

async function putStoredSmolRecord(env: Env, smolId: string, record: StoredSmolRecord): Promise<void> {
	await env.SMOL_KV.put(smolId, JSON.stringify(record))
}

async function getSearchBackfillCronState(env: Env): Promise<SearchBackfillCronState | null> {
	const state = await env.SMOL_KV.get(SEARCH_BACKFILL_CRON_STATE_KEY, 'json') as SearchBackfillCronState | null
	return state?.version === SEARCH_INDEX_VERSION ? state : null
}

export async function getSearchBackfillCronStatus(env: Env): Promise<SearchBackfillCronResult> {
	if (!parseEnvBoolean(env.SEARCH_BACKFILL_CRON_ENABLED, false)) {
		return DISABLED_SEARCH_BACKFILL_CRON_RESULT
	}
	return toSearchBackfillCronResult(await getSearchBackfillCronState(env))
}

async function updateStoredSmolRecord(
	env: Env,
	smolId: string,
	mutator: (record: StoredSmolRecord) => StoredSmolRecord | void
): Promise<StoredSmolRecord | null> {
	const record = await getStoredSmolRecord(env, smolId)
	if (!record) {
		return null
	}

	const updated = mutator(record) ?? record
	await putStoredSmolRecord(env, smolId, updated)
	return updated
}

async function setSearchState(
	env: Env,
	smolId: string,
	mutate: (search: SearchState | undefined) => SearchState
): Promise<StoredSmolRecord | null> {
	return await updateStoredSmolRecord(env, smolId, (record) => {
		record.search = mutate(record.search)
		return record
	})
}

export function guessEnergy(text: string): SearchStoredMetadata['energy_level'] {
	const haystack = text.toLowerCase()

	if (/(upbeat|energetic|dance|fast|anthem|punk|hyper|club)/.test(haystack)) {
		return 'high'
	}

	if (/(slow|ambient|mellow|chill|soft|gentle|acoustic)/.test(haystack)) {
		return 'low'
	}

	return 'mid'
}

export function guessBrightness(text: string): SearchStoredMetadata['brightness_level'] {
	const haystack = text.toLowerCase()

	if (/(bright|sunny|warm|joy|happy|colorful|hopeful|glow)/.test(haystack)) {
		return 'bright'
	}

	if (/(dark|gloom|lonely|sad|cold|night|moody|shadow)/.test(haystack)) {
		return 'dark'
	}

	return 'neutral'
}

export function guessModality(text: string): SearchStoredMetadata['modality_guess'] {
	const haystack = text.toLowerCase()

	if (/\bminor\b/.test(haystack)) {
		return 'minor'
	}

	if (/\bmajor\b/.test(haystack)) {
		return 'major'
	}

	return 'unknown'
}

export function guessMood(text: string): string {
	const haystack = text.toLowerCase()

	if (/(lonely|heartbreak|grief|sad|sorrow|loss)/.test(haystack)) {
		return 'melancholic'
	}

	if (/(joy|happy|euphoric|celebrate|bright|fun)/.test(haystack)) {
		return 'uplifting'
	}

	if (/(rage|angry|defiant|rebellious)/.test(haystack)) {
		return 'defiant'
	}

	if (/(dream|calm|float|gentle|peaceful)/.test(haystack)) {
		return 'dreamy'
	}

	return 'cinematic'
}

export function guessTheme(text: string): string {
	const haystack = text.toLowerCase()

	if (/(love|heart|romance|kiss)/.test(haystack)) {
		return 'love'
	}

	if (/(lonely|alone|isolation|empty)/.test(haystack)) {
		return 'loneliness'
	}

	if (/(night|city|street|neon)/.test(haystack)) {
		return 'nightlife'
	}

	if (/(dream|memory|nostalgia|yesterday)/.test(haystack)) {
		return 'nostalgia'
	}

	if (/(fight|rise|power|survive)/.test(haystack)) {
		return 'resilience'
	}

	return 'storytelling'
}

export function buildFallbackMetadata(source: SmolIndexSource): SearchStoredMetadata {
	const styleTags = uniqueStrings(source.lyrics?.style ?? [])
	const description = normalizeText(source.description)
	const lyrics = normalizeText(source.lyrics?.lyrics)
	const combined = [source.title, description, lyrics, ...styleTags].join(' ')

	return {
		style_primary: styleTags[0] ?? (source.instrumental ? 'instrumental' : 'vocal'),
		mood_primary: guessMood(combined),
		theme_primary: guessTheme(combined),
		lyric_presence: source.instrumental ? 'instrumental' : (lyrics.length > 800 ? 'lyric-heavy' : 'sparse'),
		brightness_level: guessBrightness(combined),
		energy_level: guessEnergy(combined),
		modality_guess: guessModality(combined),
		style_tags: styleTags,
		title: source.title,
	}
}

export function normalizeMetadataPhrase(value: unknown, fallback: string): string {
	if (typeof value !== 'string') {
		return fallback
	}

	const normalized = normalizeText(value).toLowerCase()
	return normalized || fallback
}

function buildMetadataEnumAliasMap<T extends string>(aliases: Record<T, readonly string[]>): Map<string, T> {
	const map = new Map<string, T>()
	for (const [canonical, values] of Object.entries(aliases) as Array<[T, readonly string[]]>) {
		map.set(canonical, canonical)
		for (const value of values) {
			map.set(value, canonical)
		}
	}
	return map
}

function normalizeMetadataEnumToken(value: string): string {
	return normalizeText(value)
		.toLowerCase()
		.replace(/[’']/g, '')
		.replace(/&/g, 'and')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

const LYRIC_PRESENCE_ALIASES = buildMetadataEnumAliasMap<SearchStoredMetadata['lyric_presence']>({
	instrumental: ['no-lyrics', 'no-vocals', 'no-vocal', 'wordless', 'purely-instrumental'],
	sparse: ['light-lyrics', 'minimal-lyrics', 'few-lyrics', 'some-lyrics', 'occasional-lyrics'],
	'lyric-heavy': ['lyric-heavy', 'lyrics-heavy', 'lyric-dense', 'vocal-heavy', 'vocal-forward', 'full-lyrics'],
})

const BRIGHTNESS_LEVEL_ALIASES = buildMetadataEnumAliasMap<SearchStoredMetadata['brightness_level']>({
	dark: ['dim', 'shadowy', 'moody'],
	neutral: ['medium', 'balanced', 'moderate', 'mid', 'midtone'],
	bright: ['vivid', 'sunny', 'glowing'],
})

const ENERGY_LEVEL_ALIASES = buildMetadataEnumAliasMap<SearchStoredMetadata['energy_level']>({
	low: ['calm', 'gentle', 'soft', 'laid-back'],
	mid: ['medium', 'moderate', 'balanced', 'steady'],
	high: ['energetic', 'intense', 'driving', 'aggressive', 'hard-hitting'],
})

const MODALITY_GUESS_ALIASES = buildMetadataEnumAliasMap<SearchStoredMetadata['modality_guess']>({
	minor: ['mostly-minor'],
	major: ['mostly-major'],
	mixed: ['ambiguous', 'both', 'major-minor', 'dual', 'bittersweet'],
	unknown: ['unclear', 'undetermined', 'atonal', 'n-a'],
})

export function normalizeMetadataEnum<T extends string>(
	value: unknown,
	allowed: readonly T[],
	fallback: T,
	aliases?: ReadonlyMap<string, T>
): T {
	if (typeof value !== 'string') {
		return fallback
	}

	const normalized = normalizeMetadataEnumToken(value)
	if (!normalized) {
		return fallback
	}

	const canonical = aliases?.get(normalized) ?? normalized
	return allowed.includes(canonical as T) ? canonical as T : fallback
}

function stripMarkdownCodeFence(value: string): string {
	const trimmed = value.trim()
	const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
	return match?.[1]?.trim() ?? trimmed
}

function extractJsonObjectSubstring(value: string): string | null {
	const start = value.indexOf('{')
	if (start < 0) {
		return null
	}

	let depth = 0
	let inString = false
	let escaping = false

	for (let index = start; index < value.length; index += 1) {
		const character = value[index]
		if (!character) {
			continue
		}

		if (inString) {
			if (escaping) {
				escaping = false
			} else if (character === '\\') {
				escaping = true
			} else if (character === '"') {
				inString = false
			}
			continue
		}

		if (character === '"') {
			inString = true
			continue
		}

		if (character === '{') {
			depth += 1
			continue
		}

		if (character !== '}') {
			continue
		}

		depth -= 1
		if (depth === 0) {
			return value.slice(start, index + 1)
		}
	}

	return null
}

export function tryParseJsonObject(value: string | Record<string, unknown> | undefined): Record<string, unknown> | null {
	if (!value) {
		return null
	}

	if (typeof value === 'string') {
		const trimmed = value.trim()
		const unfenced = stripMarkdownCodeFence(trimmed)
		const candidates = [...new Set([
			trimmed,
			unfenced,
			extractJsonObjectSubstring(unfenced) ?? undefined,
			extractJsonObjectSubstring(trimmed) ?? undefined,
		].filter((candidate): candidate is string => Boolean(candidate)))]

		for (const candidate of candidates) {
			try {
				const parsed = JSON.parse(candidate) as unknown
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					return parsed as Record<string, unknown>
				}
			} catch {
				continue
			}
		}

		return null
	}

	return Array.isArray(value) ? null : value
}

export function normalizeExtractedSearchMetadata(
	value: Record<string, unknown> | null,
	fallback: SearchStoredMetadata
): SearchMetadataExtraction | null {
	if (!value) {
		return null
	}

	return {
		style_primary: normalizeMetadataPhrase(value.style_primary, fallback.style_primary),
		mood_primary: normalizeMetadataPhrase(value.mood_primary, fallback.mood_primary),
		theme_primary: normalizeMetadataPhrase(value.theme_primary, fallback.theme_primary),
		lyric_presence: normalizeMetadataEnum(
			value.lyric_presence,
			['instrumental', 'sparse', 'lyric-heavy'],
			fallback.lyric_presence,
			LYRIC_PRESENCE_ALIASES
		),
		brightness_level: normalizeMetadataEnum(
			value.brightness_level,
			['dark', 'neutral', 'bright'],
			fallback.brightness_level,
			BRIGHTNESS_LEVEL_ALIASES
		),
		energy_level: normalizeMetadataEnum(
			value.energy_level,
			['low', 'mid', 'high'],
			fallback.energy_level,
			ENERGY_LEVEL_ALIASES
		),
		modality_guess: normalizeMetadataEnum(
			value.modality_guess,
			['minor', 'major', 'mixed', 'unknown'],
			fallback.modality_guess,
			MODALITY_GUESS_ALIASES
		),
	}
}

function normalizeMutationTrackerValue(value: unknown): string | undefined {
	if (typeof value === 'string') {
		const normalized = normalizeText(value)
		return normalized || undefined
	}

	if (typeof value === 'number' && Number.isFinite(value)) {
		return String(value)
	}

	return undefined
}

function normalizeMutationTimestamp(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value
	}

	if (typeof value === 'string') {
		const parsed = Date.parse(value)
		return Number.isNaN(parsed) ? undefined : parsed
	}

	return undefined
}

async function getSearchMutationProgress(env: Env, search: SearchState | undefined): Promise<SearchMutationProgress> {
	const info = await getSearchIndex(env).describe()
	return getSearchMutationProgressFromInfo(search, info)
}

function getSearchMutationProgressFromInfo(
	search: SearchState | undefined,
	info: SearchIndexDescribeSnapshot,
	options?: {
		allowTimestampFallback?: boolean
	}
): SearchMutationProgress {
	const mutationId = normalizeMutationTrackerValue(search?.mutation_id)
	if (!mutationId) {
		return {
			isProcessed: false,
		}
	}

	const processedMutation = normalizeMutationTrackerValue(info.processedUpToMutation)
	if (processedMutation === mutationId) {
		return {
			isProcessed: true,
				mutationId,
				processedMutation,
				requestedAt: normalizeMutationTimestamp(search?.mutation_requested_at ?? search?.queued_at),
				processedAt: normalizeMutationTimestamp(info.processedUpToDatetime),
				vectorCount: typeof info.vectorCount === 'number' ? info.vectorCount : undefined,
				dimensions: typeof info.dimensions === 'number' ? info.dimensions : undefined,
			}
	}

	const processedAt = normalizeMutationTimestamp(info.processedUpToDatetime)
	const requestedAt = normalizeMutationTimestamp(search?.mutation_requested_at ?? search?.queued_at)
	return {
		isProcessed: options?.allowTimestampFallback === true
			&& processedAt !== undefined
			&& requestedAt !== undefined
			&& processedAt >= requestedAt,
		mutationId,
			processedMutation,
			requestedAt,
			processedAt,
			vectorCount: typeof info.vectorCount === 'number' ? info.vectorCount : undefined,
			dimensions: typeof info.dimensions === 'number' ? info.dimensions : undefined,
		}
}

async function extractSearchMetadata(env: Env, source: SmolIndexSource): Promise<SearchStoredMetadata> {
	const fallback = buildFallbackMetadata(source)
	const content = [
		'Extract compact music-search metadata for a song object.',
		'Return JSON only with the keys:',
		'style_primary, mood_primary, theme_primary, lyric_presence, brightness_level, energy_level, modality_guess.',
		'Allowed lyric_presence: instrumental, sparse, lyric-heavy.',
		'Allowed brightness_level: dark, neutral, bright.',
		'Allowed energy_level: low, mid, high.',
		'Allowed modality_guess: minor, major, mixed, unknown.',
		'Keep style_primary, mood_primary, theme_primary as short lowercase phrases.',
		`Title: ${source.title}`,
		`Prompt: ${normalizeText(source.prompt) || 'n/a'}`,
		`Description: ${normalizeText(source.description) || 'n/a'}`,
		`Style tags: ${uniqueStrings(source.lyrics?.style ?? []).join(', ') || 'n/a'}`,
		`Lyrics: ${truncateText(normalizeText(source.lyrics?.lyrics), MAX_TAG_EXTRACTION_LYRICS_CHARS) || 'n/a'}`,
	].join('\n')

	const messages = [
		{
			role: 'system' as const,
			content: 'You output only valid JSON. No markdown, no prose, no code fences.',
		},
		{
			role: 'user' as const,
			content,
		},
	]

	const parseMetadataResponse = (response: TagExtractionOutput): SearchStoredMetadata | null => {
		const parsed = normalizeExtractedSearchMetadata(tryParseJsonObject(extractTextGenerationContent(response)), fallback)
		if (!parsed) {
			return null
		}

		return {
			...parsed,
			style_tags: fallback.style_tags,
			title: fallback.title,
		}
	}

	try {
		const response = await env.AI.run(TAG_EXTRACTION_MODEL, {
			messages,
			response_format: {
				type: 'json_object',
			},
			max_completion_tokens: 250,
			temperature: 0,
			// Thinking is on by default and would spend the token budget on reasoning,
			// leaving `content` empty (verified live: finish_reason "length").
			chat_template_kwargs: { enable_thinking: false },
		}) as TagExtractionOutput

		const parsed = parseMetadataResponse(response)
		if (parsed) {
			return parsed
		}

		const content = extractTextGenerationContent(response)
		logSearchEvent('search_metadata_parse_failed', {
			title: source.title,
			finishReason: response.choices?.[0]?.finish_reason ?? undefined,
			responsePreview: typeof content === 'string' ? truncateText(content, 200) : content,
		})
	} catch (error) {
		logSearchEvent('search_metadata_generation_failed', {
			title: source.title,
			error: error instanceof Error ? error.message : String(error),
		})
	}

	return fallback
}

function buildSearchTexts(source: SmolIndexSource, metadata: SearchStoredMetadata): SearchTextFields {
	const styleText = uniqueStrings([
		...(source.lyrics?.style ?? []),
		metadata.style_primary,
		metadata.mood_primary,
		metadata.theme_primary,
		metadata.brightness_level,
		metadata.energy_level,
		metadata.modality_guess,
	]).join(', ')

	return {
		style: styleText || (source.instrumental ? 'instrumental music' : source.title),
		title: normalizeText(source.title) || 'untitled song',
		lyrics: truncateText(normalizeText(source.lyrics?.lyrics), MAX_LYRICS_CHARS) || (source.instrumental ? 'instrumental music' : source.title),
		description: uniqueStrings([
			source.prompt,
			source.description,
			metadata.mood_primary,
			metadata.theme_primary,
		]).join('. ') || source.title,
	}
}

async function embedTexts(env: Env, texts: string[]): Promise<number[][]> {
	const response = await env.AI.run(EMBEDDING_MODEL, {
		text: texts,
		truncate_inputs: true,
	}) as Ai_Cf_Baai_Bge_M3_Output_Embedding

	if (!response.data?.length) {
		throw new Error('Embedding model returned no vectors')
	}

	return response.data
}

async function embedText(env: Env, text: string): Promise<number[]> {
	const vectors = await embedTexts(env, [text])
	if (!vectors[0]) {
		throw new Error('Embedding model returned no query vector')
	}

	return vectors[0]
}

// WARNING: 9 of the 10 Vectorize metadata indexes allowed per index are in use.
// The following properties have metadata indexes (see docs/search-index-setup.md):
//   smol_id, modality, public, instrumental, brightness_level,
//   energy_level, modality_guess, lyric_presence, search_version
// Adding another indexed property would hit the platform limit.
// Non-indexed properties (style_primary, style_tags, mood_primary, etc.) are
// stored as metadata but do NOT consume an index slot.
function buildVectorMetadata(
	source: SmolIndexSource,
	modality: SearchModality,
	metadata: SearchStoredMetadata,
	sourceHash?: string
): Record<string, VectorizeVectorMetadata> {
	return {
		smol_id: source.id,
		modality,
		public: source.public,
		instrumental: source.instrumental,
		brightness_level: metadata.brightness_level,
		energy_level: metadata.energy_level,
		modality_guess: metadata.modality_guess,
		lyric_presence: metadata.lyric_presence,
		search_version: SEARCH_INDEX_VERSION,
		style_primary: metadata.style_primary,
		style_tags: metadata.style_tags,
		mood_primary: metadata.mood_primary,
		theme_primary: metadata.theme_primary,
		title: source.title,
		// Unindexed metadata used to verify exact revision on watermark-advanced finalize checks
		...(sourceHash ? { source_hash: sourceHash } : {}),
	}
}

function buildVectors(
	source: SmolIndexSource,
	texts: SearchTextFields,
	embeddings: number[][],
	metadata: SearchStoredMetadata,
	sourceHash?: string
): VectorizeVector[] {
	return SEARCH_MODALITIES.map((modality, index) => ({
		id: buildVectorId(source.id, modality),
		values: embeddings[index] ?? [],
		metadata: buildVectorMetadata(source, modality, metadata, sourceHash),
	}))
}

async function loadSmolIndexSource(env: Env, smolId: string): Promise<SmolIndexSource | null> {
	const d1 = await env.SMOL_D1.prepare(`
		SELECT Id, Title, Public, Instrumental,
			CASE WHEN ${catalogFilter('Smols').sql} THEN 0 ELSE 1 END AS moderated
		FROM Smols
		WHERE Id = ?1
	`)
		.bind(smolId)
		.first<{ Id: string; Title: string; Public: number; Instrumental: number; moderated?: number }>()

	if (!d1) {
		return null
	}

	const kv = await getStoredSmolRecord(env, smolId)
	if (!kv) {
		return null
	}

	if (d1.Instrumental !== 1 && !kv.lyrics) {
		return null
	}

	return {
		id: d1.Id,
		title: d1.Title,
		public: d1.Public === 1 && !d1.moderated,
		instrumental: d1.Instrumental === 1,
		prompt: kv.payload?.prompt,
		description: kv.description,
		lyrics: kv.lyrics,
	}
}

async function handleMissingUpsertSource(env: Env, smolId: string, attempts: number): Promise<SearchQueueDisposition> {
	const record = await getStoredSmolRecord(env, smolId)
	const d1Record = await env.SMOL_D1.prepare(`
		SELECT Id
		FROM Smols
		WHERE Id = ?1
	`)
		.bind(smolId)
		.first<{ Id: string }>()

	if (!record && !d1Record) {
		return ACK_QUEUE_MESSAGE
	}

	logSearchEvent('search_upsert_source_missing', {
		smolId,
		attempts,
		hasKvRecord: Boolean(record),
		hasD1Record: Boolean(d1Record),
	})

	if (attempts >= SEARCH_FINALIZE_MAX_ATTEMPTS) {
		if (record) {
			await setSearchState(env, smolId, (existing) => ({
				...(existing ?? createQueuedSearchState()),
				status: 'failed',
				version: SEARCH_INDEX_VERSION,
				indexed_at: existing?.indexed_at,
				last_error: 'Source data missing for search indexing',
				mutation_id: undefined,
				mutation_requested_at: undefined,
			}))
			await recordRecoverableSearchFailure(env, 'upsert', smolId, {
				attempts,
				reason: 'Source data missing for search indexing',
			})
			return ACK_QUEUE_MESSAGE
		}

		// D1 record exists without KV: emit observable terminal event and route to DLQ
		// instead of silently attempting to update a nonexistent KV record.
		logSearchEvent('search_upsert_source_missing_terminal', {
			smolId,
			attempts,
			hasKvRecord: false,
			hasD1Record: Boolean(d1Record),
		})
		return {
			action: 'dlq',
			delaySeconds: 30,
		}
	}

	return {
		action: 'retry',
		delaySeconds: Math.min(30, Math.max(5, attempts * 5)),
	}
}

type PrepareSearchUpsertResult =
	| { kind: 'ready'; entry: PreparedSearchUpsert }
	| { kind: 'ack' }
	| { kind: 'retry'; delaySeconds: number }
	| { kind: 'dlq'; delaySeconds: number }

async function prepareSearchUpsert(env: Env, smolId: string, attempts: number): Promise<PrepareSearchUpsertResult> {
	const source = await loadSmolIndexSource(env, smolId)
	if (!source) {
		const result = await handleMissingUpsertSource(env, smolId, attempts)
		if (result.action === 'retry') {
			return { kind: 'retry', delaySeconds: result.delaySeconds }
		}
		if (result.action === 'dlq') {
			return { kind: 'dlq', delaySeconds: result.delaySeconds }
		}
		return { kind: 'ack' }
	}

	if (!source.public) {
		await deleteSmolVectors(env, smolId)
		await setSearchState(env, smolId, () => ({
			...createHiddenSearchState(),
			vector_ids: getVectorIdsForSmol(smolId),
			mutation_id: undefined,
			mutation_requested_at: undefined,
		}))
		return { kind: 'ack' }
	}

	const record = await getStoredSmolRecord(env, smolId)
	const sourceHash = buildSearchSourceHash(source)
	const metadata = record?.search?.version === SEARCH_INDEX_VERSION
		&& record.search.source_hash === sourceHash
		&& record.search.metadata
		? record.search.metadata
		: await extractSearchMetadata(env, source)
	const texts = buildSearchTexts(source, metadata)
	return {
		kind: 'ready',
		entry: {
			source,
			sourceHash,
			metadata,
			texts,
			vectorIds: getVectorIdsForSmol(smolId),
		},
	}
}

async function upsertSmolVectors(env: Env, smolId: string, attempts: number): Promise<SearchQueueDisposition> {
	const preparedResult = await prepareSearchUpsert(env, smolId, attempts)
	if (preparedResult.kind === 'retry') {
		return { action: 'retry', delaySeconds: preparedResult.delaySeconds }
	}
	if (preparedResult.kind === 'dlq') {
		return { action: 'dlq', delaySeconds: preparedResult.delaySeconds }
	}
	if (preparedResult.kind !== 'ready') {
		return ACK_QUEUE_MESSAGE
	}

	const prepared = preparedResult.entry
	const embeddings = await embedTexts(env, [
		prepared.texts.style,
		prepared.texts.title,
		prepared.texts.lyrics,
		prepared.texts.description,
	])
	const vectors = buildVectors(prepared.source, prepared.texts, embeddings, prepared.metadata, prepared.sourceHash)
	const mutation = await getSearchIndex(env).upsert(vectors)

	logSearchEvent('search_upsert_enqueued', {
		smolId,
		attempts,
		title: prepared.source.title,
		public: prepared.source.public,
		instrumental: prepared.source.instrumental,
		mutationId: mutation.mutationId,
		vectorIds: prepared.vectorIds,
		vectorDimensions: vectors.map((vector) => vector.values.length),
		styleTagCount: prepared.metadata.style_tags.length,
		lyricPresence: prepared.metadata.lyric_presence,
	})

	await setSearchState(env, smolId, (existing) => ({
		...(existing ?? createQueuedSearchState()),
		status: 'processing',
		version: SEARCH_INDEX_VERSION,
		queued_at: existing?.queued_at ?? nowIso(),
		indexed_at: existing?.indexed_at,
		source_hash: prepared.sourceHash,
		vector_ids: prepared.vectorIds,
		metadata: prepared.metadata,
		last_error: undefined,
		mutation_id: mutation.mutationId,
		mutation_requested_at: nowIso(),
	}))

	await env.SEARCH_QUEUE.send(
		{
			type: 'finalize',
			smolId,
			vectorIds: prepared.vectorIds,
			mutationId: mutation.mutationId,
			sourceHash: prepared.sourceHash,
		},
		{
			delaySeconds: SEARCH_FINALIZE_DELAY_SECONDS,
		}
	)
	return ACK_QUEUE_MESSAGE
}

const SEARCH_DLQ_RECORD_PREFIX = '__internal:search-dlq:'

async function recordRecoverableSearchFailure(
	env: Env,
	kind: 'upsert' | 'delete',
	smolId: string,
	details: Record<string, unknown>
): Promise<void> {
	if (typeof env.SMOL_KV?.put !== 'function') {
		return
	}
	await env.SMOL_KV.put(
		`${SEARCH_DLQ_RECORD_PREFIX}${kind}:${smolId}`,
		JSON.stringify({
			kind,
			smolId,
			recorded_at: nowIso(),
			...details,
		})
	)
}

async function clearRecoverableSearchFailure(
	env: Env,
	kind: 'upsert' | 'delete',
	smolId: string
): Promise<void> {
	if (typeof env.SMOL_KV?.delete !== 'function') {
		return
	}
	await env.SMOL_KV.delete(`${SEARCH_DLQ_RECORD_PREFIX}${kind}:${smolId}`).catch(() => {})
}

export type SearchDlqEntry = { key: string; kind: 'upsert' | 'delete'; smolId: string }

function parseSearchDlqKey(key: string): SearchDlqEntry | null {
	if (!key.startsWith(SEARCH_DLQ_RECORD_PREFIX)) return null
	const [kind, ...rest] = key.slice(SEARCH_DLQ_RECORD_PREFIX.length).split(':')
	const smolId = rest.join(':')
	return (kind === 'upsert' || kind === 'delete') && smolId ? { key, kind, smolId } : null
}

/** One page (<= 100) of recorded search failures that exhausted the queue and its DLQ. */
export async function listSearchDlq(env: Env, cursor?: string) {
	const page = await env.SMOL_KV.list({ prefix: SEARCH_DLQ_RECORD_PREFIX, cursor, limit: 100 })
	return {
		entries: page.keys.flatMap(({ name }) => parseSearchDlqKey(name) ?? []),
		cursor: page.list_complete ? null : page.cursor,
	}
}

/**
 * Re-enqueues each recorded upsert/delete through the normal queue path and drops its record only once
 * the message was sent. An upsert that could not be enqueued (e.g. no source KV record) keeps its
 * record and is reported in `failed`.
 */
export async function replaySearchDlq(env: Env, keys: string[]): Promise<{ replayed: string[]; failed: string[] }> {
	const replayed: string[] = []
	const failed: string[] = []
	for (const entry of keys.flatMap((key) => parseSearchDlqKey(key) ?? [])) {
		if (entry.kind === 'upsert' && !(await queueSearchIndexingById(env, entry.smolId))) {
			failed.push(entry.key)
			continue
		}
		if (entry.kind === 'delete') await queueSearchDeletionById(env, entry.smolId)
		await env.SMOL_KV.delete(entry.key)
		replayed.push(entry.key)
	}
	return { replayed, failed }
}

async function upsertSmolVectorBatch(env: Env, smolIds: string[], attempts: number): Promise<SearchQueueDisposition> {
	const uniqueSmolIds = uniqueStrings(smolIds)
	if (!uniqueSmolIds.length) {
		return ACK_QUEUE_MESSAGE
	}

	const preparedEntries: PreparedSearchUpsert[] = []
	const missingToSplit: Array<{ smolId: string; delaySeconds: number }> = []
	const terminalMissingIds: string[] = []

	const results = await Promise.all(
		uniqueSmolIds.map(async (smolId) => ({
			smolId,
			result: await prepareSearchUpsert(env, smolId, attempts),
		}))
	)

	for (const { smolId, result } of results) {
		if (result.kind === 'ready') {
			preparedEntries.push(result.entry)
		} else if (result.kind === 'retry') {
			// Split each missing ID from a mixed batch to a single upsert message ONCE;
			// thereafter that single message retries on itself to SEARCH_FINALIZE_MAX_ATTEMPTS.
			missingToSplit.push({ smolId, delaySeconds: result.delaySeconds })
		} else if (result.kind === 'dlq') {
			// Exhausted batch item with missing KV source: preserve a recoverable failure record
			// instead of silently dropping the per-item DLQ disposition.
			terminalMissingIds.push(smolId)
		}
	}

	if (missingToSplit.length > 0) {
		await Promise.all(missingToSplit.map(({ smolId, delaySeconds }) =>
			env.SEARCH_QUEUE.send(
				{
					type: 'upsert',
					smolId,
				},
				{ delaySeconds }
			)
		))
	}

	if (terminalMissingIds.length > 0) {
		await Promise.all(terminalMissingIds.map(async (smolId) => {
			logSearchEvent('search_upsert_batch_item_terminal', {
				smolId,
				attempts,
				reason: 'Source data missing for search indexing',
			})
			await recordRecoverableSearchFailure(env, 'upsert', smolId, {
				attempts,
				reason: 'Source data missing for search indexing (exhausted batch)',
			})
		}))
	}

	if (!preparedEntries.length) {
		return ACK_QUEUE_MESSAGE
	}

	const flattenedTexts = preparedEntries.flatMap(({ texts }) => [
		texts.style,
		texts.title,
		texts.lyrics,
		texts.description,
	])
	const embeddings = await embedTexts(env, flattenedTexts)

	let embeddingOffset = 0
	const vectors = preparedEntries.flatMap((entry) => {
		const entryEmbeddings = embeddings.slice(embeddingOffset, embeddingOffset + SEARCH_MODALITIES.length)
		embeddingOffset += SEARCH_MODALITIES.length
		return buildVectors(entry.source, entry.texts, entryEmbeddings, entry.metadata, entry.sourceHash)
	})

	const mutation = await getSearchIndex(env).upsert(vectors)
	const queuedAt = nowIso()

	logSearchEvent('search_batch_upsert_enqueued', {
		smolCount: preparedEntries.length,
		attempts,
		mutationId: mutation.mutationId,
		vectorCount: vectors.length,
		vectorDimensions: uniqueStrings(vectors.map((vector) => String(vector.values.length))),
		smolIds: preparedEntries.map(({ source }) => source.id),
	})

	await Promise.all(preparedEntries.map(async (entry) => {
		await setSearchState(env, entry.source.id, (existing) => ({
			...(existing ?? createQueuedSearchState()),
			status: 'processing',
			version: SEARCH_INDEX_VERSION,
			queued_at: existing?.queued_at ?? queuedAt,
			indexed_at: existing?.indexed_at,
			source_hash: entry.sourceHash,
			vector_ids: entry.vectorIds,
			metadata: entry.metadata,
			last_error: undefined,
			mutation_id: mutation.mutationId,
			mutation_requested_at: queuedAt,
		}))
	}))

	await Promise.all(preparedEntries.map(async (entry) => {
		await env.SEARCH_QUEUE.send(
			{
				type: 'finalize',
				smolId: entry.source.id,
				vectorIds: entry.vectorIds,
				mutationId: mutation.mutationId,
				sourceHash: entry.sourceHash,
			},
			{
				delaySeconds: SEARCH_FINALIZE_DELAY_SECONDS,
			}
		)
	}))

	return ACK_QUEUE_MESSAGE
}

async function deleteSmolVectors(env: Env, smolId: string, vectorIds: string[] = getVectorIdsForSmol(smolId)): Promise<void> {
	// A late delete (an old hide, a replayed DLQ record) must never de-index a song that is public now;
	// making it public queued its own upsert. A D1 error throws, so the message retries.
	const row = await env.SMOL_D1.prepare(`SELECT Public FROM Smols WHERE Id = ?1 AND ${catalogFilter('Smols').sql}`)
		.bind(smolId).first<{ Public: number }>()
	if (row?.Public === 1) {
		logSearchEvent('search_delete_skipped_public', { smolId })
		return
	}
	await getSearchIndex(env).deleteByIds(vectorIds)
}

async function verifyVectorsPresentForRevision(
	env: Env,
	smolId: string,
	vectorIds: string[],
	expectedSourceHash?: string
): Promise<boolean> {
	if (vectorIds.length < SEARCH_MODALITIES.length) {
		return false
	}
	const index = getSearchIndex(env)
	if (typeof index.getByIds !== 'function') {
		return false
	}

	const vectors = await index.getByIds(vectorIds)
	if (!Array.isArray(vectors) || vectors.length < vectorIds.length) {
		return false
	}

	const byId = new Map(vectors.map((v) => [v.id, v]))
	for (const expectedId of vectorIds) {
		const vector = byId.get(expectedId)
		if (!vector) {
			return false
		}
		const meta = vector.metadata as Record<string, unknown> | undefined
		if (!meta) {
			return false
		}
		if (meta.smol_id !== smolId || meta.search_version !== SEARCH_INDEX_VERSION || meta.public !== true) {
			return false
		}
		if (expectedSourceHash && meta.source_hash !== expectedSourceHash) {
			return false
		}
	}

	return true
}

function isStaleFinalizeMessage(
	search: SearchState | undefined,
	messageMeta?: { mutationId?: string; sourceHash?: string }
): boolean {
	if (!search || search.status !== 'processing') {
		return true
	}
	if (messageMeta?.mutationId && search.mutation_id && messageMeta.mutationId !== search.mutation_id) {
		return true
	}
	if (messageMeta?.sourceHash && search.source_hash && messageMeta.sourceHash !== search.source_hash) {
		return true
	}
	return false
}

async function finalizeSmolVectors(
	env: Env,
	smolId: string,
	vectorIds: string[],
	attempts: number,
	messageMeta?: { mutationId?: string; sourceHash?: string }
): Promise<SearchQueueDisposition> {
	const record = await getStoredSmolRecord(env, smolId)
	if (!record?.search) {
		return ACK_QUEUE_MESSAGE
	}

	// KV reads can be edge-cached for up to ~60s; retry briefly if a stale `queued` read arrives
	// before `processing` is visible, while keeping `isStaleFinalizeMessage` strict for timeouts/writes.
	if (record.search.status === 'queued' && attempts <= SEARCH_FINALIZE_QUEUED_RETRY_LIMIT) {
		return {
			action: 'retry',
			delaySeconds: SEARCH_FINALIZE_DELAY_SECONDS,
		}
	}

	if (isStaleFinalizeMessage(record.search, messageMeta)) {
		return ACK_QUEUE_MESSAGE
	}

	if (record.search.version !== SEARCH_INDEX_VERSION) {
		return {
			action: 'retry',
			delaySeconds: SEARCH_FINALIZE_DELAY_SECONDS,
		}
	}

	const source = await loadSmolIndexSource(env, smolId)
	if (!source || !source.public) {
		await setSearchState(env, smolId, () => ({
			...createHiddenSearchState(),
			vector_ids: vectorIds,
			mutation_id: undefined,
			mutation_requested_at: undefined,
		}))
		return ACK_QUEUE_MESSAGE
	}

	const info = await getSearchIndex(env).describe()
	const exactProgress = getSearchMutationProgressFromInfo(record.search, info)
	let isReady = exactProgress.isProcessed

	// If another write advanced Vectorize's watermark past our mutationId,
	// verify all four expected vectors and the intended source_hash revision via getByIds.
	if (!isReady) {
		const timestampProgress = getSearchMutationProgressFromInfo(record.search, info, {
			allowTimestampFallback: true,
		})
		if (timestampProgress.isProcessed) {
			const expectedSourceHash = messageMeta?.sourceHash ?? record.search.source_hash
			isReady = await verifyVectorsPresentForRevision(env, smolId, vectorIds, expectedSourceHash)
		}
	}

	if (isReady) {
		logSearchEvent('search_finalize_ready', {
			smolId,
			mutationId: exactProgress.mutationId,
			processedMutation: exactProgress.processedMutation,
			requestedAt: exactProgress.requestedAt,
			processedAt: exactProgress.processedAt,
			vectorCount: exactProgress.vectorCount,
			dimensions: exactProgress.dimensions,
		})

		// Re-check current state before writing ready so a concurrent hide/reindex isn't clobbered
		const latest = await getStoredSmolRecord(env, smolId)
		if (isStaleFinalizeMessage(latest?.search, messageMeta)) {
			return ACK_QUEUE_MESSAGE
		}

		await setSearchState(env, smolId, (existing) => {
			if (isStaleFinalizeMessage(existing, messageMeta)) {
				return existing ?? createHiddenSearchState()
			}
			return {
				...(existing ?? createQueuedSearchState()),
				status: 'ready',
				version: SEARCH_INDEX_VERSION,
				queued_at: existing?.queued_at,
				indexed_at: nowIso(),
				vector_ids: vectorIds,
				metadata: existing?.metadata,
				last_error: undefined,
				mutation_id: existing?.mutation_id,
				mutation_requested_at: existing?.mutation_requested_at,
			}
		})
		await clearRecoverableSearchFailure(env, 'upsert', smolId)
		return ACK_QUEUE_MESSAGE
	}

	logSearchEvent('search_finalize_pending', {
		smolId,
		mutationId: exactProgress.mutationId,
		processedMutation: exactProgress.processedMutation,
		requestedAt: exactProgress.requestedAt,
		processedAt: exactProgress.processedAt,
		vectorCount: exactProgress.vectorCount,
		dimensions: exactProgress.dimensions,
	})

	return {
		action: 'retry',
		delaySeconds: SEARCH_FINALIZE_DELAY_SECONDS,
	}
}

export function parseSearchHints(input: string | undefined | null): ParsedSearchHints {
	const text = normalizeText(input).toLowerCase()
	const hints: ParsedSearchHints = {}

	if (!text) {
		return hints
	}

	if (/\b(?:instrumental|no lyrics|without lyrics|no vocals?|without vocals?|no singing|without singing)\b/.test(text)) {
		hints.instrumental = true
		hints.lyricPresence = ['instrumental']
	} else if (/\b(?:with lyrics|lyrical|vocals?|singer|singing)\b/.test(text)) {
		hints.instrumental = false
		hints.lyricPresence = ['sparse', 'lyric-heavy']
	}

	if (/(?<!\b(?:not|no)\s)\b(?:bright|brighter|warm|sunny|colorful|colourful)\b/.test(text)) {
		hints.brightness = 'bright'
	}

	if (/(?<!\b(?:not|no)\s)\b(?:dark|darker|cold|shadowy|moody)\b/.test(text)) {
		hints.brightness = 'dark'
	}

	if (/(?<!\b(?:not|no)\s)\b(?:upbeat|faster|high energy|energetic|dancey)\b/.test(text)) {
		hints.energy = 'high'
	}

	if (/(?<!\b(?:not|no)\s)\b(?:calm|mellow|slow|ambient|low energy|gentle)\b/.test(text)) {
		hints.energy = 'low'
	}

	if (/\b(?:not in a minor key|not minor|no minor)\b/.test(text)) {
		hints.excludeModality = 'minor'
	}

	if (/\b(?:not in a major key|not major|no major)\b/.test(text)) {
		hints.excludeModality = 'major'
	}

	if (/\b(?:in (?:a )?minor|minor key)\b/.test(text) && !hints.excludeModality) {
		hints.modality = 'minor'
	}

	if (/\b(?:in (?:a )?major|major key)\b/.test(text) && !hints.excludeModality) {
		hints.modality = 'major'
	}

	return hints
}

function buildVectorFilter(modality: SearchModality, hints: ParsedSearchHints): VectorizeVectorMetadataFilter {
	const filter: VectorizeVectorMetadataFilter = {
		modality,
		public: true,
		search_version: SEARCH_INDEX_VERSION,
	}

	if (typeof hints.instrumental === 'boolean') {
		filter.instrumental = hints.instrumental
	}

	if (hints.brightness) {
		filter.brightness_level = hints.brightness
	}

	if (hints.energy) {
		filter.energy_level = hints.energy
	}

	if (hints.modality) {
		filter.modality_guess = hints.modality
	}

	if (hints.excludeModality) {
		filter.modality_guess = { $ne: hints.excludeModality }
	}

	if (hints.lyricPresence?.length) {
		filter.lyric_presence = hints.lyricPresence.length === 1
			? hints.lyricPresence[0]
			: { $in: hints.lyricPresence }
	}

	return filter
}

export function extractSmolId(match: VectorizeMatch): string {
	const smolId = typeof match.metadata?.smol_id === 'string'
		? match.metadata.smol_id
		: match.id.split(':')[0]

	return smolId
}

export type ModalityQueryOutcome = {
	matchesByModality: Record<SearchModality, VectorizeMatches>
	failedModalities: SearchModality[]
}

/**
 * Retrieve raw per-modality nearest neighbors for a seed smol while preserving
 * per-modality failure visibility (unlike `resolveQueryMap` which flattens errors).
 * Defaults to `topK: 50` with `returnMetadata: 'indexed'` so results stay safely
 * within Cloudflare Vectorize's metadata-returning topK limit and carry canonical `smol_id`.
 */
export async function querySimilarModalities(
	env: Env,
	smolId: string,
	options: {
		topK?: number
		hints?: ParsedSearchHints
	} = {}
): Promise<ModalityQueryOutcome> {
	const topK = Math.min(Math.max(options.topK ?? 50, 1), 50)
	const hints = options.hints ?? {}
	const failedModalities: SearchModality[] = []

	const entries = await Promise.all(
		SEARCH_MODALITIES.map(async (modality) => {
			try {
				const res = await getSearchIndex(env).queryById(buildVectorId(smolId, modality), {
					topK,
					returnMetadata: 'indexed',
					filter: buildVectorFilter(modality, hints),
				})
				return [modality, res] as const
			} catch (error) {
				console.warn(`Radio vector query failed for ${modality}:`, error)
				failedModalities.push(modality)
				return [modality, { matches: [], count: 0 }] as const
			}
		})
	)

	return {
		matchesByModality: Object.fromEntries(entries) as Record<SearchModality, VectorizeMatches>,
		failedModalities,
	}
}

async function resolveQueryMap(
	queries: Record<SearchModality, Promise<VectorizeMatches>>
): Promise<Record<SearchModality, VectorizeMatches>> {
	let failedCount = 0
	const entries = await Promise.all(
		(Object.entries(queries) as [SearchModality, Promise<VectorizeMatches>][]).map(async ([modality, promise]) => {
			try {
				return [modality, await promise] as const
			} catch (error) {
				failedCount += 1
				console.warn(`Vector search failed for ${modality}:`, error)
				return [modality, { matches: [], count: 0 }] as const
			}
		})
	)

	if (entries.length > 0 && failedCount === entries.length) {
		throw new HTTPException(503, { message: 'Search temporarily unavailable' })
	}

	return Object.fromEntries(entries) as Record<SearchModality, VectorizeMatches>
}

async function runQuerySearch(env: Env, query: string, hints: ParsedSearchHints): Promise<Record<SearchModality, VectorizeMatches>> {
	const queryVector = await embedText(env, query)

	return await resolveQueryMap(Object.fromEntries(
		SEARCH_MODALITIES.map((modality) => [
			modality,
			getSearchIndex(env).query(queryVector, {
				topK: SEARCH_TOP_K,
				returnMetadata: 'indexed',
				filter: buildVectorFilter(modality, hints),
			}),
		])
	) as Record<SearchModality, Promise<VectorizeMatches>>)
}

async function runSimilarSearch(env: Env, smolId: string, hints: ParsedSearchHints): Promise<Record<SearchModality, VectorizeMatches>> {
	return await resolveQueryMap(Object.fromEntries(
		SEARCH_MODALITIES.map((modality) => [
			modality,
			getSearchIndex(env).queryById(buildVectorId(smolId, modality), {
				topK: SEARCH_TOP_K,
				returnMetadata: 'indexed',
				filter: buildVectorFilter(modality, hints),
			}),
		])
	) as Record<SearchModality, Promise<VectorizeMatches>>)
}

export function fuseMatches(matchesByModality: Record<SearchModality, VectorizeMatches>): Map<string, RankedCandidate> {
	const fused = new Map<string, RankedCandidate>()

	for (const modality of SEARCH_MODALITIES) {
		const matches = matchesByModality[modality]?.matches ?? []
		const weight = MODALITY_WEIGHTS[modality]

		for (const [index, match] of matches.entries()) {
			const smolId = extractSmolId(match)
			const existing = fused.get(smolId) ?? {
				smolId,
				score: 0,
				modalityScores: {},
			}
			const contribution = weight * (1 / (SEARCH_RRF_K + index + 1))

			existing.score += contribution
			existing.modalityScores[modality] = (existing.modalityScores[modality] ?? 0) + contribution
			fused.set(smolId, existing)
		}
	}

	return fused
}

export function blendCandidateMaps(
	base: Map<string, RankedCandidate>,
	refine: Map<string, RankedCandidate>,
	baseWeight: number,
	refineWeight: number
): Map<string, RankedCandidate> {
	const blended = new Map<string, RankedCandidate>()
	const ids = new Set([...base.keys(), ...refine.keys()])

	for (const id of ids) {
		const baseCandidate = base.get(id)
		const refineCandidate = refine.get(id)
		const modalityScores: Partial<Record<SearchModality, number>> = {}

		for (const modality of SEARCH_MODALITIES) {
			const score = ((baseCandidate?.modalityScores[modality] ?? 0) * baseWeight)
				+ ((refineCandidate?.modalityScores[modality] ?? 0) * refineWeight)
			if (score > 0) {
				modalityScores[modality] = score
			}
		}

		blended.set(id, {
			smolId: id,
			score: ((baseCandidate?.score ?? 0) * baseWeight) + ((refineCandidate?.score ?? 0) * refineWeight),
			modalityScores,
		})
	}

	return blended
}

export function sortCandidates(candidates: Iterable<RankedCandidate>): RankedCandidate[] {
	return [...candidates].sort((a, b) => {
		if (b.score !== a.score) {
			return b.score - a.score
		}

		return a.smolId.localeCompare(b.smolId)
	})
}

async function loadSmolRowsByIds(env: Env, ids: string[], viewer?: string): Promise<Map<string, SmolSearchRow>> {
	if (!ids.length) {
		return new Map()
	}

	const placeholders = ids.map(() => '?').join(', ')
	const filter = catalogFilter('Smols', viewer)
	const rows = await env.SMOL_D1.prepare(`
		SELECT Smols.Id, Smols.Address, Title, Song_1, Mint_Token, Mint_Amm, Created_At, Public, ${USERNAME_COLUMN_SQL}
		FROM Smols
		LEFT JOIN Users u ON u."Address" = Smols."Address"
		LEFT JOIN AccountStatus a ON a.address = Smols."Address"
		WHERE Smols.Id IN (${placeholders}) AND ${filter.sql}
	`)
		.bind(...ids, ...filter.bindings)
		.all<SmolSearchRow>()

	return new Map(rows.results.map((row) => [row.Id, row]))
}

/**
 * The BINARY (UTF-8 byte order, which is code point order) range holding every string that starts
 * with `prefix`: `>= prefix` and `< upper`, where `upper` is the shortest string greater than every
 * such string (null when none exists). Null when `prefix` contains NUL or a lone surrogate.
 */
export function lexicalPrefixRange(prefix: string): { upper: string | null } | null {
	if (/[\0\uD800-\uDFFF]/u.test(prefix)) return null
	const codePoints = [...prefix].map((char) => char.codePointAt(0)!)
	while (codePoints.length && codePoints[codePoints.length - 1] === 0x10ffff) codePoints.pop()
	if (!codePoints.length) return { upper: null }
	const last = codePoints.pop()! + 1
	codePoints.push(last === 0xd800 ? 0xe000 : last)
	return { upper: String.fromCodePoint(...codePoints) }
}

export async function findLexicalTitleMatches(
	env: Env,
	query: string,
	options: { viewer?: string; instrumental?: boolean }
): Promise<Array<{ Id: string; exact: boolean }>> {
	if (query.length < 2) {
		return []
	}

	const folded = query.replace(/[A-Z]+/g, (run) => run.toLowerCase())
	const filter = catalogFilter('Smols', options.viewer)
	const instrumentalSql = typeof options.instrumental === 'boolean' ? ' AND Instrumental = ?' : ''
	const instrumentalBindings = typeof options.instrumental === 'boolean' ? [options.instrumental ? 1 : 0] : []
	// Exact and prefix matches are one range on idx_smols_public_title_lower. LIKE stops at NUL and a
	// lone surrogate has no UTF-8 encoding, so those queries keep the equivalent LIKE predicate.
	const range = lexicalPrefixRange(folded)
	const matchSql = range === null
		? "(LOWER(Title) = ? OR LOWER(Title) LIKE ? ESCAPE '\\')"
		: `LOWER(Title) >= ?${range.upper === null ? '' : ' AND LOWER(Title) < ?'}`
	const matchBindings = range === null
		? [folded, `${folded.replace(/[\\%_]/g, '\\$&')}%`]
		: [folded, ...(range.upper === null ? [] : [range.upper])]

	const { results } = await env.SMOL_D1.prepare(`
		SELECT Id, CASE WHEN LOWER(Title) = ? THEN 1 ELSE 0 END AS ExactMatch
		FROM Smols
		WHERE Public = 1
			AND ${filter.sql}${instrumentalSql}
			AND ${matchSql}
		ORDER BY ExactMatch DESC, Created_At DESC
		LIMIT ?
	`)
		.bind(folded, ...filter.bindings, ...instrumentalBindings, ...matchBindings, SEARCH_LEXICAL_TITLE_LIMIT)
		.all<{ Id: string; ExactMatch: number }>()

	return results.map((row) => ({ Id: row.Id, exact: row.ExactMatch === 1 }))
}

export async function getSearchBackfillPage(
	env: Env,
	params: {
		limit?: number
		cursor?: string
	}
): Promise<{ rows: SearchBackfillPageRow[]; pagination: PaginationResponse }> {
	const effectiveLimit = Math.min(Math.max(params.limit ?? SEARCH_BACKFILL_CRON_PAGE_LIMIT, 1), 100)
	const whereClause = buildCursorWhereClause(params.cursor, `Public = 1 AND ${catalogFilter('Smols').sql}`)
	const bindings: unknown[] = []

	const query = `
		SELECT Id, Created_At
		FROM Smols
		WHERE ${whereClause[0]}
		ORDER BY Created_At DESC, Id DESC
		LIMIT ?
	`

	if (whereClause.length > 1) {
		bindings.push(whereClause[1], whereClause[2], whereClause[3])
	}

	bindings.push(effectiveLimit + 1)

	const { results } = await env.SMOL_D1.prepare(query)
		.bind(...bindings)
		.all<SearchBackfillPageRow>()

	const { items, pagination } = paginate(results, effectiveLimit)
	return { rows: items, pagination }
}

/**
 * Scheduled sweep of public smols for the current SEARCH_INDEX_VERSION: up to 5 pages per run, holding the
 * cursor while a page still has queued or Vectorize-pending work, and a no-op once complete. Repairs after
 * that go through the admin backfill/reconcile endpoints and the queue's retries + DLQ.
 */
export async function runSearchBackfillCron(env: Env): Promise<SearchBackfillCronResult> {
	if (!parseEnvBoolean(env.SEARCH_BACKFILL_CRON_ENABLED, false)) {
		return DISABLED_SEARCH_BACKFILL_CRON_RESULT
	}

	const saved = await getSearchBackfillCronState(env)
	if (saved?.status === 'complete') {
		if (typeof env.SMOL_KV?.list === 'function') {
			const dlqPage = await env.SMOL_KV.list({ prefix: SEARCH_DLQ_RECORD_PREFIX, limit: SEARCH_DLQ_CRON_REPLAY_LIMIT })
			const keys = dlqPage.keys.map(({ name }) => name)
			if (keys.length > 0) {
				const replayed = await replaySearchDlq(env, keys)
				logSearchEvent('search_backfill_cron_dlq_replay', {
					replayed: replayed.replayed.length,
					failed: replayed.failed.length,
				})
			}
		}
		return toSearchBackfillCronResult(saved)
	}

	const startCursor = saved?.cursor
	let cursor = startCursor
	let status: SearchBackfillCronStatus = 'idle'
	const stats: SearchBackfillCronStats = { page_size: 0, queued: 0, ready: 0, requeued: 0, pending: 0, has_more: true }

	for (let wave = 0; wave < SEARCH_BACKFILL_CRON_MAX_WAVES; wave += 1) {
		const page = await getSearchBackfillPage(env, { limit: SEARCH_BACKFILL_CRON_PAGE_LIMIT, cursor })
		const smolIds = page.rows.map(({ Id }) => Id)
		if (!smolIds.length) {
			status = 'complete'
			cursor = undefined
			stats.has_more = false
			break
		}

		const info = await getSearchIndex(env).describe()
		const batch = await queueSearchIndexingBatchById(env, smolIds, { info })
		const reconcile = await reconcileSearchIndexingBatchById(env, smolIds, info)
		stats.page_size += smolIds.length
		stats.queued += batch.queuedIds.length
		stats.ready += reconcile.readyIds.length
		stats.requeued += reconcile.requeuedIds.length
		stats.pending += reconcile.skipped.pending
		stats.has_more = page.pagination.hasMore

		if (batch.queuedIds.length > 0 || reconcile.skipped.pending > 0) {
			status = 'waiting'
			break
		}
		if (!page.pagination.hasMore) {
			status = 'complete'
			cursor = undefined
			break
		}
		cursor = page.pagination.nextCursor ?? undefined
	}

	const state: SearchBackfillCronState = {
		version: SEARCH_INDEX_VERSION,
		status,
		cursor,
		updated_at: nowIso(),
		last_stats: stats,
	}
	await env.SMOL_KV.put(SEARCH_BACKFILL_CRON_STATE_KEY, JSON.stringify(state))
	logSearchEvent(status === 'complete' ? 'search_backfill_cron_complete' : 'search_backfill_cron_step', {
		status,
		cursor: startCursor,
		nextCursor: cursor,
		...stats,
	})
	return toSearchBackfillCronResult(state)
}

async function hydrateRankedCandidates(env: Env, ranked: RankedCandidate[], limit: number, viewer?: string): Promise<SearchResultItem[]> {
	const results: SearchResultItem[] = []

	for (let offset = 0; offset < ranked.length && results.length < limit; offset += SEARCH_HYDRATION_BATCH) {
		const slice = ranked.slice(offset, offset + SEARCH_HYDRATION_BATCH)
		const ids = slice.map((candidate) => candidate.smolId)
		const [rowMap, recordMap] = await Promise.all([
			loadSmolRowsByIds(env, ids, viewer),
			env.SMOL_KV.get<StoredSmolRecord>(ids, 'json'),
		])

		for (const candidate of slice) {
			if (results.length >= limit) {
				break
			}

			const row = rowMap.get(candidate.smolId)
			const record = recordMap.get(candidate.smolId)
			const search = record?.search

			if (!row || row.Public !== 1) {
				continue
			}

			if (!isSearchQueryableState(search)) {
				continue
			}

			const activeSearch = search

			const matchedFields = SEARCH_MODALITIES
				.filter((modality) => (candidate.modalityScores[modality] ?? 0) > 0)
				.sort((left, right) => (candidate.modalityScores[right] ?? 0) - (candidate.modalityScores[left] ?? 0))

			results.push({
				Id: row.Id,
				Address: row.Address,
				Username: row.Username ?? null,
				Title: row.Title,
				Song_1: row.Song_1,
				Mint_Token: row.Mint_Token,
				Mint_Amm: row.Mint_Amm,
				Created_At: row.Created_At,
				Public: row.Public,
				score: candidate.score,
				explanation: {
					matchedFields,
					style: activeSearch.metadata?.style_tags?.slice(0, 3),
					mood: activeSearch.metadata?.mood_primary,
					theme: activeSearch.metadata?.theme_primary,
				},
			})
		}
	}

	return results
}

export async function queueSearchIndexingById(env: Env, smolId: string): Promise<boolean> {
	const updated = await setSearchState(env, smolId, (existing) => ({
		...(existing ?? createQueuedSearchState()),
		status: 'queued',
		version: SEARCH_INDEX_VERSION,
		queued_at: nowIso(),
		indexed_at: existing?.indexed_at,
		source_hash: existing?.source_hash,
		last_error: undefined,
		mutation_id: undefined,
		mutation_requested_at: undefined,
	}))

	if (!updated) {
		return false
	}

	try {
		await env.SEARCH_QUEUE.send({
			type: 'upsert',
			smolId,
		})
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error)
		await setSearchState(env, smolId, (existing) => ({
			...(existing ?? createQueuedSearchState()),
			status: 'failed',
			version: SEARCH_INDEX_VERSION,
			indexed_at: existing?.indexed_at,
			source_hash: existing?.source_hash,
			last_error: `Failed to enqueue search indexing: ${errMsg}`,
			mutation_id: undefined,
			mutation_requested_at: undefined,
		}))
		await recordRecoverableSearchFailure(env, 'upsert', smolId, {
			reason: 'Failed to enqueue search indexing',
			error: errMsg,
		})
		throw error
	}

	return true
}

function isSearchMutationStillPending(
	search: SearchState | undefined,
	progress: Pick<SearchMutationProgress, 'processedMutation' | 'processedAt'>
): boolean {
	if (!search || search.version !== SEARCH_INDEX_VERSION) {
		return false
	}

	if (search.status === 'queued' || search.status === 'processing') {
		const startedAt = normalizeMutationTimestamp(search.mutation_requested_at ?? search.queued_at)
		if (startedAt !== undefined && Date.now() - startedAt > SEARCH_PENDING_STALE_MS) {
			return false
		}
		return true
	}

	if (search.status !== 'failed') {
		return false
	}

	const mutationId = normalizeMutationTrackerValue(search.mutation_id)
	const requestedAt = normalizeMutationTimestamp(search.mutation_requested_at ?? search.queued_at)
	if (!mutationId || !requestedAt) {
		return false
	}

	if (progress.processedMutation && progress.processedMutation === mutationId) {
		return false
	}

	return progress.processedAt === undefined || requestedAt > progress.processedAt
}

export async function queueSearchIndexingBatchById(
	env: Env,
	smolIds: string[],
	options: { force?: boolean; info?: SearchIndexDescribeSnapshot } = {}
): Promise<BatchQueueResult> {
	const uniqueSmolIds = uniqueStrings(smolIds)
	if (!uniqueSmolIds.length) {
		return {
			queuedIds: [],
			skipped: {
				current: 0,
				pending: 0,
				missing: 0,
			},
		}
	}

	const info = options.info ?? await getSearchIndex(env).describe()
	const progress = {
		processedMutation: normalizeMutationTrackerValue(info.processedUpToMutation),
		processedAt: normalizeMutationTimestamp(info.processedUpToDatetime),
	}
	const skipped: Record<BatchQueueSkipReason, number> = {
		current: 0,
		pending: 0,
		missing: 0,
	}

	const queuedIds = (await Promise.all(uniqueSmolIds.map(async (smolId) => {
		const record = await getStoredSmolRecord(env, smolId)
		if (!record) {
			skipped.missing += 1
			return null
		}

		if (!options.force) {
			if (isSearchQueryableState(record.search)) {
				skipped.current += 1
				return null
			}

			if (isSearchMutationStillPending(record.search, progress)) {
				skipped.pending += 1
				return null
			}
		}

		const updated = await setSearchState(env, smolId, (existing) => ({
			...(existing ?? createQueuedSearchState()),
			status: 'queued',
			version: SEARCH_INDEX_VERSION,
			queued_at: nowIso(),
			indexed_at: existing?.indexed_at,
			source_hash: existing?.source_hash,
			last_error: undefined,
			mutation_id: undefined,
			mutation_requested_at: undefined,
		}))

		return updated ? smolId : null
	}))).filter((smolId): smolId is string => Boolean(smolId))

	await Promise.all(chunkArray(queuedIds, SEARCH_BACKFILL_UPSERT_BATCH_SIZE).map(async (chunk) => {
		try {
			await env.SEARCH_QUEUE.send({
				type: 'upsert_batch',
				smolIds: chunk,
			})
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error)
			await Promise.all(chunk.map(async (smolId) => {
				await setSearchState(env, smolId, (existing) => ({
					...(existing ?? createQueuedSearchState()),
					status: 'failed',
					version: SEARCH_INDEX_VERSION,
					indexed_at: existing?.indexed_at,
					source_hash: existing?.source_hash,
					last_error: `Failed to enqueue search indexing batch: ${errMsg}`,
					mutation_id: undefined,
					mutation_requested_at: undefined,
				}))
				await recordRecoverableSearchFailure(env, 'upsert', smolId, {
					reason: 'Failed to enqueue search indexing batch',
					error: errMsg,
				})
			}))
			throw error
		}
	}))

	return {
		queuedIds,
		skipped,
	}
}

export async function reconcileSearchIndexingBatchById(
	env: Env,
	smolIds: string[],
	describeSnapshot?: SearchIndexDescribeSnapshot
): Promise<SearchReconcileResult> {
	const uniqueSmolIds = uniqueStrings(smolIds)
	const result: SearchReconcileResult = {
		readyIds: [],
		requeuedIds: [],
		skipped: {
			current: 0,
			hidden: 0,
			pending: 0,
			missing: 0,
			no_state: 0,
		},
	}

	if (!uniqueSmolIds.length) {
		return result
	}

	const [info, records] = await Promise.all([
		describeSnapshot ?? getSearchIndex(env).describe(),
		Promise.all(uniqueSmolIds.map((smolId) => getStoredSmolRecord(env, smolId))),
	])
	const watermark = {
		processedMutation: normalizeMutationTrackerValue(info.processedUpToMutation),
		processedAt: normalizeMutationTimestamp(info.processedUpToDatetime),
	}

	for (const [index, smolId] of uniqueSmolIds.entries()) {
		const record = records[index]
		if (!record) {
			result.skipped.missing += 1
			continue
		}

		const search = record.search
		if (!search || search.version !== SEARCH_INDEX_VERSION) {
			result.skipped.no_state += 1
			continue
		}

		if (search.status === 'hidden') {
			result.skipped.hidden += 1
			continue
		}

		if (isSearchQueryableState(search)) {
			result.skipped.current += 1
			continue
		}

		const exactProgress = getSearchMutationProgressFromInfo(search, info)
		const timestampProgress = exactProgress.isProcessed
			? exactProgress
			: getSearchMutationProgressFromInfo(search, info, { allowTimestampFallback: true })
		let isReady = exactProgress.isProcessed
		if (!isReady && timestampProgress.isProcessed) {
			isReady = await verifyVectorsPresentForRevision(
				env,
				smolId,
				search.vector_ids ?? getVectorIdsForSmol(smolId),
				search.source_hash
			)
		}

		if (isReady) {
			const source = await loadSmolIndexSource(env, smolId)
			if (!source || !source.public) {
				await setSearchState(env, smolId, () => ({
					...createHiddenSearchState(),
					vector_ids: search.vector_ids ?? getVectorIdsForSmol(smolId),
					mutation_id: undefined,
					mutation_requested_at: undefined,
				}))
				result.skipped.hidden += 1
				continue
			}

			await setSearchState(env, smolId, (existing) => {
				if (existing?.status === 'hidden') {
					return existing
				}
				return {
					...(existing ?? createQueuedSearchState()),
					status: 'ready',
					version: SEARCH_INDEX_VERSION,
					queued_at: existing?.queued_at,
					indexed_at: nowIso(),
					source_hash: existing?.source_hash,
					vector_ids: existing?.vector_ids,
					metadata: existing?.metadata,
					last_error: undefined,
					mutation_id: existing?.mutation_id,
					mutation_requested_at: existing?.mutation_requested_at,
				}
			})
			await clearRecoverableSearchFailure(env, 'upsert', smolId)
			result.readyIds.push(smolId)
			continue
		}

		if (!timestampProgress.isProcessed && isSearchMutationStillPending(search, watermark)) {
			result.skipped.pending += 1
			continue
		}

		const queued = await queueSearchIndexingById(env, smolId)
		if (queued) {
			result.requeuedIds.push(smolId)
			continue
		}

		result.skipped.missing += 1
	}

	return result
}

export async function hideSmolFromSearch(env: Env, smolId: string): Promise<boolean> {
	const updated = await setSearchState(env, smolId, (existing) => ({
		...(existing ?? createHiddenSearchState()),
		status: 'hidden',
		version: SEARCH_INDEX_VERSION,
		indexed_at: undefined,
		last_error: undefined,
		mutation_id: undefined,
		mutation_requested_at: undefined,
	}))

	await env.SEARCH_QUEUE.send({
		type: 'delete',
		smolId,
		vectorIds: updated?.search?.vector_ids ?? getVectorIdsForSmol(smolId),
	})

	return Boolean(updated)
}

export async function queueSearchDeletionById(env: Env, smolId: string): Promise<void> {
	await env.SEARCH_QUEUE.send({
		type: 'delete',
		smolId,
		vectorIds: getVectorIdsForSmol(smolId),
	})
}

export async function searchPublicSmols(
	env: Env,
	params: {
		query: string
		limit?: number
		viewer?: string
		instrumental?: boolean
	}
): Promise<SearchResponse> {
	const query = normalizeText(params.query)
	if (!query) {
		throw new HTTPException(400, { message: 'Missing search query' })
	}
	if (query.length > SEARCH_MAX_QUERY_LENGTH) {
		throw new HTTPException(400, { message: 'Search query is too long' })
	}

	const parsedHints = parseSearchHints(query)
	const hints: ParsedSearchHints = {
		instrumental: parsedHints.instrumental,
		lyricPresence: parsedHints.lyricPresence,
	}
	if (typeof params.instrumental === 'boolean') {
		hints.instrumental = params.instrumental
		hints.lyricPresence = params.instrumental ? ['instrumental'] : ['sparse', 'lyric-heavy']
	}

	const [matchesByModality, lexicalMatches] = await Promise.all([
		runQuerySearch(env, query, hints),
		findLexicalTitleMatches(env, query, { viewer: params.viewer, instrumental: hints.instrumental }),
	])

	const fused = fuseMatches(matchesByModality)
	for (const match of lexicalMatches) {
		const boost = match.exact ? SEARCH_LEXICAL_EXACT_BOOST : SEARCH_LEXICAL_PREFIX_BOOST
		const existing = fused.get(match.Id) ?? {
			smolId: match.Id,
			score: 0,
			modalityScores: {},
		}
		existing.score += boost
		existing.modalityScores.title = (existing.modalityScores.title ?? 0) + boost
		fused.set(match.Id, existing)
	}

	const ranked = sortCandidates(fused.values())
	return {
		results: await hydrateRankedCandidates(env, ranked, clampSearchLimit(params.limit), params.viewer),
	}
}

export async function searchSimilarSmols(
	env: Env,
	params: {
		id: string
		refine?: string
		limit?: number
		viewer?: string
	}
): Promise<SearchResponse> {
	const refine = normalizeText(params.refine)
	if (refine.length > SEARCH_MAX_QUERY_LENGTH) {
		throw new HTTPException(400, { message: 'Refinement query is too long' })
	}

	const filter = catalogFilter('Smols', params.viewer)
	const source = await env.SMOL_D1.prepare(`
		SELECT Id, Public
		FROM Smols
		WHERE Id = ? AND ${filter.sql}
	`)
		.bind(params.id, ...filter.bindings)
		.first<{ Id: string; Public: number }>()

	if (!source || source.Public !== 1) {
		throw new HTTPException(404, { message: 'Smol not found' })
	}

	const record = await getStoredSmolRecord(env, params.id)
	if (!isSearchQueryableState(record?.search)) {
		throw new HTTPException(409, { message: 'Search indexing still in progress for this smol' })
	}

	const hints = parseSearchHints(refine)
	const baseCandidates = fuseMatches(await runSimilarSearch(env, params.id, hints))
	baseCandidates.delete(params.id)

	let ranked = baseCandidates
	if (refine) {
		const refinedCandidates = fuseMatches(await runQuerySearch(env, refine, hints))
		refinedCandidates.delete(params.id)
		ranked = blendCandidateMaps(baseCandidates, refinedCandidates, 0.7, 0.3)
	}

	return {
		results: await hydrateRankedCandidates(env, sortCandidates(ranked.values()), clampSearchLimit(params.limit), params.viewer),
	}
}

async function handleQueueMessage(message: Message<SearchQueueMessage>, env: Env): Promise<SearchQueueDisposition> {
	logSearchEvent('search_queue_message_received', {
		type: message.body.type,
		smolId: 'smolId' in message.body ? message.body.smolId : undefined,
		smolCount: message.body.type === 'upsert_batch' ? message.body.smolIds.length : undefined,
		smolIds: message.body.type === 'upsert_batch' ? message.body.smolIds : undefined,
		attempts: message.attempts,
	})

	switch (message.body.type) {
		case 'upsert':
			return await upsertSmolVectors(env, message.body.smolId, message.attempts)

		case 'upsert_batch':
			return await upsertSmolVectorBatch(env, message.body.smolIds, message.attempts)

		case 'finalize': {
			const vectorIds = message.body.vectorIds
			const messageMeta = {
				mutationId: message.body.mutationId,
				sourceHash: message.body.sourceHash,
			}
			const result = await finalizeSmolVectors(env, message.body.smolId, vectorIds, message.attempts, messageMeta)
			if (result.action === 'retry' && message.attempts >= SEARCH_FINALIZE_MAX_ATTEMPTS) {
				// Re-check current state on timeout so a stale finalize never clobbers ready/hidden/newer processing
				const current = await getStoredSmolRecord(env, message.body.smolId)
				if (isStaleFinalizeMessage(current?.search, messageMeta)) {
					return ACK_QUEUE_MESSAGE
				}

				logSearchEvent('search_finalize_timeout', {
					smolId: message.body.smolId,
					attempts: message.attempts,
					vectorIds,
				})

				await setSearchState(env, message.body.smolId, (existing) => {
					if (isStaleFinalizeMessage(existing, messageMeta)) {
						return existing ?? createHiddenSearchState()
					}
					return {
						...(existing ?? createQueuedSearchState()),
						status: 'failed',
						version: SEARCH_INDEX_VERSION,
						indexed_at: existing?.indexed_at,
						vector_ids: vectorIds,
						metadata: existing?.metadata,
						last_error: 'Timed out waiting for Vectorize mutation processing',
						mutation_id: existing?.mutation_id,
						mutation_requested_at: existing?.mutation_requested_at,
					}
				})
				await recordRecoverableSearchFailure(env, 'upsert', message.body.smolId, {
					attempts: message.attempts,
					mutationId: message.body.mutationId,
					reason: 'Timed out waiting for Vectorize mutation processing',
				})
				return ACK_QUEUE_MESSAGE
			}
			return result.action === 'retry'
				? {
					action: 'retry',
					delaySeconds: Math.min(SEARCH_FINALIZE_MAX_DELAY_SECONDS, result.delaySeconds * Math.max(1, message.attempts)),
				}
				: result
		}

		case 'delete':
			logSearchEvent('search_delete_requested', {
				smolId: message.body.smolId,
				vectorIds: message.body.vectorIds ?? getVectorIdsForSmol(message.body.smolId),
			})
			await deleteSmolVectors(env, message.body.smolId, message.body.vectorIds ?? getVectorIdsForSmol(message.body.smolId))
			return ACK_QUEUE_MESSAGE
	}
}

export async function processSearchQueue(batch: MessageBatch<SearchQueueMessage>, env: Env, _ctx: ExecutionContext): Promise<void> {
	for (const message of batch.messages) {
		try {
			const result = await handleQueueMessage(message, env)
			if (result.action === 'retry' || result.action === 'dlq') {
				message.retry({
					delaySeconds: result.delaySeconds,
				})
				continue
			}

			message.ack()
		} catch (error) {
			console.warn('Search queue message failed:', message.body, error)

			if (message.attempts >= SEARCH_FINALIZE_MAX_ATTEMPTS) {
				if (message.body.type === 'delete') {
					// Do NOT ack exhausted deletes — let Queues route them to smol-search-queue-dlq for recovery.
					logSearchEvent('search_delete_routing_to_dlq', {
						smolId: message.body.smolId,
						vectorIds: message.body.vectorIds ?? getVectorIdsForSmol(message.body.smolId),
						attempts: message.attempts,
						error: error instanceof Error ? error.message : String(error),
					})
					message.retry({
						delaySeconds: Math.min(60, Math.max(5, message.attempts * 5)),
					})
					continue
				}

				if (message.body.type === 'upsert_batch') {
					const errMsg = error instanceof Error ? error.message : 'Unknown search indexing failure'
					await Promise.all(message.body.smolIds.map(async (smolId) => {
						await setSearchState(env, smolId, (existing) => ({
							...(existing ?? createQueuedSearchState()),
							status: 'failed',
							version: SEARCH_INDEX_VERSION,
							indexed_at: existing?.indexed_at,
							vector_ids: existing?.vector_ids ?? getVectorIdsForSmol(smolId),
							metadata: existing?.metadata,
							last_error: errMsg,
							mutation_id: existing?.mutation_id,
							mutation_requested_at: existing?.mutation_requested_at,
						}))
						await recordRecoverableSearchFailure(env, 'upsert', smolId, {
							attempts: message.attempts,
							reason: 'Exhausted upsert_batch retries',
							error: errMsg,
						})
					}))
				} else {
					const { smolId } = message.body
					const errMsg = error instanceof Error ? error.message : 'Unknown search indexing failure'
					await setSearchState(env, smolId, (existing) => ({
						...(existing ?? createQueuedSearchState()),
						status: 'failed',
						version: SEARCH_INDEX_VERSION,
						indexed_at: existing?.indexed_at,
						vector_ids: existing?.vector_ids ?? getVectorIdsForSmol(smolId),
						metadata: existing?.metadata,
						last_error: errMsg,
						mutation_id: existing?.mutation_id,
						mutation_requested_at: existing?.mutation_requested_at,
					}))
					await recordRecoverableSearchFailure(env, 'upsert', smolId, {
						attempts: message.attempts,
						reason: `Exhausted ${message.body.type} retries`,
						error: errMsg,
					})
				}
				message.ack()
				continue
			}

			message.retry({
				delaySeconds: Math.min(60, Math.max(5, message.attempts * 5)),
			})
		}
	}
}

export async function processSearchDLQ(batch: MessageBatch<SearchQueueMessage>, env: Env, _ctx: ExecutionContext): Promise<void> {
	for (const message of batch.messages) {
		logSearchEvent('search_dlq_received', {
			type: message.body.type,
			body: message.body,
			attempts: message.attempts,
		})

		if (message.body.type === 'delete') {
			const vectorIds = message.body.vectorIds ?? getVectorIdsForSmol(message.body.smolId)
			try {
				await deleteSmolVectors(env, message.body.smolId, vectorIds)
				await clearRecoverableSearchFailure(env, 'delete', message.body.smolId)
				logSearchEvent('search_dlq_delete_recovered', { smolId: message.body.smolId })
				message.ack()
			} catch (error) {
				const errMsg = error instanceof Error ? error.message : String(error)
				console.error('DLQ delete retry failed:', message.body.smolId, errMsg)
				await recordRecoverableSearchFailure(env, 'delete', message.body.smolId, {
					vectorIds,
					attempts: message.attempts,
					error: errMsg,
				})
				// Do NOT ack a failed DLQ delete recovery — preserve the failure record and signal retry.
				message.retry({ delaySeconds: 60 })
			}
			continue
		}

		if (message.body.type === 'upsert') {
			await recordRecoverableSearchFailure(env, 'upsert', message.body.smolId, {
				attempts: message.attempts,
				reason: 'Exhausted upsert retries routed to DLQ',
			})
		} else if (message.body.type === 'upsert_batch') {
			await Promise.all(uniqueStrings(message.body.smolIds).map((smolId) =>
				recordRecoverableSearchFailure(env, 'upsert', smolId, {
					attempts: message.attempts,
					reason: 'Exhausted upsert_batch retries routed to DLQ',
				})
			))
		} else if (message.body.type === 'finalize') {
			await recordRecoverableSearchFailure(env, 'upsert', message.body.smolId, {
				attempts: message.attempts,
				mutationId: message.body.mutationId,
				reason: 'Exhausted finalize retries routed to DLQ',
			})
		}

		message.ack()
	}
}
