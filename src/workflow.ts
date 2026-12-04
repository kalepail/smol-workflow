import { assertActiveAccount } from './utils/account-status'
import { markGenerationFailed, updatePendingSmol } from './utils/pending-smols'
import { isModerated } from './utils/moderation'
import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent, WorkflowStepConfig } from 'cloudflare:workers';
import type { SmolDurableObject } from './do';
import { pixellab } from './ai/pixellab';
import { resolveCoverPrompt } from './ai/cover-prompt';
import { IMAGE_DESCRIBE_MODEL, imageDescribe } from './ai/cf';
import { generateLyrics, shouldIncludeDescriptionInLyrics, type GeneratedLyricsResponse } from './ai/aisonggenerator';
import {
	canBypassSongwriterWithIntent,
	finalizeSongText,
	resolveQuickTitle,
	resolveSongIntentWithMeta,
	resolveStylesSource,
	SONG_INTENT_MODEL,
} from './ai/song-intent';
import { checkNSFW, isNsfwBlocked, normalizeNsfwResult } from './ai/nsfw';
import { NonRetryableError } from 'cloudflare:workflows';
import { purgeCacheByTags } from './utils/cache';
import { artistSmolsCacheTag, playlistCacheTag } from './utils/cache-tags';
import { generateOrReuseSongs, isValidMusicProvider, normalizeMusicProvider } from './utils/songs';
import { isDurableObjectId } from './utils/durable-object-id';
import { isWorkflowNotFoundError } from './utils/workflow-errors';
import { createHiddenSearchState, createQueuedSearchState, queueSearchIndexingById } from './utils/search';
import { refundGenerationQuota } from './utils/quota';

/**
 * Smol Generation Workflow
 *
 * Generates a "smol" combining:
 * - AI-generated pixel art (via Pixellab)
 * - Image description (via Cloudflare Workers AI)
 * - Lyrics, title, and style tags (via AISG lyrics route / Workers AI fallback)
 * - NSFW classification (Workers AI Clef 27B + cover PNG, fail-closed; NSFW_PROVIDER rollback)
 * - Music generation:
 *   - Primary: AISG v6 (2 tracks, split submit + paginated discovery + bounded poll + swap validation)
 *   - Explicit or Automatic Fallback: ElevenLabs Music v2.5 via Cloudflare AI Gateway BYOK (1 track, direct to R2)
 */

const config: WorkflowStepConfig = {
	retries: {
		limit: 5,
		delay: '10 second',
		backoff: 'exponential',
	},
	timeout: '5 minutes',
};

// Non-stream step results are capped at 1 MiB. Leave headroom for encoding.
const MAX_RETRY_SNAPSHOT_BYTES = 900 * 1024;

/**
 * Reduce restored retry state to the fields `run` and `generateOrReuseSongs`
 * read, as a plain JSON value safe to persist as a step result.
 */
export function toRetrySnapshot(restored: WorkflowSteps | null | undefined, retry_id: string): WorkflowSteps | null {
	if (!restored?.payload) {
		return null;
	}

	const snapshot = JSON.parse(JSON.stringify({
		payload: restored.payload,
		image_base64: restored.image_base64,
		description: restored.description,
		lyrics: restored.lyrics,
		nsfw: restored.nsfw,
		song_ids: restored.song_ids,
		songs: restored.songs,
		requested_provider: restored.requested_provider,
		active_provider: restored.active_provider,
		actual_provider: restored.actual_provider,
		fallback_from: restored.fallback_from,
		fallback_reason: restored.fallback_reason,
		generation_meta: restored.generation_meta,
		pipeline_meta: restored.pipeline_meta,
		provider_attempt: restored.provider_attempt,
		original_fingerprints: restored.original_fingerprints,
		quota_reservation_id: restored.quota_reservation_id,
		quota_day_key: restored.quota_day_key,
		quota_provider: restored.quota_provider,
	})) as WorkflowSteps;

	if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > MAX_RETRY_SNAPSHOT_BYTES) {
		console.warn('Retry snapshot too large for a step result; regenerating image', retry_id);
		snapshot.image_base64 = undefined;
	}
	if (!snapshot.image_base64) {
		// A regenerated cover was never described or moderated: drop what was derived from the old one.
		snapshot.description = undefined;
		snapshot.nsfw = undefined;
	}

	return snapshot;
}

/**
 * The predecessor's cover as base64 from R2 (`${id}.png`, written by the image step), for retries
 * restored from KV detail, which carries `image: true` instead of the bytes. `undefined` when the PNG
 * is missing or too large for a step result; an R2 error throws so the step retries.
 */
async function readPredecessorCover(env: Env, retryId: string): Promise<string | undefined> {
	const object = await env.SMOL_BUCKET.get(`${retryId}.png`);
	if (!object || object.size <= 0 || object.size * 4 / 3 > MAX_RETRY_SNAPSHOT_BYTES) {
		return undefined;
	}
	return Buffer.from(await object.arrayBuffer()).toString('base64');
}

export async function persistSmolAndPlaylistD1(params: {
	env: Env;
	id: string;
	title: string;
	tags: string[];
	song1: string;
	song2: string | null;
	address: string;
	isSearchPublic: boolean;
	isInstrumental: boolean;
	requestedProvider: MusicProvider;
	actualProvider: MusicProvider | null;
	playlist?: string;
}): Promise<void> {
	const {
		env,
		id,
		title,
		tags,
		song1,
		song2,
		address,
		isSearchPublic,
		isInstrumental,
		requestedProvider,
		actualProvider,
		playlist,
	} = params;

	const db = env.SMOL_D1;
	const statements = [db.prepare(`
		INSERT INTO Smols (Id, Title, Song_1, Song_2, Address, Public, Instrumental,
			Requested_Provider, Actual_Provider, Tags)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
		WHERE NOT EXISTS (SELECT 1 FROM AccountStatus WHERE address = ?5 AND status <> 'active')
			AND NOT EXISTS (SELECT 1 FROM ContentModeration WHERE target_id = ?1 AND status IN ('held', 'removed'))
		ON CONFLICT (Id) DO UPDATE SET Tags = COALESCE(Smols.Tags, excluded.Tags)
	`).bind(id, title, song1, song2, address, isSearchPublic, isInstrumental, requestedProvider, actualProvider, JSON.stringify(tags))];
	if (playlist) {
		statements.push(db.prepare(`
			INSERT OR IGNORE INTO Playlists (Id, Title)
			SELECT ?1, ?2 WHERE changes() > 0
		`).bind(id, playlist));
	}
	statements.push(
		db.prepare("UPDATE GenerationReceipts SET status = 'published' WHERE smol_id = ?1 AND EXISTS (SELECT 1 FROM Smols WHERE Id = ?1)").bind(id),
		db.prepare('DELETE FROM PendingSmols WHERE id = ?1 AND EXISTS (SELECT 1 FROM Smols WHERE Id = ?1)').bind(id),
	);
	const [published] = await db.batch(statements);
	if (!published.meta.changes) throw new NonRetryableError('Generation publication blocked');
}

export class Workflow extends WorkflowEntrypoint<Env, WorkflowParams> {
	async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
		try {
			return await this.runGeneration(event, step);
		} catch (error) {
			await step.do('record failed generation', config, () => markGenerationFailed(this.env.SMOL_D1, event.instanceId))
				.catch(() => console.warn('Could not record generation failure', event.instanceId));
			throw error;
		}
	}

	private async runGeneration(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep) {
		let retry_steps: WorkflowSteps | undefined;
		const initialPayload = event.payload;
		let payload: WorkflowParams = { ...initialPayload };

		const { retry_id, override_provider } = initialPayload;

		// =====================================================================
		// STEP 1: Load retry state (if this is a retry)
		// =====================================================================
		if (retry_id) {
			const restoredSteps = await step.do(
				'retry workflow',
				config,
				async () => {
					let restored: WorkflowSteps | null | undefined;

					if (isDurableObjectId(retry_id)) {
						try {
							const retry_doid = this.env.DURABLE_OBJECT.idFromString(retry_id);
							const retry_stub = this.env.DURABLE_OBJECT.get(retry_doid);

							restored = await retry_stub.getSteps() as WorkflowSteps;
						} catch (err) {
							console.warn('Retry DO lookup failed, falling back to KV', retry_id, err);
						}
					}

					if (!restored?.payload) {
						restored = await this.env.SMOL_KV.get(retry_id, 'json') as WorkflowSteps | null;
					}
					if (restored?.payload && !restored.image_base64) {
						restored = { ...restored, image_base64: await readPredecessorCover(this.env, retry_id) };
					}

					return toRetrySnapshot(restored, retry_id);
				}
			);

			retry_steps = restoredSteps ?? undefined;

			// Retry can be started by anyone; attribution intentionally stays
			// with the original smol creator from the saved payload.
			const restoredProvider = isValidMusicProvider(retry_steps?.payload?.provider)
				? retry_steps!.payload!.provider
				: isValidMusicProvider(retry_steps?.requested_provider)
					? retry_steps!.requested_provider
					: undefined;
			const effectiveProvider = isValidMusicProvider(override_provider)
				? override_provider
				: restoredProvider ?? normalizeMusicProvider(initialPayload.provider);

			const { retry_id: _droppedRetryId, override_provider: _droppedOverride, ...restoredCleanPayload } = retry_steps?.payload ?? {};
			payload = {
				...initialPayload,
				...restoredCleanPayload,
				provider: effectiveProvider,
				retry_id,
				...(isValidMusicProvider(override_provider) ? { override_provider } : {}),
			};
		} else {
			payload = {
				...payload,
				provider: normalizeMusicProvider(payload.provider),
			};
		}

		const {
			address,
			prompt,
			playlist,
			public: is_public = true,
			instrumental: is_instrumental = false,
		} = payload;
		const requested_provider = normalizeMusicProvider(payload.provider);
		const quota_reservation_id = initialPayload.quota_reservation_id ?? retry_steps?.quota_reservation_id;
		const quota_day_key = initialPayload.quota_day_key ?? retry_steps?.quota_day_key;
		const quota_provider = initialPayload.quota_provider ?? retry_steps?.quota_provider;
		const quota_reuse_only = initialPayload.quota_reuse_only === true;
		const ownsFreshReservation = Boolean(
			quota_reservation_id
			&& quota_reservation_id === event.instanceId
			&& !quota_reuse_only
		);

		if (!address) {
			throw new NonRetryableError('Missing address: unable to start workflow without user authentication');
		}

		if (!prompt) {
			throw new NonRetryableError('Missing prompt: please provide a description for your smol');
		}

		if (!isDurableObjectId(event.instanceId)) {
			throw new NonRetryableError(`Invalid workflow instance ID: ${event.instanceId}`);
		}

		const doid = this.env.DURABLE_OBJECT.idFromString(event.instanceId);
		const stub = this.env.DURABLE_OBJECT.get(doid);

		const persistedPayload: WorkflowParams = {
			address,
			prompt,
			public: is_public,
			instrumental: is_instrumental,
			...(playlist ? { playlist } : {}),
			provider: requested_provider,
		};

		let image_base64: string;
		let description: string;
		let lyrics: AiSongGeneratorLyrics;
		let nsfw: NormalizedNsfwResult;
		const pipeline_meta: PipelineMeta = {
			...(retry_steps?.pipeline_meta ?? {}),
			v: 1,
			steps_ms: { ...(retry_steps?.pipeline_meta?.steps_ms ?? {}) },
		};
		const persistPipelineMeta = async () => {
			const doStub = stub as unknown as {
				saveSteps?: (entries: Record<string, unknown>) => Promise<void>;
				saveStep: (step: string, data: unknown, options?: { persistMedia?: boolean }) => Promise<void>;
			};
			if (typeof doStub.saveSteps === 'function') {
				await doStub.saveSteps({ pipeline_meta });
			} else {
				await doStub.saveStep('pipeline_meta', pipeline_meta, { persistMedia: false });
			}
		};

		try {
			await step.do('save payload', config, async () => {
				await assertActiveAccount(this.env.SMOL_D1, address);
				await updatePendingSmol(this.env.SMOL_D1, event.instanceId, { status: 'running' });
				await stub.saveStep('payload', persistedPayload);
				const doStub = stub as unknown as {
					saveSteps?: (entries: Record<string, unknown>) => Promise<void>;
				};
				if ((quota_reservation_id || quota_day_key || quota_provider) && typeof doStub.saveSteps === 'function') {
					await doStub.saveSteps({
						...(quota_reservation_id ? { quota_reservation_id } : {}),
						...(quota_day_key ? { quota_day_key } : {}),
						...(quota_provider ? { quota_provider } : {}),
					});
				}
			});

			// =====================================================================
			// STEP 2: Generate image (or reuse from retry)
			// =====================================================================
			const imageReused = Boolean(retry_steps?.image_base64);
			const coverPromptMode: 'distill' | 'raw' = this.env.COVER_PROMPT_MODE === 'raw' ? 'raw' : 'distill';
			let distilledCoverPrompt: string | undefined;
			let freshCoverMeta: PipelineCoverMeta | undefined;
			const imageStart = Date.now();
			if (retry_steps?.image_base64) {
				image_base64 = retry_steps.image_base64;
			} else {
				const imageStepResult = await step.do(
					'generate image',
					{
						...config,
						retries: {
							...config.retries,
							limit: 6, // ~10 min with exponential backoff
						},
					} as WorkflowStepConfig,
					async () => {
						if (!this.env.PIXELLAB_KEY) {
							throw new NonRetryableError('Missing Pixellab API key');
						}
						if (coverPromptMode === 'raw') {
							const b64 = await pixellab(this.env, prompt, 'pixflux', { legacy: true });
							return {
								image_base64: b64,
								cover_meta: { mode: 'raw' as const, prompt_chars: prompt.length },
							};
						}
						const cover = await resolveCoverPrompt(this.env, prompt, is_instrumental, event.instanceId);
						const b64 = await pixellab(this.env, cover.prompt, 'pixflux', { seed: cover.seed });
						return {
							image_base64: b64,
							cover_prompt: cover.prompt,
							cover_meta: {
								mode: 'distill' as const,
								source: cover.source,
								kind: cover.kind,
								...(cover.flags.length ? { flags: cover.flags } : {}),
								prompt_chars: cover.prompt.length,
								ms: cover.ms,
							},
						};
					}
				);

				// Backward-compatible with pre-deploy cached workflow checkpoints that stored image_base64 directly as a string.
				if (typeof imageStepResult === 'string') {
					image_base64 = imageStepResult;
				} else {
					image_base64 = imageStepResult.image_base64;
					distilledCoverPrompt = imageStepResult.cover_prompt;
					freshCoverMeta = imageStepResult.cover_meta;
				}
			}
			const imageMs = Date.now() - imageStart;
			if (!imageReused) {
				pipeline_meta.steps_ms!.image = imageMs;
				if (freshCoverMeta) {
					pipeline_meta.cover = freshCoverMeta;
				}
			}
			console.log(JSON.stringify({
				event: 'workflow_step_image',
				smol_id: event.instanceId,
				reused: imageReused,
				...(freshCoverMeta ? {
					cover_mode: freshCoverMeta.mode,
					...(freshCoverMeta.source ? { cover_source: freshCoverMeta.source } : {}),
					...(freshCoverMeta.kind ? { cover_kind: freshCoverMeta.kind } : {}),
				} : {}),
				ms: imageMs,
			}));

			await step.do('save generated image', config, async () => {
				await stub.saveStep('image_base64', image_base64);
				await updatePendingSmol(this.env.SMOL_D1, event.instanceId, { image: true });
			});

			// =====================================================================
			// STEP 3: Describe image (or reuse from retry)
			// =====================================================================
			const describeReused = Boolean(retry_steps?.description);
			const describeStart = Date.now();
			description = retry_steps?.description || await step.do('describe image', config, async () => {
				return await imageDescribe(this.env, image_base64, distilledCoverPrompt ?? prompt);
			});
			const describeMs = Date.now() - describeStart;
			if (!describeReused) {
				pipeline_meta.steps_ms!.describe = describeMs;
			}
			console.log(JSON.stringify({
				event: 'workflow_step_describe',
				smol_id: event.instanceId,
				reused: describeReused,
				model: IMAGE_DESCRIBE_MODEL,
				ms: describeMs,
			}));

			await step.do('save image description', config, () => stub.saveStep('description', description));

			// =====================================================================
			// STEP 4: Generate lyrics / title / style (or reuse from retry)
			// =====================================================================
			// The song-intent call runs beside the songwriter and never throws (null -> deterministic).
			// The completeness check runs on the FINAL object that is stored and sent to the providers.
			const lyricsReused = Boolean(retry_steps?.lyrics);
			const lyricsStepStart = Date.now();
			if (retry_steps?.lyrics) {
				lyrics = retry_steps.lyrics;
			} else {
				const lyricsStepResult = await step.do('generate lyrics', config, async () => {
					// Intent-first routing (~1.7s): skip the paid frontier songwriter on `user_lyrics` and
					// `instrumental` prompts when intent already supplies validated lyrics + styles (plus
					// an explicit or quick-generated title).
					const intentRes = await resolveSongIntentWithMeta(this.env, prompt, is_instrumental, event.instanceId);
					const intent = intentRes.merged;

					let usedDescription = false;
					let generated: { res: GeneratedLyricsResponse; ms: number };
					const canBypass = canBypassSongwriterWithIntent(intent, prompt, is_instrumental);
					if (canBypass) {
						const bypassStart = Date.now();
						const quickTitle = intent.title ? null : await resolveQuickTitle(this.env, prompt, is_instrumental);
						const effectiveTitle = intent.title ?? quickTitle;
						if (effectiveTitle) {
							const bypassMs = Date.now() - bypassStart;
							const modelId = quickTitle ? SONG_INTENT_MODEL : 'intent-only';
							generated = {
								res: {
									title: effectiveTitle,
									lyrics: '',
									style: intent.styles ?? [],
									service: 'song-intent',
									model: modelId,
									meta: {
										service: 'song-intent',
										model: modelId,
										aisg_attempts: 0,
										cf_attempts: quickTitle ? 1 : 0,
										ms: bypassMs,
									},
								},
								ms: bypassMs,
							};
						} else {
							usedDescription = shouldIncludeDescriptionInLyrics(prompt, description, is_instrumental);
							const lyricsStart = Date.now();
							const res = await generateLyrics(this.env, prompt, {
								description,
								instrumental: is_instrumental,
								smolId: event.instanceId,
							});
							generated = { res, ms: Date.now() - lyricsStart };
						}
					} else {
						usedDescription = shouldIncludeDescriptionInLyrics(prompt, description, is_instrumental);
						const lyricsStart = Date.now();
						const res = await generateLyrics(this.env, prompt, {
							description,
							instrumental: is_instrumental,
							smolId: event.instanceId,
						});
						generated = { res, ms: Date.now() - lyricsStart };
					}

					const finalizeOpts = { preferSongwriterStyles: generated.res.service === 'cloudflare-ai' };
					const final = finalizeSongText(generated.res, intent, prompt, is_instrumental, finalizeOpts);

					const missingLyrics = !is_instrumental && !final.lyrics.trim();
					if (!final.title || missingLyrics || final.style.length < 2) {
						const missing = [
							!final.title && 'title',
							missingLyrics && 'lyrics',
							final.style.length < 2 && 'style',
						].filter(Boolean).join(', ');
						throw new Error(`Lyrics generation incomplete (missing: ${missing}). Try a different prompt.`);
					}

					const rawLyricsMeta = generated.res.meta;
					const lyricsMeta: PipelineLyricsMeta = {
						...(rawLyricsMeta?.service ?? generated.res.service ? { service: rawLyricsMeta?.service ?? generated.res.service } : {}),
						...(rawLyricsMeta?.model ?? generated.res.model ? { model: rawLyricsMeta?.model ?? generated.res.model } : {}),
						...(rawLyricsMeta?.aisg_attempts !== undefined ? { aisg_attempts: rawLyricsMeta.aisg_attempts } : {}),
						...(rawLyricsMeta?.cf_attempts !== undefined ? { cf_attempts: rawLyricsMeta.cf_attempts } : {}),
						...(rawLyricsMeta?.fallbacks?.length ? { fallbacks: rawLyricsMeta.fallbacks } : {}),
						used_description: usedDescription,
						prompt_chars: prompt.trim().length,
						...(Array.isArray(generated.res.style) && generated.res.style.length ? { songwriter_style: generated.res.style } : {}),
						ms: rawLyricsMeta?.ms ?? generated.ms,
					};
					const intentMeta: PipelineIntentMeta = {
						source: intentRes.source,
						mode: intent.mode,
						vocal_gender: intent.vocal_gender,
						exclusions: intent.exclusions,
						styles_source: resolveStylesSource(generated.res, intent, is_instrumental, finalizeOpts),
						...(intentRes.rawStyles?.length ? { raw_styles: intentRes.rawStyles } : {}),
						ms: intentRes.ms,
					};

					return {
						lyrics: final,
						lyrics_meta: lyricsMeta,
						intent_meta: intentMeta,
					};
				});

				// Backward-compatible with pre-deploy cached workflow checkpoints that stored AiSongGeneratorLyrics directly.
				if ('lyrics_meta' in lyricsStepResult && lyricsStepResult.lyrics) {
					lyrics = lyricsStepResult.lyrics;
					pipeline_meta.lyrics = lyricsStepResult.lyrics_meta;
					pipeline_meta.intent = lyricsStepResult.intent_meta;
				} else {
					lyrics = lyricsStepResult as unknown as AiSongGeneratorLyrics;
				}
			}
			const lyricsStepMs = Date.now() - lyricsStepStart;
			if (!lyricsReused) {
				pipeline_meta.steps_ms!.lyrics = lyricsStepMs;
			}
			console.log(JSON.stringify({
				event: 'workflow_step_lyrics',
				smol_id: event.instanceId,
				reused: lyricsReused,
				...(pipeline_meta.lyrics?.service ? { service: pipeline_meta.lyrics.service } : {}),
				...(pipeline_meta.lyrics?.model ? { model: pipeline_meta.lyrics.model } : {}),
				...(pipeline_meta.lyrics?.aisg_attempts !== undefined ? { aisg_attempts: pipeline_meta.lyrics.aisg_attempts } : {}),
				...(pipeline_meta.lyrics?.cf_attempts !== undefined ? { cf_attempts: pipeline_meta.lyrics.cf_attempts } : {}),
				fallback_count: pipeline_meta.lyrics?.fallbacks?.length ?? 0,
				used_description: pipeline_meta.lyrics?.used_description ?? false,
				...(pipeline_meta.intent?.source ? { intent_source: pipeline_meta.intent.source } : {}),
				...(pipeline_meta.intent?.mode ? { intent_mode: pipeline_meta.intent.mode } : {}),
				ms: lyricsStepMs,
			}));

			await step.do('save generated lyrics', config, async () => {
				await stub.saveStep('lyrics', lyrics);
				await updatePendingSmol(this.env.SMOL_D1, event.instanceId, { title: lyrics.title });
				await persistPipelineMeta();
			});

			// =====================================================================
			// STEP 5: Check NSFW, always normalized fail-closed. A retry reuses the stored verdict
			// ONLY when every moderated input (cover, description, lyrics) was reused unchanged;
			// any regenerated input is re-classified so it never inherits a stale safe verdict.
			// =====================================================================
			const reusedAllModerationInputs = Boolean(retry_steps?.image_base64 && retry_steps?.description && retry_steps?.lyrics);
			const nsfwReused = retry_steps?.nsfw !== undefined && reusedAllModerationInputs;
			const nsfwProvider: 'clef' | 'llama-guard' = this.env.NSFW_PROVIDER === 'llama-guard' ? 'llama-guard' : 'clef';
			const nsfwStart = Date.now();
			nsfw = nsfwReused
				? normalizeNsfwResult(retry_steps!.nsfw)
				: await step.do('check nsfw', config, async () => {
					return await checkNSFW(this.env, prompt, description, lyrics.lyrics ?? '', image_base64);
				});
			const nsfwMs = Date.now() - nsfwStart;
			pipeline_meta.nsfw = {
				provider: nsfwReused && pipeline_meta.nsfw?.provider ? pipeline_meta.nsfw.provider : nsfwProvider,
				reused: nsfwReused,
				ms: nsfwReused && pipeline_meta.nsfw?.ms !== undefined ? pipeline_meta.nsfw.ms : nsfwMs,
			};
			if (!nsfwReused) {
				pipeline_meta.steps_ms!.nsfw = nsfwMs;
			}
			console.log(JSON.stringify({
				event: 'workflow_step_nsfw',
				smol_id: event.instanceId,
				reused: nsfwReused,
				provider: pipeline_meta.nsfw.provider,
				safe: nsfw.safe,
				categories: nsfw.categories,
				...(nsfw.unknown ? { unknown: true } : {}),
				ms: nsfwMs,
			}));

			await step.do('save nsfw check', config, async () => {
				await stub.saveStep('nsfw', nsfw);
				await persistPipelineMeta();
				await assertActiveAccount(this.env.SMOL_D1, address);
				if (await isModerated(this.env.SMOL_D1, event.instanceId)) throw new NonRetryableError('Generation blocked by moderation');
			});
		} catch (err) {
			// Refund a fresh reservation ONLY if a pre-music step failed permanently before
			// any music provider call was dispatched (never on test SuspendSignal or inherited claims).
			if (ownsFreshReservation && !(err instanceof Error && err.name === 'SuspendSignal')) {
				await step.do('refund quota on pre-music failure', config, async () => {
					await refundGenerationQuota(this.env, {
						address,
						reservationId: quota_reservation_id!,
						dayKey: quota_day_key,
						reason: 'pre_music_step_failed',
					});
				}).catch(() => {});
			}
			throw err;
		}

		// =====================================================================
		// STEP 6: Generate or reuse songs (AISG v6 2-track / ElevenLabs 1-track)
		// =====================================================================
		const musicStart = Date.now();
		const musicOutcome = await generateOrReuseSongs({
			env: this.env,
			stub,
			step,
			config,
			smolId: event.instanceId,
			address,
			quotaReservationId: quota_reservation_id,
			quotaDayKey: quota_day_key,
			quotaProvider: quota_provider,
			quotaReuseOnly: quota_reuse_only,
			retry_id,
			retry_steps,
			prompt,
			description,
			lyrics,
			is_public,
			is_instrumental,
			requested_provider,
			override_provider,
		});
		const musicMs = Date.now() - musicStart;

		const {
			songs,
			song_ids,
			active_provider,
			actual_provider,
			fallback_from,
			fallback_reason,
			generation_meta,
			music_meta,
		} = musicOutcome;

		pipeline_meta.steps_ms!.music = musicMs;
		pipeline_meta.music = {
			...(music_meta ?? { provider: actual_provider, reused: musicOutcome.reused_songs }),
			ms: musicMs,
		};
		console.log(JSON.stringify({
			event: 'workflow_step_music',
			smol_id: event.instanceId,
			requested_provider,
			actual_provider,
			...(fallback_from ? { fallback_from } : {}),
			...(fallback_reason ? { fallback_reason } : {}),
			reused: musicOutcome.reused_songs,
			...(pipeline_meta.music.task_id ? { task_id: pipeline_meta.music.task_id } : {}),
			...(pipeline_meta.music.gateway_log_id ? { gateway_log_id: pipeline_meta.music.gateway_log_id } : {}),
			...(pipeline_meta.music.el_pacing_source ? { el_pacing_source: pipeline_meta.music.el_pacing_source } : {}),
			...(pipeline_meta.music.swapped ? { swapped: true } : {}),
			ms: musicMs,
		}));

		if (songs.length < 1 || !songs[0]?.music_id) {
			throw new NonRetryableError('Workflow produced no playable songs');
		}

		const isSearchPublic = isNsfwBlocked(nsfw) ? false : is_public;

		// =====================================================================
		// STEP 7A: Publish durable detail KV + D1 Smols/Playlists (checkpointed)
		// Preserves any newer existing search revision on step replay.
		// =====================================================================
		await step.do('publish smol', config, async () => {
			await assertActiveAccount(this.env.SMOL_D1, address);
			if (await isModerated(this.env.SMOL_D1, event.instanceId)) throw new NonRetryableError('Generation publication blocked');
			const song1 = songs[0].music_id;
			const song2 = songs.length > 1 && songs[1]?.music_id ? songs[1].music_id : null;

			const existingKv = await this.env.SMOL_KV.get(event.instanceId, 'json') as WorkflowSteps | null;
			const preservedSearch = existingKv?.search
				?? (isSearchPublic ? createQueuedSearchState() : createHiddenSearchState());

			// Write durable detail KV BEFORE D1 so GET /:id immediately sees KV once D1 row exists
			await this.env.SMOL_KV.put(event.instanceId, JSON.stringify({
				payload: persistedPayload,
				image: true,
				description,
				lyrics,
				nsfw,
				song_ids,
				songs,
				requested_provider,
				active_provider,
				actual_provider,
				...(fallback_from ? { fallback_from } : {}),
				...(fallback_reason ? { fallback_reason } : {}),
				generation_meta,
				pipeline_meta,
				search: preservedSearch,
			}));
			await persistPipelineMeta();

			// Write D1 Smols row + conflict-safe Playlist insert in one batch (pre- and post-migration safe)
			await persistSmolAndPlaylistD1({
				env: this.env,
				id: event.instanceId,
				title: lyrics.title,
				tags: lyrics.style ?? [],
				song1,
				song2,
				address,
				isSearchPublic,
				isInstrumental: is_instrumental,
				requestedProvider: requested_provider,
				actualProvider: actual_provider,
				playlist,
			});
		});

		// =====================================================================
		// STEP 7B: Enqueue search indexing (separate retryable checkpoint, fail-loud!)
		// Retries if KV record is not yet visible so enqueue never silently skips sending.
		// =====================================================================
		if (isSearchPublic) {
			await step.do('enqueue search indexing', config, async () => {
				const queued = await queueSearchIndexingById(this.env, event.instanceId);
				if (!queued) {
					throw new Error(`Search indexing enqueue skipped: KV record not yet visible for ${event.instanceId}`);
				}
			});
		}

		// =====================================================================
		// STEP 7C: Retire ONLY positively identified UNPUBLISHED, TERMINAL retry state
		// Never deletes any existing published D1 Smols row, its playlists/likes,
		// its detail KV, its search index, any active/still-running source workflow's
		// assets, or any shared/active MP3s.
		// Fails closed on D1 or Workflow status read errors.
		// =====================================================================
		if (retry_id && retry_id !== event.instanceId) {
			await step.do('cleanup retry state', config, async () => {
				// 1. Positively verify retry_id is NOT published in D1 (do NOT swallow D1 errors!)
				const publishedRow = await this.env.SMOL_D1.prepare(
					`SELECT Id FROM Smols WHERE Id = ?1`
				)
					.bind(retry_id)
					.first<{ Id: string }>();

				if (publishedRow) {
					// Published row exists (whether minted or unminted): preserve D1 row,
					// likes, mixtape/playlist references, KV detail, search vectors, and image.
					return;
				}

				// 2. Positively verify source workflow is NOT still active/complete before retiring its assets
				if (typeof this.env.WORKFLOW?.get === 'function') {
					try {
						const sourceInstance = await this.env.WORKFLOW.get(retry_id);
						const sourceStatus = await sourceInstance.status();
						if (sourceStatus.status !== 'errored' && sourceStatus.status !== 'terminated') {
							// Source is still running or already completed — never delete its KV/image/DO!
							return;
						}
					} catch (err) {
						if (!isWorkflowNotFoundError(err)) {
							// Indeterminate workflow lookup error: fail closed & retry step
							throw err;
						}
					}
				}

				// Confirmed unpublished, terminal/missing transient retry state: retire KV, image, and DO.
				await this.env.SMOL_KV.delete(retry_id);
				await this.env.SMOL_BUCKET.delete(`${retry_id}.png`);

				if (isDurableObjectId(retry_id)) {
					const retry_doid = this.env.DURABLE_OBJECT.idFromString(retry_id);
					const retry_stub = this.env.DURABLE_OBJECT.get(retry_doid);
					await retry_stub.setToFlush();
				}
			});
		}

		// =====================================================================
		// STEP 7D: Batched cache purge + schedule new DO flush alarm LAST
		// =====================================================================
		await step.do('finalize workflow', config, async () => {
			const purgeTags = new Set<string>();
			if (isSearchPublic) {
				purgeTags.add('public-smols');
				purgeTags.add(artistSmolsCacheTag(address));
			}
			if (playlist) {
				purgeTags.add(await playlistCacheTag(playlist));
			}

			if (purgeTags.size) {
				await purgeCacheByTags([...purgeTags]);
			}
			await stub.setToFlush();
		});

		return [
			persistedPayload,
			image_base64,
			description,
			lyrics,
			nsfw,
			song_ids,
			songs,
		];
	}
}
