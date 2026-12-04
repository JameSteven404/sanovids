// Takes (generation attempts) and the job queue. Not undoable.
// The queue engine talks to video providers only through providers/types.ts (VideoProvider):
//   queued → submit(request) → remoteId stored on the take → poll(remoteIds) → fetchResult → putBlob → completed.
// New takes run on 'dev' (development mode: the canvasapp gateway code against an in-app simulation, providers/dev)
// or, when chosen in the desktop app, on the real canvasapp gateway (docs/GATEWAY-CANVASAPP.md). Both are remote
// providers here (no resubmission, recovery, download retries); only their poll floor differs. The old demo ('mock')
// only runs takes saved before development mode existed.
//
// One engine per project across tabs/windows: only the tab holding the Web Lock `sanovids-engine:<projectId>`
// (store/engineLock.ts) submits and polls; other tabs just show the takes they reload from storage (store/persist.ts)
// and try again every few seconds, so one of them takes over when the running tab closes. Taking over first syncs
// with storage (persist registers `beforeTakeover`), then adopts what the previous tab left running:
//   demo jobs restart from the queue; remote jobs with a remote id resume polling; a remote job without one (the
//   page closed while it was being submitted, or before its id was saved) is looked up at the provider
//   (provider.recover: finds the job without ever creating one) and resumes when found; otherwise it is marked failed
//   with UNKNOWN_SUBMIT_ERROR — it is NEVER submitted again by itself (that could pay twice).
// Paying once per take: the take id is the idempotency key (client_request_id). A remote take whose submit ended
// "unknown" (UNKNOWN_SUBMIT_ERROR) is re-sent only by an explicit retry(takeId), as THE SAME take (same key; the
// provider looks for the job first, and sends again only when it can prove no job was created — otherwise the take
// fails with UNVERIFIABLE_SUBMIT_ERROR and only a NEW take, "Tạo lại", can run). A take cancelled before its job
// was created is never billed (submit checks isCancelled before posting). A take cancelled WHILE its request may have
// reached the provider (its POST out or its answer lost — the provider says so: mayHaveSent — or a request of an
// earlier page) stays "maybe billed" (submitUnknown) until that request ends: job id → kept on the cancelled take;
// answer lost → the cancelled take keeps the "unknown" text, so its "Chạy lại" is the same-key retry (or "Tạo lại"),
// never a silent new take; nothing sent → unmarked. Meanwhile "Chạy lại" waits (requestInFlight), and the request treats
// the take as cancelled even once another project is open (outcomes reach the take when that project is opened again,
// also one that came while a switch was replacing the runs: lateOutcome). A "maybe billed" take is never part of
// "Dọn job lỗi/đã huỷ" (clearableTakes), and a run of its scene says so first (check(): maybeBilledRunWarning — also
// paidCancelledRunWarning for a cancelled take whose job exists: billed, still made there, not followed here).
// A finished remote video that fails to download is retried, never failed at once (only a video over the gateway's
// size cap, or one whose download outlived
// the gateway's time limit without being able to continue, is: another try gives the same end). Its download reports
// progress (store/takeTransfers) and stops when the take is cancelled / deleted or the project is switched
// (fetchAborts) — not counted as a failure. remoteVideoReady() tells the UI a running take's video is already made
// (and paid): "Huỷ" then asks first (actions.cancelTake).
// Imported takes ("Nhập job", importTakes: jobs made on canvasapp's own page) are born `processing` with their remote
// id: the engine only polls and downloads them, never submits them, and they do not take a submit slot (concurrency).
// check() / enqueue() also skip a scene whose settings the gateway surely refuses now (providers providerLimits: a
// recent /api/video-profiles read) and only warn on a guess or an older read; retry(takeId) of an "unknown" take never
// goes through check() (it may only find its existing job), and every submit validates again with fresh profiles.
//
// Credits (docs/SPEC-v2.md §9): `credits`/`spent` are the local DEMO wallet of the old demo (play money). Only takes
// run on the mock provider were charged to it (take.charged) — new takes never are: 'dev' takes bill the simulated
// account and 'canvasapp' takes the user's own account, both read in store/credits (useCreditInfo()). New runs data
// start at DEMO_CREDITS_DEFAULT (1000); saved balances are kept as they are.
// Engine events for other stores (e.g. store/credits refreshes the real balance after a canvasapp job):
//   onRunEvent(listener) → unsubscribe; events { type: 'submitted' | 'completed' | 'failed' | 'cancelled', takeId, provider }.
// (store/credits re-reads the balance of the active gateway after its jobs.)
import { create } from 'zustand'
import { compileScene, imageKey, imageSlotsFor, sceneCode, takeCode } from '../core/compile'
import { cleanTakeFileName } from '../core/fileNames'
import { newId } from '../core/ids'
import { costOf, isModelId, MODELS, usesRefs } from '../core/models'
import { isForeignTake, migrateTake, parkForeignTake } from '../core/migrate'
import { runBlockReason } from '../core/runRules'
import type { Asset, ModelId, Scene, Size, Take, XY } from '../core/types'
import { chargedDemo, DEMO_CREDITS_DEFAULT, formatCreditNumber, formatCredits } from '../lib/credits'
import { useDownloadPrefs } from '../lib/downloads'
import { putBlob } from '../lib/imageStore'
import { activeProviderId, CANVASAPP_RETIRED_REASON, canvasappRetired, getProvider, providerBlockedReason, providerLimits, registerProvider, sanoGatewayProvider, useProviderLimits } from '../providers'
import { decodeRemoteId } from '../providers/canvasapp/mapping'
import { useDevAccess } from '../providers/devAccess'
import type { SiteJobClaim, SiteTakeDraft } from '../providers/canvasapp/siteJobs'
import { jobRefCount, settingsRunBlock, settingsRunWarning, takeCost } from '../providers/limits'
import { SANO_LOGIN_TEXT, SANO_LOGIN_WAIT, SANO_OTHER_ACCOUNT, SANO_OTHER_ACCOUNT_WAIT, SANO_UNAVAILABLE } from '../providers/sano'
import type { SanoBalance, SanoGatewayProvider } from '../providers/sano/gateway'
import { createMockProvider, DEFAULT_MOCK_SETTINGS, parseMockSettings, type MockSettings } from '../providers/mock'
import { posterFromVideo } from '../providers/poster'
import {
  isResultDeferred,
  isResultTooLarge,
  isResultTooSlow,
  isSubmitCancelled,
  isSubmitDeferred,
  isSubmitUncertain,
  isSubmitUnverifiable,
  providerOf,
  type JobFrame,
  type JobImage,
  type JobRequest,
  type JobTokens,
  type ProviderId,
  type RemoteStatus,
  type SubmittedJob,
  type VideoProvider,
} from '../providers/types'
import { browserLocks, createEngineLock, engineLockName, type LockManagerLike } from './engineLock'
import { clearTakeTransfer, clearTakeTransfers, reportTakeTransfer } from './takeTransfers'
import { clampSize, useProject } from './project'

export type { MockSettings, MockSpeed } from '../providers/mock'
export { DEMO_CREDITS_DEFAULT } from '../lib/credits'

/** importTakes: what was imported, and why the other drafts were not. */
export interface ImportTakesResult {
  takeIds: string[]
  skipped: { jobId: string; code: 'project-changed' | 'scene-gone' | 'in-project' | 'claimed' }[]
}

export interface ImportTakesInput {
  /** The project the drafts were made for: another one open now → nothing imported, nothing claimed. */
  projectId: string
  provider: 'dev' | 'canvasapp'
  drafts: SiteTakeDraft[]
  /** The adapter's claimSiteJobs (checked against its ledger right now); returns the accepted keys (take ids). */
  claim: (claims: SiteJobClaim[]) => string[]
}

export interface EnqueueResult {
  queued: number
  cost: number
  skipped: { sceneId: string; reason: string }[]
  error?: string
}

export interface SceneRunCheck {
  sceneId: string
  ok: boolean
  reason: string | null
  cost: number
  warnings: string[]
}

/** A provider-level problem (e.g. canvasapp session expired). Running takes are kept and polling resumes later. */
export interface ProviderIssue {
  provider: ProviderId
  code: string
  message: string
  at: number
}

/** ProviderIssue.code while running takes' jobs cannot be followed (RemoteStatus.waiting: another account's jobs…). */
export const JOB_UNREACHABLE = 'job-unreachable'

export interface RunsState {
  takes: Take[]
  /** DEMO credits (play money, local). Never the user's real canvasapp balance — see store/credits. */
  credits: number
  /** Demo credits spent (net of refunds). */
  spent: number
  mock: MockSettings
  /** Last provider problem while polling (null = all good). UI may show it; cleared by the next successful poll. */
  providerIssue: ProviderIssue | null
  /**
   * This tab has queued/running takes but another tab/window of the same project runs the queue (Web Lock held
   * there): progress shown here comes from that tab's saves. UI may say "Đang chạy ở một tab/cửa sổ khác".
   */
  engineElsewhere: boolean

  loadRuns: (data: { takes: Take[]; credits: number; spent: number } | null) => void
  /** Validate scenes before running (used by the confirm dialog). */
  check: (sceneIds: string[]) => SceneRunCheck[]
  enqueue: (sceneIds: string[]) => EnqueueResult
  cancel: (takeId: string) => void
  /**
   * Run a take again. A remote take that failed with UNKNOWN_SUBMIT_ERROR is re-queued AS IS (same take id = same
   * idempotency key: the provider first looks for the job it may already have created, so it is never paid twice);
   * any other take → a new take of its scene (enqueue).
   */
  retry: (takeId: string) => EnqueueResult | null
  /**
   * "Nhập job": takes for jobs made on canvasapp's own page (siteJobActions). Synchronous: drafts whose scene is gone
   * or whose job a take of this provider already tracks are dropped, the rest claimed (`claim`, the adapter's ledger)
   * and only the accepted ones added — `processing` with their remote id (polled, downloaded, never submitted).
   */
  importTakes: (input: ImportTakesInput) => ImportTakesResult
  toggleStar: (takeId: string) => void
  removeTake: (takeId: string) => void
  /** Delete takes (cancelling running ones); folder nodes forget them. */
  removeTakes: (takeIds: string[]) => void
  /** Canvas positions of take nodes (null = back to auto placement). */
  setTakePositions: (positions: Record<string, XY | null>) => void
  /** Canvas sizes of take nodes (null = default size). */
  setTakeSizes: (sizes: Record<string, Size | null>) => void
  /** File name of a take's video (sanitized; null / empty = back to the default "S01_T1 - title"). */
  setTakeFileName: (takeId: string, name: string | null) => void
  setMock: (patch: Partial<MockSettings>) => void
  /** Add demo credits (Settings "+100"). */
  addCredits: (n: number) => void
  /** Settings "Đặt lại credit demo": demo balance back to DEMO_CREDITS_DEFAULT (1000), spent 0. */
  resetDemoCredits: () => void
}

// ---------------------------------------------------------------------------------------------
// Engine events (for other stores; kept here as a listener list so nothing has to import them back)
// ---------------------------------------------------------------------------------------------

export type RunEventType = 'submitted' | 'completed' | 'failed' | 'cancelled'

export interface RunEvent {
  type: RunEventType
  takeId: string
  provider: ProviderId
}

const runListeners = new Set<(e: RunEvent) => void>()

/**
 * Listen to take lifecycle events: 'submitted' (the provider accepted the job: a remote id exists — for canvasapp
 * the account may have been charged), 'completed', 'failed', 'cancelled'. Returns the unsubscribe function.
 * Listeners run synchronously after the store was updated; their errors are swallowed (never break the engine).
 */
export function onRunEvent(listener: (e: RunEvent) => void): () => void {
  runListeners.add(listener)
  return () => {
    runListeners.delete(listener)
  }
}

function emitRun(type: RunEventType, take: Pick<Take, 'id' | 'provider'>) {
  const e: RunEvent = { type, takeId: take.id, provider: providerOf(take) }
  for (const l of [...runListeners]) {
    try {
      l(e)
    } catch {
      /* a listener's problem is not the queue's */
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Engine state (module level, not persisted)
// ---------------------------------------------------------------------------------------------

const TICK_MS = 200
/** Floor for remote providers, whatever they declare (canvasapp's own site polls every 60 s). */
const MIN_REMOTE_POLL_MS = 15_000
/** Hard cap of jobs running at once for remote providers (canvasapp: MAX_CONCURRENCY). */
export const MAX_REMOTE_CONCURRENCY = 10

let engine: ReturnType<typeof setInterval> | null = null
/** Takes whose submit() is in flight. */
const submitting = new Set<string>()
/** Takes whose result is being downloaded / rendered. */
const fetching = new Set<string>()
/** Takes just queued (enqueue) whose account is being read: not started before they are bound to it. */
const binding = new Set<string>()
/** Providers with a poll() in flight. */
const polling = new Set<ProviderId>()
const lastPoll = new Map<ProviderId, number>()
/** Back-off after poll errors: provider → time before which we don't poll again. */
const pollPausedUntil = new Map<ProviderId, number>()
/** A submit was deferred (provider: "try later", nothing sent): provider → time before which no queued take starts. */
const startPausedUntil = new Map<ProviderId, number>()
const pollFailures = new Map<ProviderId, number>()
/** Bumped by loadRuns: async work started for a previous project is ignored. */
let generation = 0
/** Takes whose submit (or recovery) this engine started since the last loadRuns: never "adopted" as left over. */
const ownedHere = new Set<string>()
/** Look-ups their provider deferred (no news): take id → time before which recoverTake does not ask again. */
const recoverAt = new Map<string, number>()
/** Finished remote videos whose download failed: take id → failures so far / time before which not to retry. */
const fetchFailures = new Map<string, number>()
const fetchRetryAt = new Map<string, number>()
/**
 * Downloads in flight: take id → the controller of THAT download (cancel / delete / loadRuns abort it). Compared by
 * identity: an older download's clean-up never touches a newer one of the same take.
 */
const fetchAborts = new Map<string, AbortController>()

/**
 * A request of a remote take still on its way: its submit (submitTake) or the look-up of an earlier one (recoverTake).
 * Kept by take id across loadRuns — a reload or another project opened does not stop a request already sent; a take
 * reloaded while its submit is on its way gets a look-up beside it (both are kept, each removed when it ends).
 *   kind:     'submit' (this session sends it: its provider knows whether its POST may have gone out, mayHaveSent) or
 *             'recover' (the look-up of a request of an earlier page / engine: it may have gone out).
 *   provider: the provider instance it went to (a new one — "Xoá dữ liệu máy chủ giả lập" — knows nothing of it).
 *   stopped:  the take was cancelled / deleted meanwhile. The provider gives up before posting even once another
 *             project is open (isCancelled can no longer see the take there), and what the request still learns is
 *             kept for the take (lateOutcome).
 *   marked:   that cancel marked the take "maybe billed" (submitUnknown, see cancel()); undone when the submit ends
 *             with nothing sent.
 */
interface Flight {
  kind: 'submit' | 'recover'
  projectId: string
  pid: ProviderId
  /** Set once the provider is known (getProvider may throw: then nothing went out). */
  provider: VideoProvider | null
  stopped: boolean
  marked: boolean
}
const inFlight = new Map<string, Set<Flight>>()

function startFlight(id: string, kind: Flight['kind'], projectId: string, pid: ProviderId): Flight {
  const flight: Flight = { kind, projectId, pid, provider: null, stopped: false, marked: false }
  inFlight.set(id, (inFlight.get(id) ?? new Set()).add(flight))
  return flight
}
function endFlight(id: string, flight: Flight) {
  const all = inFlight.get(id)
  if (all?.delete(flight) && !all.size) inFlight.delete(id)
}

/**
 * Cancelling a running remote take without a job id: may its request have reached the provider (→ "maybe billed")?
 * A request of an earlier page / another tab's engine, or the look-up of one (recoverTake), may have: yes. This
 * session's own submit: its provider tells (mayHaveSent) — one still before its POST stops at its next isCancelled()
 * check with nothing sent, so the take is not marked (a mark it did not earn would turn its "Chạy lại" into a look-up
 * that, with no record of a request, can only end "Tạo lại" — after an app restart, say). A provider that cannot tell: yes.
 */
export function mayHaveBeenSent(takeId: string): boolean {
  const flights = [...(inFlight.get(takeId) ?? [])]
  if (!flights.length) return true
  return flights.some((f) => {
    if (f.kind === 'recover') return true
    if (!f.provider) return false // getProvider threw: nothing went out
    try {
      return f.provider.mayHaveSent?.(takeId) ?? true
    } catch {
      return true
    }
  })
}

/**
 * What the request of a take cancelled while it was on its way learned (see Flight.stopped): its job id; its answer was
 * lost ("không rõ" / unverifiable text); or nothing was sent / it was refused (nothing created) — `unmark`: the mark its
 * own cancel put on the take goes (a take "maybe billed" by an earlier request keeps it).
 */
type LateOutcome =
  | { kind: 'job'; remoteId: string; simulated?: true; tokens?: JobTokens }
  | { kind: 'uncertain'; error: string }
  | { kind: 'nothing-sent'; unmark: boolean }

/** What a take keeps of a job its provider gave: the id, SANO's simulator mark (a sample clip, nothing billed), its tokens. */
const jobOf = (j: SubmittedJob): { remoteId: string; simulated?: true; tokens?: JobTokens } => ({
  remoteId: j.remoteId,
  ...(j.simulated ? { simulated: true as const } : {}),
  ...(j.tokens ? { tokens: j.tokens } : {}),
})

/**
 * Tokens SANO's wallet will withhold for takes queued here and not taken by SANO yet (no job id): the balance SANO last
 * said does not count them. Simulator takes and takes without a price (NaN) cost nothing here.
 */
export function sanoPendingTokens(takes: readonly Take[]): number {
  return takes
    .filter((t) => providerOf(t) === 'sano-gateway' && (t.status === 'queued' || t.status === 'processing') && !t.remoteId && !t.simulated && !t.expectSimulated)
    .reduce((sum, t) => sum + (Number.isFinite(t.cost) ? t.cost : 0), 0)
}

/** SANO's wallet a new run is checked against: null = nothing to check (simulator, no wallet: Ark), undefined = not read. */
export function sanoRunWallet(): SanoBalance | null | undefined {
  // the registered provider: the one its takes are sent with (the app's is sanoGatewayProvider())
  const p = getProvider('sano-gateway') as Partial<SanoGatewayProvider>
  return p.mode?.() === 'simulator' || !p.balance ? null : p.balance()
}

/** Why a SANO run of `needed` tokens cannot go when `left` are available (NaN = balance not read; needed NaN = no price). */
export function sanoShortText(needed: number, left: number): string {
  if (!Number.isFinite(left)) return 'Chưa đọc được số dư token 即梦 — mở lại hộp Chạy để đọc.'
  if (!Number.isFinite(needed)) return 'Máy chủ SanoVids chưa có giá token cho cảnh đã chọn — mở lại hộp Chạy để đọc bảng giá.'
  return `Không đủ token 即梦: cần ${formatCredits(needed, 'sano')}, còn ${formatCredits(Math.max(0, left), 'sano')}.`
}

/**
 * Which outcome wins when two requests of a take report (a submit and the look-up beside it): what is known best. The
 * take's own submit proving nothing went out (`by` 'submit') outranks a look-up that found nothing: that look-up was
 * started beside it (runs reloaded while it was on its way), was looking for that very submit and reports after it
 * (the canvasapp adapter's recover waits for a submit of the key in flight).
 */
const LATE_RANK: Record<LateOutcome['kind'], number> = { 'nothing-sent': 0, uncertain: 1, job: 2 }
const lateRank = (o: LateOutcome, by: Flight['kind']) => (o.kind === 'nothing-sent' && by === 'submit' ? 1.5 : LATE_RANK[o.kind])
/**
 * Every outcome of a request of a cancelled / deleted take, kept by take id until its project's runs are loaded again
 * (this session): put on the take then — again, if it was already. A change made to the open runs can still be thrown
 * away: a switch to another project writes them (persist: flush) BEFORE it loads the next one, so an outcome that
 * comes in between (same generation, same project open) reaches only runs that are about to be replaced. Putting it
 * on again is harmless (applyLateOutcome only changes a cancelled take that still has no job id).
 */
const lateOutcomes = new Map<string, { projectId: string; outcome: LateOutcome; by: Flight['kind'] }>()

/**
 * A request of this take (its submit, or the look-up of an earlier one) is still on its way — also one started before
 * the runs were reloaded. Its outcome is not known yet: "Chạy lại" waits for it (requestInFlightText), whatever the take
 * shows (a take cancelled meanwhile shows "Đã huỷ" at once).
 */
export function requestInFlight(takeId: string): boolean {
  const projectId = useProject.getState().project.id
  const current = (pid: ProviderId) => {
    try {
      return getProvider(pid)
    } catch {
      return null
    }
  }
  return [...(inFlight.get(takeId) ?? [])].some((f) => f.projectId === projectId && !!f.provider && current(f.pid) === f.provider)
}

/** "Chạy lại" / retry() while requestInFlight(take): nothing new is sent before that request's outcome is known. */
export const requestInFlightText = (pid: ProviderId): string =>
  pid === 'sano-gateway'
    ? 'Lần gửi trước của take này chưa xong — SanoVids đang chờ máy chủ SanoVids trả lời. Đợi vài giây rồi bấm lại.'
    : `Lần gửi trước của take này chưa xong — SanoVids đang chờ ${pid === 'dev' ? 'canvasapp giả lập' : 'canvasapp'} trả lời (có thể đã trừ ${pid === 'dev' ? 'credit dev' : 'credit'}). Đợi vài giây rồi bấm lại.`

/**
 * What check() reads from the takes of `sceneIds` (the newest take of each: its "maybe billed" / paid-cancelled warning),
 * as one string: a view that keeps check()'s result re-checks when it changes (RunConfirmDialog), not on every progress.
 */
export function checkTakesKey(takes: readonly Take[], sceneIds: readonly string[]): string {
  const wanted = new Set(sceneIds)
  const newest = new Map<string, Take>()
  for (const t of takes) if (wanted.has(t.sceneId) && t.number > (newest.get(t.sceneId)?.number ?? -Infinity)) newest.set(t.sceneId, t)
  return [...newest.values()].map((t) => `${t.id}|${t.status}|${t.remoteId ?? ''}|${t.submitUnknown ? 1 : 0}|${t.error ?? ''}`).join('\n')
}

/**
 * check() warning (the run dialog's row) of a scene whose newest take may already be billed (isUncertainSubmit): a run
 * of the scene is a NEW take (new key) that may pay again — that take's own "Chạy lại" looks its job up first, unless
 * its earlier request can no longer be checked (`unverifiable`: then only the gateway's own history tells).
 */
export function maybeBilledRunWarning(label: string, pid: ProviderId, unverifiable: boolean): string {
  if (pid === 'sano-gateway') {
    const recovery = unverifiable
      ? 'SanoVids không kiểm tra được — xem lịch sử job trên web SanoVids trước'
      : `“Chạy lại” trên ${label} tìm job cũ trước khi gửi`
    return `${label}: chưa rõ kết quả lần gửi trước — ${recovery}; chạy ở đây là take MỚI, chi phí lượt chạy mới theo chế độ SANO xác nhận khi chạy.`
  }
  const credit = pid === 'dev' ? 'credit dev' : 'credit'
  if (unverifiable) {
    const where = pid === 'dev' ? 'Bảng phát triển › Job & đơn nạp' : 'lịch sử credit trên canvasapp.io.vn'
    return `${label}: lần gửi trước có thể đã bị trừ ${credit} (SanoVids không kiểm tra được) — xem ${where} trước; chạy ở đây là take MỚI, có thể trừ thêm.`
  }
  return `${label}: lần gửi trước không rõ đã bị trừ ${credit} chưa — “Chạy lại” trên ${label} tìm job cũ trước khi gửi; chạy ở đây là take MỚI, có thể trừ thêm.`
}

/**
 * check() warning of a scene whose newest take was cancelled in SanoVids although its job exists at the gateway (a job
 * id: cancelled while running, or its answer came after "Huỷ"): that job was billed and goes on there — SanoVids does
 * not follow it any more (a canvasapp cancel is local) — so a run of the scene is a NEW take that pays again.
 */
export function paidCancelledRunWarning(label: string, pid: ProviderId): string {
  if (pid === 'sano-gateway') {
    return `${label}: đã huỷ trong SanoVids nhưng job đã gửi sang máy chủ SanoVids — video của job đó xem trên web SanoVids; chạy ở đây là take MỚI, chi phí lượt chạy mới theo chế độ SANO xác nhận khi chạy.`
  }
  return pid === 'dev'
    ? `${label}: đã huỷ trong SanoVids nhưng job đã gửi sang canvasapp giả lập (đã trừ credit dev) — job vẫn còn trong Bảng phát triển; chạy ở đây là take MỚI, trừ thêm credit dev.`
    : `${label}: đã huỷ trong SanoVids nhưng job đã gửi sang canvasapp (đã trừ credit) — video của job đó vẫn tải được trên canvasapp.io.vn (phiên “SanoVids bridge”); chạy ở đây là take MỚI, trừ thêm credit.`
}

/**
 * The remote job of this running take is finished (so paid) and SanoVids is downloading its video, or waits to try
 * again: cancelling the take now drops a video that exists. Read at click time (not a store value).
 */
export function remoteVideoReady(takeId: string): boolean {
  return fetching.has(takeId) || fetchAborts.has(takeId) || fetchRetryAt.has(takeId) || fetchFailures.has(takeId)
}

/** Error of a take cancelled in SanoVids ("Huỷ"). */
const CANCELLED_ERROR = 'Đã huỷ'

/**
 * Error of a remote take whose submit ended without a job id although the request may have reached the provider
 * (connection lost while sending, or the page closed / reloaded meanwhile): whether it was billed is unknown.
 */
export const UNKNOWN_SUBMIT_ERROR =
  'Không rõ yêu cầu đã tới canvasapp hay chưa (mất kết nối, hoặc trang bị đóng/tải lại đúng lúc đang gửi). Kiểm tra trên canvasapp.io.vn trước khi chạy lại để không trả credit hai lần.'
/** The same for a development-mode take: the simulated site never sent anything to canvasapp.io.vn. */
export const DEV_UNKNOWN_SUBMIT_ERROR =
  'Không rõ yêu cầu đã tới canvasapp giả lập hay chưa (mất kết nối, hoặc trang bị đóng/tải lại đúng lúc đang gửi). Xem tab “Job & đơn nạp” của Bảng phát triển trước khi chạy lại để không trả credit dev hai lần.'
/** The same for a SANO take: sending it again uses the same idempotency key (the take id), so SANO keeps one job. */
export const SANO_UNKNOWN_SUBMIT_ERROR =
  'Không rõ yêu cầu đã tới máy chủ SanoVids hay chưa (mất kết nối, hoặc trang bị đóng/tải lại đúng lúc đang gửi). Bấm “Thử lại”: SanoVids gửi lại đúng take này nên máy chủ SanoVids không tạo — và không tính tiền — job thứ hai.'

/** UNKNOWN_SUBMIT_ERROR in the words of the take's provider ('dev': the Bảng phát triển, not canvasapp.io.vn). */
export const unknownSubmitError = (pid: ProviderId): string =>
  pid === 'dev' ? DEV_UNKNOWN_SUBMIT_ERROR : pid === 'sano-gateway' ? SANO_UNKNOWN_SUBMIT_ERROR : UNKNOWN_SUBMIT_ERROR

/**
 * Error of a retried "unknown" take whose earlier request can no longer be checked (isSubmitUnverifiable: the job list
 * no longer reaches back to it, several jobs could be it, or its record is gone): it may have been billed, so the
 * provider never sends it again — only a NEW take ("Tạo lại", actions.rerunTake) can run, by the user's explicit choice.
 */
export const UNVERIFIABLE_SUBMIT_ERROR =
  'Không kiểm tra được lần gửi trước của take này nữa — canvasapp có thể đã nhận và trừ credit. SanoVids sẽ không gửi lại take này. Xem lịch sử credit và phiên “SanoVids bridge” trên canvasapp.io.vn; muốn thử lại thì bấm “Tạo lại” để tạo một take MỚI (nếu lần trước đã bị trừ thì sẽ trừ thêm một lần).'
/** The same for a development-mode take (the simulated site; nothing went to canvasapp.io.vn). */
export const DEV_UNVERIFIABLE_SUBMIT_ERROR =
  'Không kiểm tra được lần gửi trước của take này nữa — canvasapp giả lập có thể đã nhận và trừ credit dev. SanoVids sẽ không gửi lại take này. Xem tab “Job & đơn nạp” và Lịch sử credit trong Bảng phát triển; muốn thử lại thì bấm “Tạo lại” để tạo một take MỚI (nếu lần trước đã bị trừ thì sẽ trừ thêm credit dev một lần).'
/** UNVERIFIABLE_SUBMIT_ERROR in the words of the take's provider. */
export const unverifiableSubmitError = (pid: ProviderId): string => (pid === 'dev' ? DEV_UNVERIFIABLE_SUBMIT_ERROR : UNVERIFIABLE_SUBMIT_ERROR)
const UNVERIFIABLE_PREFIX = 'Không kiểm tra được lần gửi trước'
const isUnknownSubmitError = (error: string) =>
  error === UNKNOWN_SUBMIT_ERROR ||
  error === DEV_UNKNOWN_SUBMIT_ERROR ||
  error === SANO_UNKNOWN_SUBMIT_ERROR ||
  error === UNVERIFIABLE_SUBMIT_ERROR ||
  error === DEV_UNVERIFIABLE_SUBMIT_ERROR

/**
 * A remote take whose submit outcome is unknown (UNKNOWN_SUBMIT_ERROR, no job id): it may have been billed, so it is
 * only ever re-sent as THE SAME take (retry: same key, the job is looked up first) — never as a new take.
 */
export function isUncertainSubmit(t: Pick<Take, 'provider' | 'remoteId' | 'status' | 'error' | 'submitUnknown'>): boolean {
  if (providerOf(t) === 'mock' || (t.remoteId ?? null) || (t.status !== 'failed' && t.status !== 'cancelled')) return false
  return !!t.submitUnknown || hasUncertainSubmitText(t.error)
}

/** Takes saved before `submitUnknown` existed: recognised by their error text (current and earlier wordings). */
export function hasUncertainSubmitText(error: string | null | undefined): boolean {
  return !!error && (error.startsWith('Không rõ yêu cầu đã tới canvasapp') || error === SANO_UNKNOWN_SUBMIT_ERROR || error.includes('không trả mã job') || error.startsWith(UNVERIFIABLE_PREFIX))
}

/**
 * A "maybe billed" take whose earlier request can no longer be checked (UNVERIFIABLE_SUBMIT_ERROR): retrying it as
 * the same take cannot help — its rerun is "Tạo lại", a NEW take the user chooses explicitly (actions.rerunTake).
 */
export function isUnverifiableSubmit(t: Pick<Take, 'provider' | 'remoteId' | 'status' | 'error' | 'submitUnknown'>): boolean {
  return isUncertainSubmit(t) && !!t.error && t.error.startsWith(UNVERIFIABLE_PREFIX)
}

/** A finished remote video could not be downloaded after several tries (it is paid: re-running pays again). */
export const downloadFailedError = (detail: string, pid: ProviderId = 'canvasapp'): string => {
  const why = detail.trim().replace(/\.?$/, '.')
  if (pid === 'sano-gateway') {
    return `Video đã tạo xong trên máy chủ SanoVids nhưng SanoVids không tải về được: ${why} Lấy video trực tiếp trên web SanoVids — chi phí lượt chạy mới theo chế độ SANO xác nhận khi chạy.`
  }
  return pid === 'dev'
    ? `Video đã tạo xong trên canvasapp giả lập (đã trừ credit dev) nhưng SanoVids không tải về được: ${why} Xem job trong Bảng phát triển (tab “Job & đơn nạp”, “Nhật ký”) — chạy lại cảnh sẽ trừ credit dev lần nữa.`
    : `Video đã tạo xong trên canvasapp (đã trừ credit) nhưng SanoVids không tải về được: ${why} Tải video trực tiếp trên canvasapp.io.vn (phiên “SanoVids bridge”) — chạy lại cảnh sẽ trừ credit lần nữa.`
}

/** Download tries of a finished remote video: retried after these delays, then the take fails. */
const FETCH_RETRY_MS = [30_000, 60_000, 120_000, 300_000]
/** The gateway had no room for one more download (nothing fetched): asked again after this, not counted as a try. */
const FETCH_DEFERRED_MS = 15_000

// ---- engine ownership (one tab per project) ----
let lockManagerOverride: LockManagerLike | null | undefined
const engineLock = createEngineLock(() => (lockManagerOverride === undefined ? browserLocks() : lockManagerOverride))
/** While another tab holds the engine lock, try again this often (it is released when that tab idles or closes). */
const LOCK_RETRY_MS = 3000
let lockRetry: ReturnType<typeof setTimeout> | null = null
let acquiring = false

export interface EngineHooks {
  /** False = this tab must not run jobs (e.g. its copy of the project is stale). Checked before starting and every tick. */
  mayRun?: () => boolean
  /**
   * Called after this tab got the engine lock and before it runs anything: bring the open project up to date with
   * storage (another tab may have run jobs meanwhile). Resolve false to give the lock back without running.
   */
  beforeTakeover?: (projectId: string) => Promise<boolean>
  /** Persist the enqueue-time account even after project close; return the IDs whose binding committed. */
  accountBound?: (projectId: string, takeIds: readonly string[], account: string) => Promise<readonly string[] | void>
}
let hooks: EngineHooks = {}

/** Registered by store/persist.ts (kept as a hook: persist imports this store). */
export function setEngineHooks(next: EngineHooks): void {
  hooks = next
}

/** Tests / embedding: the lock manager to use (null = no Web Locks API → this tab owns the engine; undefined = the browser's). */
export function setEngineLockManager(m: LockManagerLike | null | undefined): void {
  stopEngine()
  lockManagerOverride = m
}

/** Whether this tab currently runs the queue of the open project. */
export function ownsEngine(): boolean {
  return !!engine && engineLock.held() === engineLockName(useProject.getState().project.id)
}

// Before restarting to install an app update, updateActions.installNow holds new submits (queued takes stay queued;
// polling, recovery and downloads go on) and waits until sendingCount() is 0, so no submit is cut half-way.
let submitHold = false

/** Stop (true) / allow again (false) starting queued takes. Not saved: a restart starts with submits allowed. */
export function holdNewSubmits(on: boolean): void {
  submitHold = on === true
}

/**
 * Why a SANO take waits here, or null: outside the SANO app (Electron, the public web build, SANO's /sanovids/ in a
 * plain tab), no usable SANO token (not signed in, refused), or its job is another SANO account's (Take.account).
 * Such a take is no work here (engine, lock, restart, update): never sent, polled, downloaded, looked up or failed — it
 * keeps its state and goes on by itself once it can (the engine wakes on the gateway's signal: useProviderLimits.subscribe
 * below). In the words of a take that waits (the queue's banner), not of the Run refusal.
 */
export const parkedReason = (t: Pick<Take, 'provider' | 'account' | 'accountBindingPending'>): string | null => {
  // canvasapp is gone (D270): its old takes keep their state and remote id, never polled / sent while locked.
  if (providerOf(t) === 'canvasapp' && canvasappRetired()) return CANVASAPP_RETIRED_REASON
  if (providerOf(t) === 'sano-gateway' && t.accountBindingPending) return 'Chờ xác minh tài khoản lúc bấm Chạy; nếu không thể xác minh, hãy huỷ take rồi chạy lại.'
  const why = providerOf(t) === 'sano-gateway' ? providerBlockedReason('sano-gateway', t.account) : null
  return why === SANO_LOGIN_TEXT ? SANO_LOGIN_WAIT : why === SANO_OTHER_ACCOUNT ? SANO_OTHER_ACCOUNT_WAIT : why
}

export const cannotRunHere = (t: Pick<Take, 'provider' | 'account' | 'accountBindingPending'>): boolean => !!parkedReason(t)

/** Parked with no request of its own on its way: one whose POST / download is still out keeps the engine (and the lock). */
const noWorkHere = (t: Take): boolean => cannotRunHere(t) && !submitting.has(t.id) && !fetching.has(t.id)

/** A running remote take whose submit has no remote id yet: it is being sent right now. */
export const isSendingTake = (t: Take): boolean => t.status === 'processing' && providerOf(t) !== 'mock' && !remoteIdOf(t) && !noWorkHere(t)

/** Takes being sent to their provider right now (see isSendingTake). */
export function sendingCount(): number {
  return useRuns.getState().takes.reduce((n, t) => (isSendingTake(t) ? n + 1 : n), 0)
}

export interface RestartWork {
  /** Queued takes the queue will start (their scene exists). */
  queued: number
  processing: number
  /** Of `processing`: being sent right now (isSendingTake). */
  sending: number
}

/**
 * A take of a newer SanoVids build: its provider (migrateTake: provider 'mock' + foreignProvider) or its model
 * (foreignModel, e.g. a later canvasapp model) is unknown here. This build never runs, polls, looks up, re-queues or
 * refunds it: migrate parks a running one as 'failed' (parkForeignTake) and the engine parks any it still finds running.
 */
export { isForeignTake }

/**
 * A parked take of a newer build (parkForeignTake: 'failed' + foreignStatus): it may still be running — and be paid —
 * in that build, so bulk clean-ups ("Dọn job lỗi/đã huỷ") never delete it.
 */
export const isParkedTake = (t: Pick<Take, 'foreignStatus'>): boolean => !!t.foreignStatus

/**
 * Takes "Dọn job lỗi/đã huỷ" deletes: failed / cancelled ones — never a parked take of a newer build (isParkedTake), nor
 * a "maybe billed" one (isUncertainSubmit): it is the only trace of a request that may have made — and billed — a job
 * (its "Chạy lại" finds that job; deleted, a run of its scene could pay again). The user deletes those one by one, after
 * a question (core/deletePlan).
 */
export function clearableTakes<T extends Pick<Take, 'status' | 'foreignStatus' | 'provider' | 'remoteId' | 'error' | 'submitUnknown'>>(takes: readonly T[]): T[] {
  return takes.filter((t) => (t.status === 'failed' || t.status === 'cancelled') && !isParkedTake(t) && !isUncertainSubmit(t))
}

/** Error of a take whose model this build does not know when it was about to be sent (never sent, nothing charged). */
export const UNKNOWN_MODEL_ERROR = 'Model của video này không có trong bản SanoVids này — cập nhật SanoVids để chạy (không gửi đi, không trừ credit).'

/**
 * What an app restart would interrupt (updateActions "Cập nhật khi xong", UpdateDialog, the update pill). A queued take
 * whose scene was deleted is left out: the queue never starts it (it waits for an Undo of the delete) and it is kept
 * across a restart, so waiting for it would wait forever. A newer build's take (isForeignTake) and a parked SANO take
 * (cannotRunHere) with no request of its own on its way never count.
 */
export function restartWork(takes: readonly Take[], sceneIds: ReadonlySet<string>): RestartWork {
  let queued = 0
  let processing = 0
  let sending = 0
  for (const t of takes) {
    if (isForeignTake(t) || noWorkHere(t)) continue
    if (t.status === 'queued') {
      if (sceneIds.has(t.sceneId)) queued++
    } else if (t.status === 'processing') {
      processing++
      if (isSendingTake(t)) sending++
    }
  }
  return { queued, processing, sending }
}

/** restartWork() of the open project, right now. */
export function currentRestartWork(): RestartWork {
  return restartWork(useRuns.getState().takes, new Set(useProject.getState().project.scenes.map((s) => s.id)))
}

function savedMock(): MockSettings {
  try {
    const raw = localStorage.getItem('bdp:pref:mock')
    if (raw) return parseMockSettings(JSON.parse(raw))
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_MOCK_SETTINGS }
}

const mockProvider = createMockProvider(() => useRuns.getState().mock)
registerProvider(mockProvider)

/** Paid with demo credits (so refunded on failure / cancel). canvasapp takes never are, whatever the flag says. */
const isCharged = (t: Take) => chargedDemo(t)
const remoteIdOf = (t: Take) => t.remoteId ?? null

export const useRuns = create<RunsState>()((set, get) => ({
  takes: [],
  credits: DEMO_CREDITS_DEFAULT,
  spent: 0,
  mock: savedMock(),
  providerIssue: null,
  engineElsewhere: false,

  loadRuns: (data) => {
    resetEngineState()
    // Takes are shown as saved. Takes left running are adopted when this tab gets the engine (see adoptOrphans):
    // another tab may still be running them right now.
    const takes = (data?.takes ?? []).map(migrateTake)
    // New runs data start with DEMO_CREDITS_DEFAULT; a saved demo balance is kept as it is.
    const credits = finite(data?.credits) ?? DEMO_CREDITS_DEFAULT
    const spent = finite(data?.spent) ?? 0
    set({ takes, credits, spent, providerIssue: null, engineElsewhere: false })
    // What a cancelled take's request learned (lateOutcomes: while another project was open, or just before a switch
    // replaced the runs it was put on): put on the take — right after this load, so the change is saved like any other
    // (persist counts what loadRuns sets as already saved).
    const projectId = useProject.getState().project.id
    if ([...lateOutcomes.values()].some((l) => l.projectId === projectId)) {
      const gen = generation
      queueMicrotask(() => {
        if (gen !== generation || useProject.getState().project.id !== projectId) return
        for (const [id, late] of lateOutcomes) {
          if (late.projectId !== projectId) continue
          lateOutcomes.delete(id)
          applyLateOutcome(id, late.outcome)
        }
      })
    }
    ensureEngine()
  },

  check: (sceneIds) => {
    const project = useProject.getState().project
    const providerId = activeProviderId()
    // What the gateway runs right now, as last read (/api/video-profiles) — synchronous, never a request: a sure
    // refusal skips the scene (nothing sent, no credit), a guess / an older read only warns (the submit reads again).
    const limits = providerLimits(providerId)
    // The newest take of each scene: when it may already be billed ("không rõ", isUncertainSubmit) — answer lost, or
    // cancelled while its request was on its way —, or was cancelled although its job exists (billed, still made
    // there), the run is a NEW take that may pay again: said first.
    const wanted = new Set(sceneIds)
    const newest = new Map<string, Take>()
    for (const t of get().takes) {
      if (!wanted.has(t.sceneId)) continue
      const had = newest.get(t.sceneId)
      if (!had || t.number > had.number) newest.set(t.sceneId, t)
    }
    return sceneIds
      .map((id) => project.scenes.find((s) => s.id === id))
      .filter((s): s is Scene => !!s)
      .map((scene) => {
        const compiled = compileScene(project, scene)
        const refs = jobRefCount(scene, compiled)
        // The one rule list (core/runRules) shared with every Run button (retired @video text blocks the scene); the
        // gateway's sure refusal of the settings comes last.
        const settingsBlock = settingsRunBlock(limits, scene.settings, refs)
        const reason = runBlockReason({ scene, assets: project.assets, compiled, settingsBlock, spec: MODELS[scene.settings.model] })
        const warning = reason ? null : settingsRunWarning(limits, scene.settings, providerId, refs)
        const before = reason ? undefined : newest.get(scene.id)
        const label = before ? takeCode(scene.order, before.number) : ''
        const billed = !before
          ? null
          : isUncertainSubmit(before)
            ? maybeBilledRunWarning(label, providerOf(before), isUnverifiableSubmit(before))
            : before.status === 'cancelled' && providerOf(before) !== 'mock' && remoteIdOf(before)
              ? paidCancelledRunWarning(label, providerOf(before))
              : null
        const warnings = billed || warning ? [...(billed ? [billed] : []), ...compiled.warnings, ...(warning ? [warning] : [])] : compiled.warnings
        return { sceneId: scene.id, ok: !reason, reason, cost: takeCost(limits, scene.settings, refs), warnings }
      })
  },

  enqueue: (sceneIds) => {
    const project = useProject.getState().project
    const providerId = activeProviderId()
    const checks = get().check(sceneIds)
    const ok = checks.filter((c) => c.ok)
    const cost = ok.reduce((t, c) => t + c.cost, 0)
    const skipped = checks.filter((c) => !c.ok).map((c) => ({ sceneId: c.sceneId, reason: c.reason! }))
    if (!ok.length) return { queued: 0, cost: 0, skipped, error: skipped.length ? 'Không có cảnh nào chạy được.' : 'Chưa chọn cảnh nào.' }
    const blocked = providerBlockedReason(providerId)
    if (blocked) return { queued: 0, cost, skipped, error: blocked }
    const provider = getProvider(providerId)
    // A cold host read has no identity to preserve. Do not create an ownerless take that another account can adopt.
    if (providerId === 'sano-gateway' && !provider.account?.()) {
      return { queued: 0, cost, skipped, error: 'Đang xác định tài khoản SanoVids. Chờ đăng nhập xong rồi bấm Chạy lại.' }
    }
    // Only the demo provider spends the local demo credits; a real provider charges the user's own account (and is
    // never blocked by the demo balance — canvasapp itself refuses a job the account cannot pay).
    const chargeLocal = providerId === 'mock'
    if (chargeLocal && cost > get().credits) {
      return {
        queued: 0,
        cost,
        skipped,
        error: `Không đủ credit demo: cần ${formatCreditNumber(cost)}, còn ${formatCreditNumber(get().credits)} (credit giả lập — đặt lại hoặc thêm trong Cài đặt).`,
      }
    }
    // SANO's 即梦 wallet (not its simulator): never above what is available, takes not sent yet counted (the Run dialog
    // says the same). NaN (no price, balance unknown) never passes. SANO's 402 stays the real gate; a retried
    // "maybe billed" take does not come here: the gateway checks it once its look-up shows SANO never got it.
    const wallet = providerId === 'sano-gateway' ? sanoRunWallet() : null
    if (wallet !== null) {
      const left = wallet ? wallet.tokens - wallet.withheld - sanoPendingTokens(get().takes) : NaN
      if (!(cost <= left)) return { queued: 0, cost, skipped, error: sanoShortText(cost, left) }
    }

    const now = Date.now()
    // The account (SANO) their jobs are for — under another one they wait, never sent (and billed) there: the last read,
    // on the takes now (kept even when the project is closed before the fresh read below ends), then read afresh.
    const account = provider.account?.() ?? undefined
    // SANO said it runs its simulator (the Run dialog: no fee): never sent once it says otherwise (providers/sano)
    const expectSimulated = providerId === 'sano-gateway' && sanoGatewayProvider().mode() === 'simulator'
    const created: Take[] = ok.map((c, i) => {
      const scene = project.scenes.find((s) => s.id === c.sceneId)!
      const compiled = compileScene(project, scene)
      const number = Math.max(0, ...get().takes.filter((t) => t.sceneId === scene.id).map((t) => t.number)) + 1
      return {
        id: newId('take'),
        sceneId: scene.id,
        number,
        status: 'queued',
        progress: 0,
        createdAt: now + i,
        startedAt: null,
        finishedAt: null,
        promptSnapshot: compiled.text,
        rawPromptSnapshot: scene.prompt,
        refsSnapshot: [...scene.refs],
        videoRefsSnapshot: [],
        // Every image of the refs in @image_N order (before the model's cap), so "restore prompt" renumbers exactly.
        imageKeysSnapshot: imageSlotsFor(project.assets, scene.refs).map(imageKey),
        settings: { ...scene.settings },
        cost: c.cost,
        starred: false,
        posterId: null,
        videoId: null,
        error: null,
        position: null,
        provider: providerId,
        remoteId: null,
        charged: chargeLocal,
        framesSnapshot: { first: frameSnapshotKey(project.assets, scene.firstFrame), last: frameSnapshotKey(project.assets, scene.lastFrame) },
        ...(account ? { account } : {}),
        ...(providerId === 'sano-gateway' && provider.freshAccount ? { accountBindingPending: true as const } : {}),
        ...(expectSimulated ? { expectSimulated } : {}),
        ...(providerId === 'sano-gateway' ? { costInTokens: true as const } : {}),
      }
    })
    const charge = chargeLocal ? cost : 0
    set((s) => ({ takes: [...s.takes, ...created], credits: s.credits - charge, spent: s.spent + charge }))
    // Then read afresh (the last read may predate a switch made just before ▶): they start once it is known.
    if (provider.freshAccount) {
      const ids = new Set(created.map((t) => t.id))
      for (const id of ids) binding.add(id)
      void provider
        .freshAccount()
        .then(async (fresh) => {
          if (!fresh) return
          const boundIds = new Set(await hooks.accountBound?.(project.id, [...ids], fresh) ?? ids)
          if (useProject.getState().project.id === project.id) {
            set((s) => ({ takes: s.takes.map((t) => (boundIds.has(t.id) && !t.remoteId && !t.submitUnknown ? { ...t, account: fresh, accountBindingPending: undefined } : t)) }))
          }
        })
        .catch(() => undefined)
        .finally(() => {
          for (const id of ids) binding.delete(id)
          ensureEngine()
        })
    }
    ensureEngine()
    return { queued: created.length, cost, skipped }
  },

  cancel: (takeId) => {
    const take = get().takes.find((t) => t.id === takeId)
    if (!take || (take.status !== 'queued' && take.status !== 'processing')) return
    fetchAborts.get(takeId)?.abort() // a download of its video stops now (frees the gateway's slot)
    fetchFailures.delete(takeId)
    fetchRetryAt.delete(takeId)
    const remoteId = remoteIdOf(take)
    // a parked take's job is another SANO account's (or cannot be reached from here): never asked under this one
    if (remoteId && !needsAccountProof(take) && !cannotRunHere(take)) {
      try {
        void getProvider(providerOf(take)).cancel?.(remoteId)
      } catch {
        /* provider gone: nothing to stop */
      }
    }
    // A remote take running without a job id whose request may have reached the provider (its POST on its way or its
    // answer lost, or one of a page that closed before the answer — mayHaveBeenSent): it may already be billed.
    // Cancelling never forgets that ("maybe billed", submitUnknown): "Chạy lại" then re-sends THE SAME take (its job
    // looked up first), never a new take that could pay twice — also when the app closes before the answer comes. The
    // request's end refines it (a job id, the "không rõ" text, or nothing sent → unmarked). A submit of this session
    // still before its POST is not marked: it stops at its next isCancelled() check, nothing sent.
    const maybeSent = providerOf(take) !== 'mock' && take.status === 'processing' && !remoteId && mayHaveBeenSent(takeId)
    for (const flight of inFlight.get(takeId) ?? []) {
      flight.stopped = true
      if (maybeSent && !take.submitUnknown) flight.marked = true
    }
    const refund = isCharged(take) ? take.cost : 0
    set((s) => ({
      takes: s.takes.map((t) =>
        t.id === takeId ? { ...t, status: 'cancelled', finishedAt: Date.now(), error: CANCELLED_ERROR, ...(maybeSent ? { submitUnknown: true } : {}) } : t,
      ),
      credits: s.credits + refund,
      spent: s.spent - refund,
    }))
    emitRun('cancelled', take)
  },

  retry: (takeId) => {
    const take = get().takes.find((t) => t.id === takeId)
    if (!take) return null
    // Its earlier request has no outcome yet (cancelled while it was on its way): a new send now — of this take or a new
    // one — could pay twice. Asked again once that request ends.
    if (requestInFlight(takeId)) return { queued: 0, cost: 0, skipped: [], error: requestInFlightText(providerOf(take)) }
    if (isUncertainSubmit(take)) {
      // Never a new take (new key) here: the first request may have been billed. The same take goes again.
      const blocked = providerBlockedReason(providerOf(take), take.account)
      if (blocked) return { queued: 0, cost: 0, skipped: [], error: blocked }
      ownedHere.delete(takeId)
      set((s) => ({
        takes: s.takes.map((t) => (t.id === takeId ? { ...t, status: 'queued', progress: 0, startedAt: null, finishedAt: null, error: null, submitUnknown: true } : t)),
      }))
      ensureEngine()
      return { queued: 1, cost: take.cost, skipped: [] }
    }
    return get().enqueue([take.sceneId])
  },

  importTakes: ({ projectId, provider, drafts, claim }) => {
    const project = useProject.getState().project
    const skipped: ImportTakesResult['skipped'] = []
    if (project.id !== projectId) return { takeIds: [], skipped: drafts.map((d) => ({ jobId: d.jobId, code: 'project-changed' })) }
    const scenes = new Set(project.scenes.map((s) => s.id))
    const tracked = new Set(
      get()
        .takes.filter((t) => providerOf(t) === provider && t.remoteId)
        .map((t) => decodeRemoteId(t.remoteId!)?.jobId),
    )
    const now = Date.now()
    const when = (d: SiteTakeDraft) => (d.createdAt !== null && Number.isFinite(d.createdAt) && d.createdAt <= now + 60_000 ? d.createdAt : now)
    const ready: SiteTakeDraft[] = []
    for (const d of drafts) {
      if (!scenes.has(d.sceneId)) skipped.push({ jobId: d.jobId, code: 'scene-gone' })
      else if (tracked.has(d.jobId)) skipped.push({ jobId: d.jobId, code: 'in-project' })
      else {
        tracked.add(d.jobId)
        ready.push(d)
      }
    }
    // in the order canvasapp made them (their numbers, after the scene's takes, follow it)
    ready.sort((a, b) => when(a) - when(b))
    const built = ready.map((d): { d: SiteTakeDraft; take: Take } => {
      const at = when(d)
      return {
        d,
        take: {
          id: newId('take'),
          sceneId: d.sceneId,
          number: 0,
          status: 'processing',
          progress: d.progress,
          createdAt: at,
          startedAt: at,
          finishedAt: null,
          promptSnapshot: d.prompt,
          rawPromptSnapshot: d.prompt,
          refsSnapshot: [...d.refs],
          videoRefsSnapshot: [],
          imageKeysSnapshot: [...d.imageKeys],
          settings: { ...d.settings },
          cost: d.cost,
          starred: false,
          posterId: null,
          videoId: null,
          error: null,
          position: null,
          provider,
          remoteId: d.remoteId,
          // paid on canvasapp when the job was made there — never with SanoVids' demo wallet
          charged: false,
          framesSnapshot: { ...d.frames },
          imported: { at: now, jobName: d.jobName, unknown: [...d.unknown], inferred: [...d.inferred] },
        },
      }
    })
    // the adapter's ledger decides last (a POST in flight on that node, a double click…): only accepted keys become takes
    const accepted = new Set(built.length ? claim(built.map(({ d, take }) => ({ key: take.id, remoteId: d.remoteId, nodeId: d.nodeId, job: d.job, reimport: d.reimport }))) : [])
    const added = built.filter(({ take }) => accepted.has(take.id)).map(({ take }) => take)
    for (const { d, take } of built) if (!accepted.has(take.id)) skipped.push({ jobId: d.jobId, code: 'claimed' })
    if (added.length) {
      const next = new Map<string, number>()
      for (const t of added) {
        t.number = next.get(t.sceneId) ?? Math.max(0, ...get().takes.filter((x) => x.sceneId === t.sceneId).map((x) => x.number)) + 1
        next.set(t.sceneId, t.number + 1)
      }
      set((s) => ({ takes: [...s.takes, ...added] }))
      ensureEngine()
    }
    return { takeIds: added.map((t) => t.id), skipped }
  },

  /** One chosen (starred) take per scene: starring a take un-stars its siblings. */
  toggleStar: (takeId) =>
    set((s) => {
      const target = s.takes.find((t) => t.id === takeId)
      if (!target) return s
      const next = !target.starred
      return {
        takes: s.takes.map((t) =>
          t.id === takeId ? { ...t, starred: next } : next && t.sceneId === target.sceneId && t.starred ? { ...t, starred: false } : t,
        ),
      }
    }),
  removeTake: (takeId) => get().removeTakes([takeId]),
  removeTakes: (takeIds) => {
    const dead = new Set(takeIds)
    for (const t of get().takes) if (dead.has(t.id)) get().cancel(t.id)
    set((s) => ({ takes: s.takes.filter((t) => !dead.has(t.id)) }))
    useProject.getState().removeTakesEverywhere(takeIds)
  },
  setTakeSizes: (sizes) =>
    set((s) => ({ takes: s.takes.map((t) => (t.id in sizes ? { ...t, size: sizes[t.id] ? clampSize('take', sizes[t.id]!) : null } : t)) })),
  setTakePositions: (positions) =>
    set((s) => ({ takes: s.takes.map((t) => (t.id in positions ? { ...t, position: positions[t.id] } : t)) })),
  setTakeFileName: (takeId, name) =>
    set((s) => {
      const clean = cleanTakeFileName(name)
      const cur = s.takes.find((t) => t.id === takeId)
      if (!cur || (cur.fileName ?? null) === clean) return s
      return {
        takes: s.takes.map((t) => {
          if (t.id !== takeId) return t
          const next = { ...t }
          if (clean) next.fileName = clean
          else delete next.fileName
          return next
        }),
      }
    }),
  setMock: (patch) => {
    const mock = parseMockSettings(patch, get().mock)
    try {
      localStorage.setItem('bdp:pref:mock', JSON.stringify(mock))
    } catch {
      /* ignore */
    }
    set({ mock })
  },
  addCredits: (n) => {
    if (!Number.isFinite(n)) return
    set((s) => ({ credits: s.credits + n }))
  },
  resetDemoCredits: () => set({ credits: DEMO_CREDITS_DEFAULT, spent: 0 }),
}))

function finite(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

/**
 * take.framesSnapshot value for a frame asset: "assetId:imageId" (its primary image NOW, like core/compile imageKey),
 * so changing the asset's pictures while the take waits never changes the frame that is sent. The asset id alone
 * when it has no image (check() blocks that for transform); null without a frame.
 */
export function frameSnapshotKey(assets: Asset[], assetId: string | null): string | null {
  if (!assetId) return null
  const imageId = assets.find((a) => a.id === assetId)?.imageIds[0]
  return imageId ? imageKey({ assetId, imageId }) : assetId
}

// ---------------------------------------------------------------------------------------------
// Queue engine
// ---------------------------------------------------------------------------------------------

function resetEngineState() {
  generation++
  submitting.clear()
  fetching.clear()
  polling.clear()
  lastPoll.clear()
  pollPausedUntil.clear()
  startPausedUntil.clear()
  pollFailures.clear()
  ownedHere.clear()
  recoverAt.clear()
  fetchFailures.clear()
  fetchRetryAt.clear()
  for (const c of fetchAborts.values()) c.abort()
  fetchAborts.clear()
  clearTakeTransfers()
  mockProvider.reset?.()
  // The engine restarts for the loaded data (and adopts what was left running). The lock is kept for the same
  // project — persist reloads it right after this tab took over — and let go for another one.
  if (engine) clearInterval(engine)
  engine = null
  clearLockRetry()
  const held = engineLock.held()
  if (held && held !== engineLockName(useProject.getState().project.id)) engineLock.release()
}

const hasWork = (takes: Take[]) => takes.some((t) => (t.status === 'queued' || t.status === 'processing') && !noWorkHere(t))

function setElsewhere(v: boolean) {
  if (useRuns.getState().engineElsewhere !== v) useRuns.setState({ engineElsewhere: v })
}

function clearLockRetry() {
  if (lockRetry) clearTimeout(lockRetry)
  lockRetry = null
}

/**
 * Stop running jobs in this tab and let another tab take over (the lock is released). Takes keep their state.
 * Called by persist when this tab's copy of the project became stale; ensureEngine() starts again when allowed.
 */
export function stopEngine(): void {
  if (engine) clearInterval(engine)
  engine = null
  clearLockRetry()
  engineLock.release()
  setElsewhere(false)
}

/** Run the queue in this tab when there is work and this tab may own the engine of the open project. */
function ensureEngine() {
  if (engine || acquiring) return
  if (!hasWork(useRuns.getState().takes)) {
    // Nothing to run: never sit on the lock (another tab may need it).
    stopEngine()
    return
  }
  if (hooks.mayRun && !hooks.mayRun()) return
  const projectId = useProject.getState().project.id
  const got = engineLock.tryAcquire(engineLockName(projectId))
  if (got === true) {
    startEngine()
    return
  }
  acquiring = true
  void (async () => {
    let started = false
    try {
      if (!(await got)) {
        if (useProject.getState().project.id === projectId) {
          setElsewhere(true)
          clearLockRetry()
          lockRetry = setTimeout(() => {
            lockRetry = null
            ensureEngine()
          }, LOCK_RETRY_MS)
        }
        return
      }
      let may = useProject.getState().project.id === projectId
      if (may && hooks.beforeTakeover) {
        try {
          may = await hooks.beforeTakeover(projectId)
        } catch {
          may = false
        }
      }
      if (!may || useProject.getState().project.id !== projectId || (hooks.mayRun && !hooks.mayRun())) {
        if (engineLock.held() === engineLockName(projectId)) engineLock.release()
        return
      }
      startEngine()
      started = true
    } finally {
      acquiring = false
      // Another project was opened meanwhile: run its queue.
      if (!started && useProject.getState().project.id !== projectId) ensureEngine()
    }
  })()
}

function startEngine() {
  clearLockRetry()
  setElsewhere(false)
  adoptOrphans()
  if (!engine) engine = setInterval(tick, TICK_MS)
}

/** The provider can look up a job it may have created for a take (VideoProvider.recover). */
function canRecover(pid: ProviderId): boolean {
  try {
    return typeof getProvider(pid).recover === 'function'
  } catch {
    return false
  }
}

/**
 * Takes found "processing" that this engine did not start (left by a closed/reloaded tab, or by the tab that ran the
 * queue before this one): demo jobs go back to the queue (the mock lives in the page that closed); remote jobs with
 * a remote id are polled again; remote jobs without one are looked up at the provider (recoverTake), or fail with
 * UNKNOWN_SUBMIT_ERROR when it cannot look — never submitted twice.
 */
function adoptOrphans() {
  parkForeignTakes()
  const now = Date.now()
  let refund = 0
  let changed = false
  const failed: Take[] = []
  const lookUp: string[] = []
  const takes = useRuns.getState().takes.map((t): Take => {
    if (t.status !== 'processing' || ownedHere.has(t.id) || submitting.has(t.id) || fetching.has(t.id) || cannotRunHere(t)) return t
    if (providerOf(t) === 'mock') {
      changed = true
      return { ...t, status: 'queued', progress: 0, startedAt: null, remoteId: null }
    }
    if (remoteIdOf(t) && !needsAccountProof(t)) return t
    if (canRecover(providerOf(t))) {
      lookUp.push(t.id)
      return t
    }
    changed = true
    if (isCharged(t)) refund += t.cost
    failed.push(t)
    return { ...t, status: 'failed', finishedAt: now, error: unknownSubmitError(providerOf(t)), submitUnknown: true }
  })
  if (changed) useRuns.setState((s) => ({ takes, credits: s.credits + refund, spent: s.spent - refund }))
  for (const t of failed) emitRun('failed', t)
  for (const id of lookUp) void recoverTake(id)
}

const isForeignRunning = (t: Take) => isForeignTake(t) && (t.status === 'queued' || t.status === 'processing')

/**
 * Backstop of migrateTake (every saved take goes through it in loadRuns): a newer build's take found queued / running
 * is parked (parkForeignTake) instead of being started, polled or adopted — it may still be running in that build.
 */
function parkForeignTakes() {
  if (useRuns.getState().takes.some(isForeignRunning)) useRuns.setState((s) => ({ takes: s.takes.map(parkForeignTake) }))
}

const findTake = (id: string) => useRuns.getState().takes.find((t) => t.id === id)
const stillProcessing = (id: string, gen: number) => gen === generation && findTake(id)?.status === 'processing'

function patchTake(id: string, patch: Partial<Take>) {
  useRuns.setState((s) => ({ takes: s.takes.map((t) => (t.id === id ? { ...t, ...patch } : t)) }))
}

/** An unbound take gets the account its provider's requests go under now (VideoProvider.account, SANO only). */
function bindAccount(t: Take, provider: VideoProvider): Take {
  const account = t.account ? null : provider.account?.()
  if (!account) return t
  patchTake(t.id, { account })
  return { ...t, account }
}

/** Old SANO jobs must prove ownership before their owner is persisted or their remote id is polled. */
const needsAccountProof = (t: Take): boolean => providerOf(t) === 'sano-gateway' && !t.account

/** Mark a running take failed, refunding demo credits when they were charged. */
function failTake(id: string, error: string, progress?: number) {
  const t = findTake(id)
  if (!t || t.status !== 'processing') return
  const refund = isCharged(t) ? t.cost : 0
  useRuns.setState((s) => ({
    takes: s.takes.map((x) =>
      x.id === id
        ? { ...x, status: 'failed', finishedAt: Date.now(), error, progress: progress ?? x.progress, ...(isUnknownSubmitError(error) ? { submitUnknown: true } : {}) }
        : x,
    ),
    credits: s.credits + refund,
    spent: s.spent - refund,
  }))
  emitRun('failed', t)
}

/** A cancelled remote take whose request's outcome is still to be put on it (no job id stored). */
const cancelledUnsent = (t: Take | undefined): t is Take => !!t && t.status === 'cancelled' && providerOf(t) !== 'mock' && !remoteIdOf(t)

/**
 * The request of a cancelled take ended with nothing sent (given up before the POST) or refused (nothing created): never
 * billed by it — the take reads "huỷ trước khi gửi" (startedAt null), and the "maybe billed" mark its own cancel put on
 * it goes (`unmark`). A take "maybe billed" by an EARLIER request (a retried "không rõ" take) keeps that mark.
 */
function settleNothingSent(id: string, unmark: boolean) {
  const t = findTake(id)
  if (!cancelledUnsent(t) || (t.submitUnknown && !unmark)) return
  if (!t.submitUnknown && t.startedAt === null) return
  const { submitUnknown: _was, ...rest } = t
  useRuns.setState((s) => ({ takes: s.takes.map((x) => (x.id === id ? { ...rest, startedAt: null } : x)) }))
}

/**
 * Put what the request of a cancelled take learned on it (a take sent again or ended otherwise since is left alone): its
 * job id; or its answer was lost — it stays cancelled and keeps the "không rõ" text ("maybe billed"): "Chạy lại" re-sends
 * THE SAME take (same key, the job looked up first) — or offers only "Tạo lại" when that can no longer be checked —,
 * never a new take behind the user's back (the first job may be billed: paying twice); or nothing was sent.
 */
function applyLateOutcome(id: string, outcome: LateOutcome) {
  const t = findTake(id)
  if (!cancelledUnsent(t)) return
  if (outcome.kind === 'job') patchTake(id, jobOf(outcome))
  else if (outcome.kind === 'uncertain') {
    if (!t.submitUnknown || t.error !== outcome.error) patchTake(id, { submitUnknown: true, error: outcome.error })
  } else settleNothingSent(id, outcome.unmark)
}

/**
 * The request of a take cancelled / deleted while it was on its way ended (whatever was opened since): its outcome is
 * kept (lateOutcomes — the best known of its requests) and put on the take now when its project is open, and again
 * when that project's runs are loaded next (a switch may already have written the runs this change reached). Without
 * that (the app closed first), the take keeps the "maybe billed" mark its cancel put on it — safe: "Chạy lại" looks for
 * the job before any send.
 */
function lateOutcome(id: string, flight: Flight, outcome: LateOutcome) {
  if (!flight.stopped || flight.pid === 'mock') return
  const had = lateOutcomes.get(id)
  const best = had && had.projectId === flight.projectId && lateRank(had.outcome, had.by) > lateRank(outcome, flight.kind) ? had : { projectId: flight.projectId, outcome, by: flight.kind }
  lateOutcomes.set(id, best)
  if (useProject.getState().project.id === flight.projectId && findTake(id)) applyLateOutcome(id, best.outcome)
}

function concurrencyFor(pid: ProviderId): number {
  if (pid === 'mock') return Math.max(1, useRuns.getState().mock.concurrency)
  try {
    return Math.max(1, Math.min(MAX_REMOTE_CONCURRENCY, getProvider(pid).capabilities('seedance_2_5').maxConcurrency))
  } catch {
    return 1
  }
}

function pollIntervalFor(pid: ProviderId): number {
  if (pid === 'mock') return 0
  try {
    const p = getProvider(pid)
    // The floor protects the real site; the in-app dev simulator declares its own (3 s).
    return Math.max(p.minPollIntervalMs ?? MIN_REMOTE_POLL_MS, p.capabilities('seedance_2_5').pollIntervalMs)
  } catch {
    return MIN_REMOTE_POLL_MS
  }
}

function tick() {
  // This tab may no longer run jobs (stale copy), or the lock is not for the open project: stop / start over.
  if ((hooks.mayRun && !hooks.mayRun()) || engineLock.held() !== engineLockName(useProject.getState().project.id)) {
    stopEngine()
    ensureEngine()
    return
  }
  parkForeignTakes()
  // only these keep the engine (and the lock): a tab inside SANO on the same project must get it
  const takes = useRuns.getState().takes.filter((t) => !noWorkHere(t))
  const active = takes.filter((t) => t.status === 'processing')
  const queued = takes.filter((t) => t.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
  if (!active.length && !queued.length) {
    // Idle: let the lock go, so a tab that queued jobs meanwhile can run them.
    stopEngine()
    return
  }
  const now = Date.now()
  const scenes = new Set(useProject.getState().project.scenes.map((s) => s.id))

  // Start queued jobs up to each provider's concurrency cap. A take whose scene was deleted waits (never sent while
  // the scene is gone; Undo of the delete brings the scene back and the take runs).
  const running = new Map<ProviderId, number>()
  // An imported take (its job was made on canvasapp's page) is only polled: it never takes a submit slot.
  for (const t of active) if (!t.imported) running.set(providerOf(t), (running.get(providerOf(t)) ?? 0) + 1)
  // A remote provider gets ONE new submit at a time: a take is only marked running once the previous one has its
  // remote id (the canvasapp adapter sends them one by one anyway). The takes behind it stay honestly "queued": they
  // cancel cleanly, and a page closed meanwhile leaves at most one take whose submit is unknown — not up to 10.
  const sending = new Set<ProviderId>()
  for (const t of active) if (providerOf(t) !== 'mock' && !remoteIdOf(t)) sending.add(providerOf(t))
  const started: Take[] = []
  // An app update is about to restart SanoVids (holdNewSubmits): nothing new is sent meanwhile.
  for (const t of submitHold ? [] : queued) {
    if (!scenes.has(t.sceneId) || binding.has(t.id)) continue
    const pid = providerOf(t)
    const n = running.get(pid) ?? 0
    if (n >= concurrencyFor(pid)) continue
    if (pid !== 'mock') {
      if (sending.has(pid) || now < (startPausedUntil.get(pid) ?? 0)) continue
      sending.add(pid)
    }
    running.set(pid, n + 1)
    started.push(t)
  }
  if (started.length) {
    const ids = new Set(started.map((t) => t.id))
    useRuns.setState((s) => ({ takes: s.takes.map((t) => (ids.has(t.id) ? { ...t, status: 'processing', startedAt: now, progress: 1 } : t)) }))
    for (const t of started) void submitTake(t.id)
  }

  // Running takes without a remote id whose submit is not in flight: the demo submits again (free, same key);
  // a remote one is never submitted twice — it is looked up at the provider once (not found → fails with a hint).
  for (const t of active) {
    if ((remoteIdOf(t) && !needsAccountProof(t)) || submitting.has(t.id) || fetching.has(t.id)) continue
    if (providerOf(t) === 'mock') void submitTake(t.id)
    else if (!ownedHere.has(t.id) && canRecover(providerOf(t))) {
      if (now >= (recoverAt.get(t.id) ?? 0)) void recoverTake(t.id)
    } else failTake(t.id, unknownSubmitError(providerOf(t)))
  }

  // Poll each provider that has submitted, unfinished takes.
  const due = new Map<ProviderId, string[]>()
  for (const t of active) {
    const rid = remoteIdOf(t)
    if (!rid || fetching.has(t.id) || needsAccountProof(t)) continue
    const pid = providerOf(t)
    due.set(pid, [...(due.get(pid) ?? []), rid])
  }
  for (const [pid, rids] of due) {
    if (polling.has(pid)) continue
    if (now < (pollPausedUntil.get(pid) ?? 0)) continue
    if (now - (lastPoll.get(pid) ?? 0) < pollIntervalFor(pid)) continue
    lastPoll.set(pid, now)
    polling.add(pid)
    const gen = generation
    void pollProvider(pid, rids, gen).finally(() => {
      if (gen === generation) polling.delete(pid)
    })
  }
}

/**
 * Reference images of a take, numbered EXACTLY like the prompt it was compiled with (@image_1 = first, …).
 * The prompt and imageKeysSnapshot are captured together when the take is queued, so editing a character's
 * images while the take waits in the queue can never shift the numbers (wrong character on @image_N).
 * Older takes without the snapshot fall back to the refs snapshot + current asset images.
 */
export function requestImages(t: Pick<Take, 'refsSnapshot' | 'imageKeysSnapshot'>, assets: Asset[], maxRefImages: number): JobImage[] {
  if (t.imageKeysSnapshot) {
    return t.imageKeysSnapshot.slice(0, maxRefImages).map((key, i) => {
      const cut = key.indexOf(':')
      return { n: i + 1, assetId: key.slice(0, cut), imageId: key.slice(cut + 1) }
    })
  }
  return imageSlotsFor(assets, t.refsSnapshot)
    .slice(0, maxRefImages)
    .map(({ n, assetId, imageId }) => ({ n, assetId, imageId }))
}

/**
 * Request for a take, built from its snapshot (prompt, image keys, refs, frames). Never a reference video: they were
 * retired (0.6.0) — a take queued before with @video text in its prompt is refused by the gateway's validateRequest
 * before anything is created or billed.
 */
function buildRequest(t: Take): JobRequest {
  const project = useProject.getState().project
  const scene = project.scenes.find((s) => s.id === t.sceneId)
  const spec = MODELS[t.settings.model] ?? MODELS.seedance_2_5
  const images = usesRefs(t.settings) ? requestImages(t, project.assets, spec.maxRefImages) : []
  const frames = t.framesSnapshot ?? { first: scene?.firstFrame ?? null, last: scene?.lastFrame ?? null }
  const frame = (snap: string | null): JobFrame | null => {
    if (!snap || t.settings.mode !== 'transform') return null
    // "assetId:imageId" = the exact picture at enqueue (frameSnapshotKey); a bare asset id (older takes) = its
    // primary image now.
    const cut = snap.indexOf(':')
    if (cut > 0) return { assetId: snap.slice(0, cut), imageId: snap.slice(cut + 1) }
    const imageId = project.assets.find((a) => a.id === snap)?.imageIds[0]
    return imageId ? { assetId: snap, imageId } : null
  }
  return {
    key: t.id,
    takeId: t.id,
    sceneId: t.sceneId,
    // the open project = the take's own (runs are per project); read now, when the request is built — never later
    sanovidsProjectId: project.id,
    sceneCode: scene ? sceneCode(scene.order) : 'S??',
    takeNumber: t.number,
    title: scene?.title ?? '',
    color: scene?.color ?? '#e8894a',
    model: t.settings.model,
    mode: t.settings.mode,
    duration: t.settings.duration,
    resolution: t.settings.resolution,
    ratio: t.settings.ratio,
    prompt: t.promptSnapshot,
    rawPrompt: t.rawPromptSnapshot,
    images,
    firstFrame: frame(frames.first),
    lastFrame: frame(frames.last),
    startedAt: t.startedAt ?? Date.now(),
    ...(t.expectSimulated ? { expectSimulated: true } : {}),
  }
}

async function submitTake(id: string) {
  const gen = generation
  const t = findTake(id)
  if (!t || t.accountBindingPending || submitting.has(id)) return
  // A remote job is submitted once per take (a second submit could be paid twice) — except an explicit retry().
  if (providerOf(t) !== 'mock' && (ownedHere.has(id) || remoteIdOf(t))) return
  // A legacy unknown request has no proven owner: lookup only, never bind the current login and POST a new job.
  if (needsAccountProof(t) && t.submitUnknown) return recoverTake(id)
  // Never sent with a model this build does not know (a newer build's take is parked by migrate; this is the backstop):
  // canvasapp would get no model_profile and could still bill the account.
  if (!isModelId(t.settings?.model)) return failTake(id, UNKNOWN_MODEL_ERROR)
  submitting.add(id)
  ownedHere.add(id)
  const pid = providerOf(t)
  const projectId = useProject.getState().project.id
  const flight = startFlight(id, 'submit', projectId, pid)
  // Cancelled or deleted in SanoVids (the take, or its scene) → the provider stops before creating (billing) the
  // job. Another project opened meanwhile is no reason to stop: the job is found again when this project is
  // reopened (recoverTake) — unless the take had been cancelled / deleted before that (flight.stopped).
  const isCancelled = () => {
    if (flight.stopped) return true
    const p = useProject.getState().project
    return p.id === projectId && (findTake(id)?.status !== 'processing' || !p.scenes.some((s) => s.id === t.sceneId))
  }
  try {
    const provider = (flight.provider = getProvider(pid))
    // the account (SANO) this request goes under — the provider sends nothing under another: its job is only followed,
    // or sent again, under it (undone below when nothing was sent)
    const bound = bindAccount(t, provider)
    // retryOfUnknown: a retried "maybe billed" take (retry() marks it) — the provider never sends it again without proof
    const job = jobOf(await provider.submit(buildRequest(t), { isCancelled, retryOfUnknown: !!t.submitUnknown }))
    const remoteId = job.remoteId
    // Cancelled / deleted while it was on its way (also when another project was opened since): the provider has the
    // job anyway (canvasapp may have charged the account) — the cancelled take keeps its id so the UI can say so
    // (lateOutcome), and it is stopped there when possible (never under another SANO account than its own: cancel()).
    if (flight.stopped && pid !== 'mock') {
      lateOutcome(id, flight, { kind: 'job', ...job })
      if (!cannotRunHere(bound)) void provider.cancel?.(remoteId)
      return void emitRun('submitted', t)
    }
    // Runs reloaded meanwhile: the new engine adopts the take and asks the provider for this job (recoverTake).
    if (gen !== generation) return void emitRun('submitted', t)
    const cur = findTake(id)
    if (cur?.status === 'processing') patchTake(id, job)
    else {
      // Not running any more otherwise (an old demo take cancelled / removed meanwhile): stop it there when possible.
      if (cur && pid !== 'mock') patchTake(id, job)
      void provider.cancel?.(remoteId)
    }
    emitRun('submitted', t)
  } catch (e) {
    const deferred = isSubmitDeferred(e)
    const nothingSent = deferred || isSubmitCancelled(e)
    // No job id although the request may have reached the provider ("maybe billed"); null = it surely did not
    // (given up before the POST, or refused: nothing was created).
    const lost = isSubmitUncertain(e) ? (isSubmitUnverifiable(e) ? unverifiableSubmitError(pid) : unknownSubmitError(pid)) : null
    // Cancelled / deleted while it was on its way (also when another project was opened since): the take stays
    // cancelled and gets what its request learned (lateOutcome) — its answer lost: never forgetting it may be billed
    // ("Chạy lại" = the same take, or only "Tạo lại"); nothing sent or refused (nothing created): "huỷ trước khi gửi",
    // the mark its own cancel put on it goes (a take re-sent after a lost answer keeps it: the first may be charged).
    const stopped = flight.stopped && pid !== 'mock'
    if (stopped) lateOutcome(id, flight, lost ? { kind: 'uncertain', error: lost } : { kind: 'nothing-sent', unmark: flight.marked })
    if (gen !== generation) return
    if (deferred) {
      // The provider asks to try later (e.g. no room until a running job ends): no take of it starts for a while.
      startPausedUntil.set(pid, Date.now() + pollIntervalFor(pid))
    }
    if (nothingSent) {
      // Given up before anything was sent: the take never started at the provider (UI: "không bị trừ credit").
      const cur = findTake(id)
      if (!stopped && cur?.status === 'cancelled' && !remoteIdOf(cur) && !cur.submitUnknown) patchTake(id, { startedAt: null })
      else if (cur?.status === 'processing' && !remoteIdOf(cur)) {
        // Deferred, or its scene was deleted: back to the queue (it waits there for its turn, or until an Undo brings
        // the scene back).
        ownedHere.delete(id)
        patchTake(id, { status: 'queued', progress: 0, startedAt: null, account: t.account })
      }
      return
    }
    // (failTake leaves a cancelled take alone: handled above)
    if (lost) return failTake(id, lost)
    failTake(id, errorText(e))
    const code = (e as { code?: unknown })?.code
    if (pid !== 'mock' && code === 'login-required') {
      useRuns.setState({ providerIssue: { provider: pid, code, message: errorText(e), at: Date.now() } })
    }
  } finally {
    endFlight(id, flight)
    if (gen === generation) submitting.delete(id)
  }
}

/**
 * A remote take running without a remote id that this engine did not submit (the page closed / reloaded while it
 * was being submitted, or before its id was saved): ask the provider for the job that submit may have created —
 * never submit it again. Found → polled like any other; not found → failed with UNKNOWN_SUBMIT_ERROR.
 */
async function recoverTake(id: string) {
  const gen = generation
  const t = findTake(id)
  if (!t || t.accountBindingPending || submitting.has(id) || ownedHere.has(id)) return
  // A take of a model this build does not know is never looked up (its jobs cannot be matched): it may be running in
  // the build that knows it — parked, never failed over it.
  if (!isModelId(t.settings?.model)) {
    useRuns.setState((s) => ({ takes: s.takes.map((x) => (x.id === id ? parkForeignTake({ ...x, foreignModel: x.foreignModel || x.settings?.model || '?' }) : x)) }))
    return
  }
  submitting.add(id)
  ownedHere.add(id)
  // Never posts, so nothing to stop; a cancel meanwhile (flight.stopped) only keeps the outcome for the take.
  const flight = startFlight(id, 'recover', useProject.getState().project.id, providerOf(t))
  const unknown = unknownSubmitError(providerOf(t))
  const proving = needsAccountProof(t)
  try {
    const provider = (flight.provider = getProvider(providerOf(t)))
    const candidate = proving ? provider.account?.() : t.account
    // A missing identity is no evidence about an older job. Never attach it to a failed/current login.
    if (proving && !candidate) {
      ownedHere.delete(id)
      recoverAt.set(id, Date.now() + pollIntervalFor(providerOf(t)))
      return
    }
    const found = provider.recover ? await provider.recover(buildRequest(t)) : null
    const proved = !proving || !!(found && provider.account?.() === candidate && (!t.remoteId || t.remoteId === found.remoteId))
    if (!proved) {
      // Another account's 404 is not a failed job and must not become its owner. Keep the key/id for the right login.
      ownedHere.delete(id)
      recoverAt.set(id, Date.now() + pollIntervalFor(providerOf(t)))
      return
    }
    const bound = proving ? { ...t, account: candidate! } : t
    if (proving && gen === generation) patchTake(id, { account: candidate! })
    if (proving) await hooks.accountBound?.(flight.projectId, [id], candidate!)
    // Cancelled / deleted during the look-up (also once another project is open): a job found stays on the cancelled
    // take; none found = not known to exist, never "not billed" — it stays "maybe billed" (lateOutcome).
    if (flight.stopped) {
      lateOutcome(id, flight, found ? { kind: 'job', ...jobOf(found) } : { kind: 'uncertain', error: unknown })
      if (found && !cannotRunHere(bound)) void provider.cancel?.(found.remoteId)
      return
    }
    if (gen !== generation) return
    const cur = findTake(id)
    if (!found) return failTake(id, unknown)
    if (cur && !remoteIdOf(cur)) patchTake(id, jobOf(found))
    if (cur?.status === 'processing') emitRun('submitted', t)
  } catch (e) {
    if (flight.stopped) lateOutcome(id, flight, { kind: 'uncertain', error: unknown })
    // 'deferred': the provider cannot ask from this page now (SANO: outside SANO, no usable token, the account changed,
    // its server unreachable a moment) — no news, asked again after a poll interval (an account bound just now stays:
    // never looked up under another)
    else if (proving || (e as { code?: unknown })?.code === 'deferred') {
      ownedHere.delete(id)
      recoverAt.set(id, Date.now() + pollIntervalFor(providerOf(t)))
    } else if (gen === generation) failTake(id, unknown)
  } finally {
    endFlight(id, flight)
    if (gen === generation) submitting.delete(id)
  }
}

// The SANO gateway's signal (useProviderLimits): its token became usable or the account changed — parked SANO takes
// (cannotRunHere) go on by themselves.
useProviderLimits.subscribe((s, prev) => {
  if (s.rev['sano-gateway'] !== prev.rev['sano-gateway']) ensureEngine()
})

// Unlocking development mode: canvasapp takes parked while locked (canvasappRetired) go on.
useDevAccess.subscribe((s, prev) => {
  if (prev.state.access === 'locked' && s.state.access !== 'locked') ensureEngine()
})

/**
 * The provider's session works again (e.g. the user logged in to canvasapp after a 401): poll at the next interval
 * instead of waiting out the back-off. Only when the last problem was the login (other back-offs stay).
 */
export function resumeProviderPolling(pid: ProviderId): void {
  const issue = useRuns.getState().providerIssue
  if (!issue || issue.provider !== pid || issue.code !== 'login-required') return
  pollPausedUntil.delete(pid)
  pollFailures.delete(pid)
  useRuns.setState({ providerIssue: null })
}

async function pollProvider(pid: ProviderId, remoteIds: string[], gen: number) {
  let statuses: RemoteStatus[]
  try {
    statuses = await getProvider(pid).poll(remoteIds)
  } catch (e) {
    if (gen !== generation) return
    // Keep the takes running; back off (1 min, 2 min, … max 10 min) and tell the UI.
    const n = (pollFailures.get(pid) ?? 0) + 1
    pollFailures.set(pid, n)
    pollPausedUntil.set(pid, Date.now() + Math.min(10, 2 ** (n - 1)) * 60_000)
    useRuns.setState({ providerIssue: { provider: pid, code: (e as { code?: string })?.code ?? 'error', message: errorText(e), at: Date.now() } })
    return
  }
  if (gen !== generation) return
  pollFailures.delete(pid)
  pollPausedUntil.delete(pid)
  // A job the provider cannot follow right now (made with another canvasapp account…): its take keeps running and
  // the reason stays shown as the provider issue (since when: the first poll that said so) until every job is followed.
  const waiting = statuses.find((st) => st.waiting && (st.state === 'queued' || st.state === 'processing'))?.waiting
  const issue = useRuns.getState().providerIssue
  if (waiting) {
    if (issue?.provider !== pid || issue.code !== JOB_UNREACHABLE || issue.message !== waiting) {
      useRuns.setState({ providerIssue: { provider: pid, code: JOB_UNREACHABLE, message: waiting, at: Date.now() } })
    }
  } else if (issue?.provider === pid) useRuns.setState({ providerIssue: null })

  const byRemote = new Map(
    useRuns
      .getState()
      .takes.filter((t) => t.status === 'processing' && providerOf(t) === pid && remoteIdOf(t))
      .map((t) => [remoteIdOf(t)!, t]),
  )
  const progress = new Map<string, number>()
  // SANO's tokens (withheld, then the final charged on 'done' / 'failed' — polling stops after them): kept whatever the state
  const tokens = new Map<string, JobTokens>()
  for (const st of statuses) {
    const t = byRemote.get(st.remoteId)
    const merged = t && st.tokens ? { ...t.tokens, ...st.tokens } : null
    if (t && merged && (merged.withheld !== t.tokens?.withheld || merged.charged !== t.tokens?.charged)) tokens.set(t.id, merged)
    if (!t || fetching.has(t.id)) continue
    switch (st.state) {
      case 'queued':
      case 'processing': {
        const p = Math.max(1, Math.min(99, Math.round(st.progress ?? t.progress)))
        if (p !== t.progress) progress.set(t.id, p)
        break
      }
      case 'failed':
        failTake(t.id, st.error || 'Nhà cung cấp báo lỗi.', st.progress)
        break
      case 'cancelled': {
        const refund = isCharged(t) ? t.cost : 0
        useRuns.setState((s) => ({
          takes: s.takes.map((x) => (x.id === t.id ? { ...x, status: 'cancelled', finishedAt: Date.now(), error: 'Nhà cung cấp đã huỷ job' } : x)),
          credits: s.credits + refund,
          spent: s.spent - refund,
        }))
        emitRun('cancelled', t)
        break
      }
      case 'completed':
        if (t.progress !== 99) progress.set(t.id, 99)
        if (Date.now() < (fetchRetryAt.get(t.id) ?? 0)) break // last download failed: wait a little
        // parked since the poll (SANO: another account now): downloaded under its own account later, never under this one
        if (cannotRunHere(t)) break
        fetching.add(t.id)
        void finishTake(t.id, st.remoteId, gen)
        break
    }
  }
  if (progress.size) useRuns.setState((s) => ({ takes: s.takes.map((t) => (progress.has(t.id) && t.status === 'processing' ? { ...t, progress: progress.get(t.id)! } : t)) }))
  if (tokens.size) useRuns.setState((s) => ({ takes: s.takes.map((t) => (tokens.has(t.id) ? { ...t, tokens: tokens.get(t.id)! } : t)) }))
}

async function finishTake(id: string, remoteId: string, gen: number) {
  const t = findTake(id)
  const ctrl = new AbortController()
  fetchAborts.get(id)?.abort()
  fetchAborts.set(id, ctrl)
  let releaseResult: (() => void) | undefined
  try {
    if (!t) return
    const result = await getProvider(providerOf(t)).fetchResult(remoteId, {
      signal: ctrl.signal,
      onProgress: (p) => {
        if (fetchAborts.get(id) === ctrl && !ctrl.signal.aborted) reportTakeTransfer(id, p)
      },
    })
    // A provider may keep a download slot until the returned bytes have also left the persistence pipeline.
    releaseResult = (result as { release?: () => void }).release
    if (!stillProcessing(id, gen) || ctrl.signal.aborted) return // cancelled meanwhile
    const poster = result.poster ?? (result.video ? await posterFromVideo(result.video) : null)
    const posterId = poster ? await putBlob(poster, 'poster') : null
    const videoId = result.video ? await putBlob(result.video, 'video') : null
    if (!stillProcessing(id, gen)) return
    patchTake(id, { status: 'completed', progress: 100, finishedAt: Date.now(), posterId, videoId })
    fetchFailures.delete(id)
    fetchRetryAt.delete(id)
    emitRun('completed', t)
    if (useDownloadPrefs.getState().autoDownload) {
      // Lazy import avoids a static cycle (actions imports this store).
      void import('../actions').then(({ downloadTake }) => downloadTake(id, { auto: true }))
    }
  } catch (e) {
    // stopped on purpose (cancel / delete / project switch): not a failed download
    if (gen !== generation || ctrl.signal.aborted) return
    if (t && providerOf(t) !== 'mock') {
      // Bigger than SanoVids can take, or too slow to come within the time limit from 0: the same end every time —
      // say so now (paid, where to get it) rather than holding a download slot for five more tries.
      if (isResultTooLarge(e) || isResultTooSlow(e)) return void failTake(id, downloadFailedError(errorText(e), providerOf(t)))
      // Nothing fetched (too many downloads at once): ask again in a moment, not one of the tries.
      if (isResultDeferred(e)) return void fetchRetryAt.set(id, Date.now() + FETCH_DEFERRED_MS)
      // The remote video is finished and paid: a failed download (network, session…) must not end the take — a
      // "failed" take invites a re-run that pays again. Keep it at 99 % and try again later; give up after a while.
      const n = (fetchFailures.get(id) ?? 0) + 1
      fetchFailures.set(id, n)
      if (n <= FETCH_RETRY_MS.length) {
        fetchRetryAt.set(id, Date.now() + FETCH_RETRY_MS[n - 1])
        return
      }
      failTake(id, downloadFailedError(errorText(e), providerOf(t)))
      return
    }
    failTake(id, errorText(e))
  } finally {
    releaseResult?.()
    if (fetchAborts.get(id) === ctrl) {
      fetchAborts.delete(id)
      clearTakeTransfer(id)
    }
    if (gen === generation) fetching.delete(id)
  }
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message
  return String(e ?? 'Lỗi không rõ')
}

/** Selectors */
export const takesOf = (sceneId: string) => (s: RunsState) => s.takes.filter((t) => t.sceneId === sceneId)
export const latestTake = (takes: Take[], sceneId: string) =>
  takes.filter((t) => t.sceneId === sceneId).sort((a, b) => b.number - a.number)[0]
// Parked takes (cannotRunHere, e.g. old canvasapp takes after D270) never progress here: not "đang chạy".
export const activeCount = (s: RunsState) => s.takes.filter((t) => (t.status === 'queued' || t.status === 'processing') && !cannotRunHere(t)).length
/** parkedReason of each queued / running take that waits here, one entry per take (the queue's chip and banner). */
export const parkedReasons = (takes: readonly Take[]): string[] =>
  takes.flatMap((t) => {
    const why = t.status === 'queued' || t.status === 'processing' ? parkedReason(t) : null
    return why ? [why] : []
  })
const WAITS_FOR: Record<string, string> = { [SANO_LOGIN_WAIT]: 'chờ đăng nhập SANO', [SANO_OTHER_ACCOUNT_WAIT]: 'chờ tài khoản SanoVids khác', [SANO_UNAVAILABLE]: 'chờ mở trong SANO', [CANVASAPP_RETIRED_REASON]: 'tạm dừng' }
/** The queue chip / banner count of parkedReasons, with what they wait for ("2 take chờ đăng nhập SANO"). */
export const parkedCountText = (parked: readonly string[]): string => `${parked.length} take ${WAITS_FOR[parked[0]] ?? 'đang chờ'}`

// ---- React hooks with stable selections (zustand v5 needs useShallow for derived arrays) ----
import { useShallow } from 'zustand/react/shallow'

export function useSceneTakes(sceneId: string): Take[] {
  return useRuns(useShallow((s) => s.takes.filter((t) => t.sceneId === sceneId)))
}
export function useActiveCount(): number {
  return useRuns(activeCount)
}
/** restartWork() as a hook (stable object while the counts do not change). */
export function useRestartWork(): RestartWork {
  const sceneKey = useProject((s) => s.project.scenes.map((x) => x.id).join('|'))
  return useRuns(useShallow((s) => restartWork(s.takes, new Set(sceneKey ? sceneKey.split('|') : []))))
}
