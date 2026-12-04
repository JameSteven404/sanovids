// Video provider abstraction. The queue engine (store/runs.ts) only talks to providers through this interface:
//   submit(request) → remote id (stored on the take) → poll(remote ids) → fetchResult(remote id) → blobs.
// Providers: 'dev' (development mode, the default: the canvasapp gateway code talking to an in-app simulation of
// canvasapp.io.vn — providers/dev/, no network), 'canvasapp' (the real gateway, desktop only — providers/canvasapp/,
// docs/GATEWAY-CANVASAPP.md) and 'mock' (the old demo, providers/mock.ts: only for takes saved before dev mode).
import type { Mode, ModelId, Take, TakeProvider, VideoSettings } from '../core/types'

export type ProviderId = TakeProvider

export interface ProviderAvailability {
  ok: boolean
  /** Vietnamese, shown to the user when ok = false. */
  reason?: string
}

/** What a provider accepts for one model (used for validation and the settings UI). */
export interface ProviderCapabilities {
  model: ModelId
  modes: Mode[]
  durations: number[]
  resolutions: string[]
  ratios: string[]
  maxRefImages: number
  promptLimit: (mode: Mode) => number
  /** Max jobs this provider should run at the same time. */
  maxConcurrency: number
  /** Minimum delay between two poll() calls (ms). 0 = poll every engine tick (local mock). */
  pollIntervalMs: number
}

// ---- What the gateway runs right now (canvasapp /api/video-profiles) — the inspector, the run check, Bảng phát triển ----

/** A video setting the gateway can refuse. */
export type LimitField = 'model' | 'mode' | 'duration' | 'resolution' | 'ratio'

export interface SettingsIssue {
  field: LimitField
  /** Vietnamese, the very text of the submit refusal (canvasapp mapping.profileIssues). */
  reason: string
}

/**
 * What SanoVids knows: 'none' = not read yet (logged out, never asked, the old demo) → no limits; 'server' = read from
 * the gateway; 'fallback' = could not be read → canvasapp's built-in profiles (a guess: MiniMax-H3 locked).
 */
export type LimitsSource = 'none' | 'server' | 'fallback'

/**
 * The gateway's refusals of video settings, from what it last said. Referentially stable while what it decides does
 * not change (a re-read with the same answer keeps the object), so it can key memos.
 */
export interface SettingsLimits {
  source: LimitsSource
  /**
   * A 'server' read young enough that a submit now decides with exactly it (no re-read first): its refusals are
   * certain. False for 'none', 'fallback' and an older read (a submit reads again before deciding).
   */
  firm: boolean
  /**
   * Refusals of `s`, each tagged with its field, in the submit's order. [] for 'none'. Never throws. `refs` = the
   * pictures the job sends (images + frames) when the caller knows them, for a gateway that caps them (SANO).
   */
  issues(s: VideoSettings, refs?: number): SettingsIssue[]
  /**
   * The gateway's own price of `s` in credits from the same read (canvasapp: the profile's options.pricing, what its
   * Run button shows), or null when the read holds none for `s` — SanoVids' table (core/models costOf) applies then.
   * NaN: this gateway prices everything itself and has no price for `s` (SANO's 即梦 tokens): unknown, shown "—",
   * never SanoVids' table. `refs` = the pictures the job sends, when known (SANO prices jobs with references apart).
   * Missing = no prices. Never throws.
   */
  price?(s: VideoSettings, refs?: number): number | null
}

export const NO_LIMITS: SettingsLimits = Object.freeze({ source: 'none' as const, firm: false, issues: () => [] })

/** How the last read of the gateway's settings went (Bảng phát triển, the inspector note, toasts). */
export interface LimitsInfo {
  source: LimitsSource
  /** Local time of the read the current knowledge comes from (null for 'none'). */
  at: number | null
  /** Until when a 'server' read stays firm (null otherwise). */
  firmUntil: number | null
  /** Last read attempt, whatever came of it ('kept' = failed, the earlier read stays). */
  lastAttempt: { at: number; result: 'read' | 'failed' | 'kept' | 'login' } | null
  /** A read is in flight. */
  reading: boolean
}

export const NO_LIMITS_INFO: LimitsInfo = Object.freeze({ source: 'none' as const, at: null, firmUntil: null, lastAttempt: null, reading: false })

/**
 * refreshLimits(): 'fresh' = nothing sent (read recently enough); 'read' = read now; 'failed' = could not be read
 * (canvasapp's fallbacks now apply); 'kept' = could not be read, the earlier read is still used; 'login' = the gateway
 * wants a login; 'unavailable' = the gateway cannot be reached from here (web build).
 */
export type RefreshLimitsResult = 'fresh' | 'read' | 'failed' | 'kept' | 'login' | 'unavailable'

/** How refreshLimits() reads. */
export interface RefreshLimitsOptions {
  /** "Đọc lại": read now whatever the TTL — at most one request every few seconds (a quick second click gets its answer). */
  force?: boolean
  /**
   * What decides the answer has just changed (a login; the simulated site's settings in development mode): read now
   * with a request sent after this call — no few-seconds limit, never a read already in flight. Implies `force`.
   */
  changed?: boolean
}

/** A reference image, in @image_N order. The provider loads the blob from the media store when it needs it. */
export interface JobImage {
  /** 1-based N in @image_N */
  n: number
  assetId: string
  /** Media-store key (IndexedDB) — also the cache key for uploads to a remote provider. */
  imageId: string
  blob?: Blob
}

/** H3 transform frame (primary image of the chosen asset). */
export interface JobFrame {
  assetId: string
  imageId: string
  blob?: Blob
}

/** Everything a provider needs to create one video. Built by the queue engine from the take snapshot. */
export interface JobRequest {
  /** Idempotency key: the take id. The same key must never create two paid jobs. */
  key: string
  takeId: string
  sceneId: string
  /**
   * SanoVids project of the take — never canvasapp's bridge project_id. With sceneId it names the take's video node on
   * the canvasapp bridge canvas (mapping.sceneNodeKey): projects sharing scene ids (Nhân bản dự án, a file imported
   * twice) never share a node.
   */
  sanovidsProjectId: string
  /** "S07" */
  sceneCode: string
  takeNumber: number
  title: string
  color: string
  model: ModelId
  mode: Mode
  duration: number
  resolution: string
  ratio: string
  /**
   * Compiled prompt, sent as written (with @image_N tokens). Never with a reference video: they were retired (0.6.0) —
   * a prompt still holding @video text is refused before anything is sent (canvasapp mapping.validateRequest).
   */
  prompt: string
  /** The scene prompt as typed (display only). */
  rawPrompt: string
  images: JobImage[]
  firstFrame: JobFrame | null
  lastFrame: JobFrame | null
  /** Local time the take started processing (the mock uses it for wall-clock progress). */
  startedAt: number
  /** Take.expectSimulated: queued under SANO's simulator (no fee promised) — sent only while SANO still says so. */
  expectSimulated?: boolean
}

export type RemoteState = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'

export interface RemoteStatus {
  remoteId: string
  state: RemoteState
  /** 0–100 when the provider reports it. */
  progress?: number
  /** Vietnamese error text when state = failed. */
  error?: string
  /**
   * queued / processing only: the provider cannot follow this job right now, and why (Vietnamese) — e.g. it was made
   * with another canvasapp account than the one logged in. The take keeps running; the engine shows the reason as the
   * provider issue until a poll follows every job again.
   */
  waiting?: string
  /** SANO's 即梦 tokens for this job (Take.tokens): withheld while it runs, the final charged once done / failed. */
  tokens?: JobTokens
}

/** Whole tokens SANO's 即梦 wallet holds for a job (`withheld`) and finally took (`charged`; 0 = nothing). */
export interface JobTokens {
  withheld?: number
  charged?: number
}

/** What a job a provider created / found is (submit, recover): its id, SANO's simulator mark, SANO's tokens. */
export interface SubmittedJob {
  remoteId: string
  simulated?: boolean
  tokens?: JobTokens
}

export interface JobResult {
  /** The finished video. Null only for the mock when "record webm" is off (poster only). */
  video: Blob | null
  /** Poster frame. When missing, the engine extracts one from the video. */
  poster?: Blob | null
  /** Release a provider's memory slot after the engine persists/discards this result, including errors/cancel.
   * Optional and idempotent. Call in finally around the whole poster/blob persistence phase, not on HTTP completion.
   */
  release?: () => void
}

/** How much of a finished video has been downloaded (total null = the provider did not say). */
export interface ResultProgress {
  received: number
  total: number | null
}

export interface FetchResultOptions {
  /** Aborted when the take is cancelled / deleted or the project is switched: stop downloading (then it rejects). */
  signal?: AbortSignal
  /** Download progress (throttled by the provider). */
  onProgress?: (p: ResultProgress) => void
}

export interface SubmitOptions {
  /**
   * True once the take was cancelled / deleted in SanoVids. A paying provider checks it before every step and right
   * before the request that creates (and bills) the job; it then gives up with a ProviderError code 'cancelled'.
   */
  isCancelled?: () => boolean
  /**
   * An explicit retry of a take whose earlier submit ended "unknown" (Take.submitUnknown): its first request may have
   * been billed. A paying provider that has no record left to check it against (another computer, cleared storage,
   * written over by another build, trimmed) never sends it again — no record is no proof it was never sent. It fails
   * `uncertain` + `unverifiable` (isSubmitUnverifiable).
   */
  retryOfUnknown?: boolean
}

export interface VideoProvider {
  id: ProviderId
  label: string
  /**
   * Floor the queue engine applies to this provider's poll interval (ms). Omitted = the engine's floor for remote
   * providers (15 s, canvasapp's own site polls every 60 s). Only the in-app dev simulator declares less.
   */
  minPollIntervalMs?: number
  available(): Promise<ProviderAvailability>
  capabilities(model: ModelId): ProviderCapabilities
  /**
   * Create the job (req.key = idempotency key). Errors: code 'cancelled' (see SubmitOptions, nothing was created);
   * `uncertain: true` (see isSubmitUncertain) when the job may exist at the provider although no id came back;
   * also `unverifiable: true` (isSubmitUnverifiable) when an earlier request of that key can no longer be checked.
   * `simulated`: the provider made a sample clip, nothing billed (SANO's simulator) — kept on the take; `tokens`: what
   * SANO's wallet withheld for it (Take.tokens).
   */
  submit(req: JobRequest, opts?: SubmitOptions): Promise<SubmittedJob>
  /**
   * Find the job an earlier submit of `req.key` created (the page closed / reloaded before its id was saved)
   * WITHOUT ever creating one. Null = none known. Optional: without it such takes fail as "unknown". Code 'deferred'
   * = cannot ask from this page now (SANO: outside the SANO app, no usable token, another account): no news, the take
   * stays as it is.
   */
  recover?(req: JobRequest): Promise<SubmittedJob | null>
  /**
   * Synchronous: the account (a key, a hint) its requests go under now; null = not known. Optional (SANO only): a take
   * it sends or looks up is bound to it (Take.account) and only followed — or sent again — under that account.
   */
  account?(): string | null
  /** account() from a read started now (SANO: account() may be 3 s old) — what a take queued now is bound to. */
  freshAccount?(): Promise<string | null>
  /**
   * Synchronous, never a request, never throws: may a request of `key` have reached the provider — the request that
   * creates (bills) its job sent or about to be sent in the same synchronous step, its answer pending or lost, a job
   * known for it, or a record of it trimmed? False only when nothing of `key` can have gone out from here: a submit
   * still before that request then stops at its next isCancelled() check (SubmitOptions) with nothing sent. The engine
   * asks it when a take is cancelled while its submit is on its way (store/runs cancel(): "maybe billed" or not).
   * Optional: without it every such cancel counts as "maybe billed".
   */
  mayHaveSent?(key: string): boolean
  /** Statuses for the given remote ids (ids the provider does not know may be omitted). */
  poll(remoteIds: string[]): Promise<RemoteStatus[]>
  /**
   * The finished video. Errors: code 'too-large' (see isResultTooLarge: never downloadable, do not try again);
   * 'too-slow' (see isResultTooSlow: a connection open past the gateway's time limit that could not continue — a new
   * try would start again from 0 and hit the same limit); 'deferred' (see isResultDeferred: nothing was fetched, too
   * many downloads at once — try later, not a failure).
   */
  fetchResult(remoteId: string, opts?: FetchResultOptions): Promise<JobResult>
  /** Stop a job at the provider when possible. Optional: without it, cancel only stops tracking locally. */
  cancel?(remoteId: string): Promise<void> | void
  /** Forget in-memory state (new project loaded, logout…). */
  reset?(): void
  /**
   * What the gateway refuses right now, from its last answer — synchronous, never a request, never throws. Optional:
   * without it (the old demo) nothing is limited.
   */
  settingsLimits?(): SettingsLimits
  /** How that knowledge was obtained (synchronous). */
  limitsInfo?(): LimitsInfo
  /**
   * Read it again when it is old (TTL-gated: nothing is sent while fresh, or within a minute of a failed attempt);
   * `force` reads now (at most every few seconds); `changed` after a login / a change of the site's settings (no
   * limit). Shares one request with a submit's own read. Never throws.
   */
  refreshLimits?(opts?: RefreshLimitsOptions): Promise<RefreshLimitsResult>
}

/** Error with a machine-readable code, thrown by providers. */
export class ProviderError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
  }
}

/** submit() gave up because the take was cancelled before the job was created (nothing was billed). */
export const isSubmitCancelled = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'cancelled'

/**
 * submit() sent nothing and asks to be tried again later (code 'deferred'; e.g. canvasapp's bridge canvas has no room
 * until a running job ends): the engine puts the take back in the queue and waits a poll interval before starting
 * another take of that provider. Nothing was billed.
 */
export const isSubmitDeferred = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'deferred'

/** fetchResult() refused a video bigger than SanoVids can take (1 GB): trying again gives the same answer. */
export const isResultTooLarge = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'too-large'

/**
 * fetchResult() stopped a download that stayed open past the gateway's time limit (60 min per connection) and could
 * not continue where it stopped (no Range): another try from 0 would hit the same limit — do not try again.
 */
export const isResultTooSlow = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'too-slow'

/** fetchResult() fetched nothing and asks to be tried later (too many downloads at once): not a failed download. */
export const isResultDeferred = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'deferred'

/**
 * submit() failed in a way that leaves it UNKNOWN whether the provider created (and billed) the job — e.g. the
 * connection broke after the request was sent. Such a take must never be submitted again under a new key.
 */
export const isSubmitUncertain = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { uncertain?: unknown }).uncertain === true

/**
 * An uncertain submit (isSubmitUncertain) of a key that was sent before, whose earlier request can no longer be
 * checked — e.g. the provider's job list no longer reaches back to it, or several jobs could be it. It may have been
 * billed, so the provider never sends that key again; only a NEW take (new key, the user's explicit choice) can run.
 */
export const isSubmitUnverifiable = (e: unknown): boolean => isSubmitUncertain(e) && (e as { unverifiable?: unknown }).unverifiable === true

/**
 * Provider fields of a take (provider, remoteId, charged, framesSnapshot, imageKeysSnapshot) now live on `Take`
 * itself (core/types.ts) and are defaulted by migrateTake.
 * @deprecated use `Take`.
 */
export type RunTake = Take

/** Provider that runs a take ('mock' = the old demo, for takes saved before providers existed). */
export const providerOf = (t: Pick<Take, 'provider'>): ProviderId => t.provider ?? 'mock'
