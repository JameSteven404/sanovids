// Queue engine (store/runs.ts) driving a fake provider through the VideoProvider interface.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/imageStore', () => {
  let n = 0
  return {
    putBlob: vi.fn(async (_b: Blob, prefix = 'img') => `${prefix}_${++n}`),
    getBlob: vi.fn(async () => null),
    getUrl: vi.fn(async () => null),
    cachedUrl: () => null,
    deleteMedia: vi.fn(async () => undefined),
    dataUrlToBlob: () => new Blob(),
    useMediaUrl: () => null,
  }
})

import type { Project, Scene, Take } from '../../core/types'
import { CANVASAPP_RETIRED_REASON, getProvider, registerProvider, useProviderPrefs } from '../index'
import { applyDevAccessState, bareState } from '../devAccess'
import { ProviderError, type FetchResultOptions, type JobRequest, type RemoteStatus, type RunTake, type SettingsLimits, type VideoProvider } from '../types'
import { migrateTake } from '../../core/migrate'
import { transferLabel, useTakeTransfers } from '../../store/takeTransfers'
import type { VideoSettings } from '../../core/types'
import { useProject } from '../../store/project'
import {
  clearableTakes,
  checkTakesKey,
  currentRestartWork,
  isParkedTake,
  isUncertainSubmit,
  isUnverifiableSubmit,
  maybeBilledRunWarning,
  paidCancelledRunWarning,
  parkedCountText,
  parkedReason,
  parkedReasons,
  remoteVideoReady,
  requestInFlight,
  requestInFlightText,
  sendingCount,
  setEngineHooks,
  setEngineLockManager,
  stopEngine,
  UNKNOWN_SUBMIT_ERROR,
  unknownSubmitError,
  unverifiableSubmitError,
  useRuns,
} from '../../store/runs'
import type { LockManagerLike } from '../../store/engineLock'
import { capabilitiesFromModels } from '../capabilities'
import { retiredVideoReason } from '../../core/runRules'
import type { SiteJobClaim, SiteTakeDraft } from '../canvasapp/siteJobs'
import { accountKey } from '../canvasapp/adapter'
import { SANO_LOGIN_TEXT, SANO_LOGIN_WAIT, SANO_NOW_LIVE, SANO_OTHER_ACCOUNT, SANO_OTHER_ACCOUNT_WAIT } from '../sano/gateway'
import { getBlob } from '../../lib/imageStore'
import { jwt, stubInsideSano } from './insideSano'

const scene = (id: string, order: number, over: Partial<Scene> = {}): Scene => ({
  id,
  order,
  title: 'Cảnh ' + order,
  prompt: 'A hero walks',
  refs: [],
  videoRefs: [],
  presetId: null,
  settings: { model: 'seedance_2_5', mode: 't2v', duration: 5, resolution: '480p', ratio: '16:9' },
  firstFrame: null,
  lastFrame: null,
  color: null,
  position: { x: 0, y: order * 300 },
  note: '',
  ...over,
})

const project = (): Project => ({
  id: 'p',
  name: 'P',
  schemaVersion: 2,
  createdAt: 0,
  updatedAt: 0,
  presets: [],
  settings: { autoRenumber: true },
  assets: [{ id: 'a', kind: 'character', name: 'Elara', tag: 'Elara', description: '', imageIds: ['i1', 'i2'], color: '#fff', position: null }],
  scenes: [scene('s1', 1, { refs: ['a'], prompt: '@image_1 runs' }), scene('s2', 2)],
})

/** Fake provider: statuses are set by the test. 'dev' declares no poll floor (polled every engine tick). */
function fakeProvider(id: 'mock' | 'canvasapp' | 'dev', pollIntervalMs = 0) {
  const statuses = new Map<string, RemoteStatus>()
  const submitted: JobRequest[] = []
  const cancelled: string[] = []
  let polls = 0
  const p: VideoProvider = {
    id,
    label: id,
    ...(id === 'dev' ? { minPollIntervalMs: 0 } : {}),
    available: async () => ({ ok: true }),
    capabilities: (m) => capabilitiesFromModels(m, { maxConcurrency: 2, pollIntervalMs }),
    submit: async (req) => {
      submitted.push(req)
      const remoteId = 'r_' + req.key
      statuses.set(remoteId, { remoteId, state: 'queued' })
      return { remoteId }
    },
    poll: async (ids) => {
      polls++
      return ids.map((rid) => statuses.get(rid)!).filter(Boolean)
    },
    fetchResult: async () => ({ video: new Blob(['v'], { type: 'video/mp4' }), poster: new Blob(['p'], { type: 'image/jpeg' }) }),
    cancel: (rid) => void cancelled.push(rid),
  }
  return { p, statuses, submitted, cancelled, polls: () => polls }
}

const realMock = getProvider('mock')
const realDev = getProvider('dev')
const take = (id: string) => useRuns.getState().takes.find((t) => t.id === id) as RunTake

/**
 * A take of the old demo provider as an older version saved it (queued, paid with demo credits): new takes never run
 * on 'mock' any more, but saved ones still run, refund and cancel as before.
 */
const legacyTake = (id: string, sceneId: string, over: Partial<Take> = {}): Take => ({
  id,
  sceneId,
  number: 1,
  status: 'queued',
  progress: 0,
  createdAt: 1,
  startedAt: null,
  finishedAt: null,
  promptSnapshot: 'A hero walks',
  rawPromptSnapshot: 'A hero walks',
  refsSnapshot: [],
  videoRefsSnapshot: [],
  settings: project().scenes[1].settings,
  cost: 4,
  starred: false,
  posterId: null,
  videoId: null,
  error: null,
  position: null,
  provider: 'mock',
  remoteId: null,
  charged: true,
  ...over,
})

/** A finished take of scene s1 (usable as a reference video). */
const finishedTake = (id: string): Take => ({
  id,
  sceneId: 's1',
  number: 1,
  status: 'completed',
  progress: 100,
  createdAt: 0,
  startedAt: 0,
  finishedAt: 0,
  promptSnapshot: '',
  rawPromptSnapshot: '',
  refsSnapshot: [],
  videoRefsSnapshot: [],
  settings: project().scenes[0].settings,
  cost: 0,
  starred: false,
  posterId: null,
  videoId: 'v',
  error: null,
  position: null,
})

/** Web Locks stand-in shared by "tabs": `otherTab(name)` holds a lock until the returned function is called. */
function fakeLocks() {
  const held = new Set<string>()
  const m: LockManagerLike & { held: Set<string>; otherTab: (name: string) => () => void } = {
    held,
    request: async (name, _opts, cb) => {
      await Promise.resolve() // granted asynchronously, like the browser
      if (held.has(name)) return cb(null)
      held.add(name)
      try {
        return await cb({ name })
      } finally {
        held.delete(name)
      }
    },
    otherTab: (name) => {
      held.add(name)
      return () => held.delete(name)
    },
  }
  return m
}

beforeEach(() => {
  // Default: no Web Locks API (this tab owns the engine). Tests of the lock install a fake one.
  setEngineLockManager(null)
  setEngineHooks({})
  vi.useFakeTimers()
  useProject.getState().loadProject(project())
  useRuns.getState().loadRuns({ takes: [], credits: 100, spent: 0 })
})
afterEach(() => {
  useRuns.getState().loadRuns({ takes: [], credits: 377, spent: 0 })
  // let the (fake-timer) engine see the empty queue and stop, so the next test starts a fresh one
  vi.advanceTimersByTime(250)
  vi.useRealTimers()
  registerProvider(realMock)
  registerProvider(realDev)
  useProviderPrefs.setState({ provider: 'dev' })
  delete (globalThis as { window?: unknown }).window
})
afterAll(() => {
  registerProvider(realMock)
  registerProvider(realDev)
  setEngineLockManager(undefined)
  setEngineHooks({})
})

describe('runs engine with a provider', () => {
  it('submits, stores the remote id, follows progress and stores the result (new takes run on dev mode)', async () => {
    const f = fakeProvider('dev')
    registerProvider(f.p)
    const r = useRuns.getState().enqueue(['s1'])
    expect(r.queued).toBe(1)
    expect(useRuns.getState().credits).toBe(100) // the old demo wallet is never charged by new takes
    const id = useRuns.getState().takes[0].id
    expect(take(id)).toMatchObject({ provider: 'dev', charged: false })

    await vi.advanceTimersByTimeAsync(250)
    expect(take(id).status).toBe('processing')
    expect(take(id).remoteId).toBe('r_' + id)
    expect(take(id).provider).toBe('dev')
    // request built from the snapshot: @image order, compiled prompt, idempotency key
    expect(f.submitted[0]).toMatchObject({ key: id, prompt: '@image_1 runs', sceneCode: 'S01', images: [{ n: 1, imageId: 'i1' }, { n: 2, imageId: 'i2' }] })
    // the take's own project + scene (the canvasapp gateway names its bridge node after them)
    expect(f.submitted[0]).toMatchObject({ sceneId: 's1', sanovidsProjectId: 'p' })

    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'processing', progress: 40 })
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id).progress).toBe(40)

    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'completed', progress: 100 })
    await vi.advanceTimersByTimeAsync(450)
    const done = take(id)
    expect(done.status).toBe('completed')
    expect(done.progress).toBe(100)
    expect(done.posterId).toMatch(/^poster_/)
    expect(done.videoId).toMatch(/^video_/)
  })

  it("keeps the tokens a provider's wallet withheld, then charged (SANO): from the submit, then every poll, a failure too", async () => {
    // engine-only (provider-agnostic): only SANO sends tokens in the app
    const f = fakeProvider('dev')
    const submit = f.p.submit
    f.p.submit = async (req) => ({ ...(await submit(req)), tokens: { withheld: 326500 } })
    registerProvider(f.p)
    useRuns.getState().enqueue(['s1', 's2'])
    const [a, b] = useRuns.getState().takes.map((t) => t.id)
    await vi.advanceTimersByTimeAsync(500) // both sent
    expect([take(a).tokens, take(b).tokens]).toEqual([{ withheld: 326500 }, { withheld: 326500 }])
    f.statuses.set('r_' + a, { remoteId: 'r_' + a, state: 'completed', progress: 100, tokens: { withheld: 326500, charged: 300000 } })
    f.statuses.set('r_' + b, { remoteId: 'r_' + b, state: 'failed', error: 'boom', tokens: { charged: 0 } })
    await vi.advanceTimersByTimeAsync(450)
    expect(take(a)).toMatchObject({ status: 'completed', tokens: { withheld: 326500, charged: 300000 } })
    expect(take(b)).toMatchObject({ status: 'failed', tokens: { withheld: 326500, charged: 0 } })
  })

  it('an old demo take still runs, and a failure reported by the provider refunds its demo credits', async () => {
    const f = fakeProvider('mock')
    registerProvider(f.p)
    useRuns.getState().loadRuns({ takes: [legacyTake('old1', 's2')], credits: 96, spent: 4 })
    const id = 'old1'
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'processing', remoteId: 'r_old1' })
    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'failed', progress: 55, error: 'boom' })
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'failed', error: 'boom', progress: 55 })
    expect(useRuns.getState()).toMatchObject({ credits: 100, spent: 0 })
  })

  it('cancelling an old demo take refunds and tells the provider', async () => {
    const f = fakeProvider('mock')
    registerProvider(f.p)
    useRuns.getState().loadRuns({ takes: [legacyTake('old1', 's2')], credits: 96, spent: 4 })
    const id = 'old1'
    await vi.advanceTimersByTimeAsync(250)
    useRuns.getState().cancel(id)
    expect(take(id).status).toBe('cancelled')
    expect(f.cancelled).toEqual(['r_' + id])
    expect(useRuns.getState().credits).toBe(100)
  })

  it('respects the mock concurrency setting (old demo takes)', async () => {
    const f = fakeProvider('mock')
    registerProvider(f.p)
    useRuns.getState().setMock({ concurrency: 1 })
    useRuns.getState().loadRuns({ takes: [legacyTake('old1', 's1'), legacyTake('old2', 's2', { createdAt: 2 })], credits: 92, spent: 8 })
    await vi.advanceTimersByTimeAsync(450)
    expect(useRuns.getState().takes.map((t) => t.status).sort()).toEqual(['processing', 'queued'])
    useRuns.getState().setMock({ concurrency: 3 })
  })

  it('a submit error fails an old demo take and refunds', async () => {
    const f = fakeProvider('mock')
    f.p.submit = async () => {
      throw new Error('Không gửi được')
    }
    registerProvider(f.p)
    useRuns.getState().loadRuns({ takes: [legacyTake('old1', 's2')], credits: 96, spent: 4 })
    await vi.advanceTimersByTimeAsync(250)
    expect(useRuns.getState().takes[0]).toMatchObject({ status: 'failed', error: 'Không gửi được' })
    expect(useRuns.getState().credits).toBe(100)
  })

  it('remote provider: no local credit, gentle polling, resume after reload without resubmitting', async () => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    const f = fakeProvider('canvasapp', 20_000)
    registerProvider(f.p)
    useProviderPrefs.setState({ provider: 'canvasapp' })

    const r = useRuns.getState().enqueue(['s2'])
    expect(r.queued).toBe(1)
    expect(useRuns.getState().credits).toBe(100)
    const id = useRuns.getState().takes[0].id
    expect(take(id)).toMatchObject({ provider: 'canvasapp', charged: false })

    await vi.advanceTimersByTimeAsync(1000)
    expect(f.polls()).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.polls()).toBe(1) // not before the provider's interval (≥ 15 s)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.polls()).toBe(2)

    // reload: a remote job that was processing keeps its remote id and is not submitted again
    const saved = useRuns.getState().takes
    useRuns.getState().loadRuns({ takes: saved, credits: 100, spent: 0 })
    expect(take(id).status).toBe('processing')
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.submitted.length).toBe(1)

    // failure of a remote job does not add demo credits
    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'failed', error: 'x' })
    await vi.advanceTimersByTimeAsync(21_000)
    expect(take(id).status).toBe('failed')
    expect(useRuns.getState().credits).toBe(100)
  })

  it('remote provider: scenes with retired @video text are skipped (reference videos were retired)', () => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    registerProvider(fakeProvider('canvasapp', 20_000).p)
    useProviderPrefs.setState({ provider: 'canvasapp' })
    useRuns.setState({ takes: [finishedTake('tk')] })
    useProject.getState().loadProject({ ...project(), scenes: [scene('s1', 1), scene('s2', 2, { legacyVideoRefs: ['tk'], prompt: '@video_1 again' })] })
    const [c] = useRuns.getState().check(['s2'])
    expect(c.ok).toBe(false)
    expect(c.reason).toBe(retiredVideoReason(['@video_1']))
  })

  describe('what the gateway runs now (settingsLimits): a sure refusal skips, a guess only warns', () => {
    const H3: VideoSettings = { model: 'minimax_h3', mode: 'i2v', duration: 5, resolution: '768p', ratio: '16:9' }
    const LOCKED = 'MiniMax-H3 hiện không khả dụng trên canvasapp.'
    const limitsOf = (source: SettingsLimits['source'], firm: boolean): SettingsLimits => ({
      source,
      firm,
      issues: (s) => (source !== 'none' && s.model === 'minimax_h3' ? [{ field: 'model', reason: LOCKED }] : []),
    })
    const withLimits = (limits: SettingsLimits) => {
      const f = fakeProvider('dev')
      registerProvider({ ...f.p, settingsLimits: () => limits })
      useProject.getState().loadProject({ ...project(), scenes: [scene('s1', 1, { refs: ['a'], prompt: '@image_1 runs', settings: H3 }), scene('s2', 2)] })
      return f
    }

    it('a firm read: the scene is skipped with the reason (no final period), nothing is sent; all refused → error', async () => {
      const f = withLimits(limitsOf('server', true))
      const [h3, sd] = useRuns.getState().check(['s1', 's2'])
      expect(h3).toMatchObject({ ok: false, reason: 'MiniMax-H3 hiện không khả dụng trên canvasapp', warnings: [] })
      expect(sd).toMatchObject({ ok: true, reason: null })
      expect(useRuns.getState().enqueue(['s1'])).toEqual({ queued: 0, cost: 0, skipped: [{ sceneId: 's1', reason: h3.reason }], error: 'Không có cảnh nào chạy được.' })
      expect(useRuns.getState().enqueue(['s1', 's2'])).toMatchObject({ queued: 1, skipped: [{ sceneId: 's1' }] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(f.submitted.map((r) => r.sceneId)).toEqual(['s2'])
    })

    it('the scene’s own problems come first (an empty prompt says so, not the gateway)', () => {
      withLimits(limitsOf('server', true))
      useProject.getState().loadProject({ ...project(), scenes: [scene('s1', 1, { prompt: '  ', settings: H3 })] })
      expect(useRuns.getState().check(['s1'])[0].reason).toBe('Prompt trống')
    })

    it.each([
      ['an older read (not firm)', limitsOf('server', false), /theo lần đọc cấu hình model trước/],
      ['canvasapp’s fallbacks (unreadable)', limitsOf('fallback', false), /chưa đọc được cấu hình model/],
    ])('%s: runnable, with a "Có thể bị từ chối" warning (the submit reads again and decides)', async (_name, limits, why) => {
      const f = withLimits(limits)
      const [h3, sd] = useRuns.getState().check(['s1', 's2'])
      expect(h3.ok).toBe(true)
      expect(h3.warnings).toHaveLength(1)
      expect(h3.warnings[0]).toMatch(/^Có thể bị từ chối khi gửi \(không tốn credit dev\): MiniMax-H3 hiện không khả dụng trên canvasapp — /)
      expect(h3.warnings[0]).toMatch(why)
      expect(sd.warnings).toEqual([])
      expect(useRuns.getState().enqueue(['s1']).queued).toBe(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(f.submitted).toHaveLength(1)
    })

    it('nothing known ("none") or a provider without settingsLimits: as before', () => {
      withLimits(limitsOf('none', false))
      expect(useRuns.getState().check(['s1'])[0]).toMatchObject({ ok: true, warnings: [] })
      registerProvider(fakeProvider('dev').p)
      expect(useRuns.getState().check(['s1'])[0]).toMatchObject({ ok: true, warnings: [] })
    })

    it('retry() of an "unknown" take is never held back (it may only find the job it already has)', () => {
      withLimits(limitsOf('server', true))
      const unknown: Take = { ...finishedTake('u1'), sceneId: 's1', status: 'failed', videoId: null, error: UNKNOWN_SUBMIT_ERROR, provider: 'dev', remoteId: null, submitUnknown: true, settings: H3 }
      useRuns.setState({ takes: [unknown] })
      expect(useRuns.getState().retry('u1')).toMatchObject({ queued: 1, skipped: [] })
      expect(useRuns.getState().takes).toHaveLength(1)
      expect(useRuns.getState().takes[0]).toMatchObject({ id: 'u1', status: 'queued' })
    })
  })

  describe('retired reference videos: @video text blocks, old links never do, no request carries a video', () => {
    const load = (...scenes: Scene[]) => {
      useRuns.setState({ takes: [finishedTake('tk')] })
      useProject.getState().loadProject({ ...project(), scenes })
    }

    it('development mode: @video text is refused by name and never submitted; the scene that only had the link runs', async () => {
      const f = fakeProvider('dev')
      registerProvider(f.p)
      load(scene('s1', 1, { legacyVideoRefs: ['tk'], prompt: '@video_1 again' }), scene('s2', 2, { legacyVideoRefs: ['tk'], prompt: 'token removed' }))
      const checks = useRuns.getState().check(['s1', 's2'])
      expect(checks.map((c) => c.reason)).toEqual([retiredVideoReason(['@video_1']), null])
      const r = useRuns.getState().enqueue(['s1', 's2'])
      expect(r).toMatchObject({ queued: 1, skipped: [{ sceneId: 's1', reason: retiredVideoReason(['@video_1']) }] })
      expect(useRuns.getState().takes.find((t) => t.sceneId === 's2')?.videoRefsSnapshot).toEqual([])
      await vi.advanceTimersByTimeAsync(1000)
      expect(f.submitted.map((q) => q.sceneId)).toEqual(['s2'])
      expect(f.submitted[0]).not.toHaveProperty('videos')
    })

    it('H3 t2v / transform with old links and no @video token run, and send no video', async () => {
      const f = fakeProvider('dev')
      registerProvider({ ...f.p, capabilities: (m) => capabilitiesFromModels(m, { maxConcurrency: 3, pollIntervalMs: 0 }) })
      load(
        scene('s1', 1, { legacyVideoRefs: ['tk'], settings: { model: 'minimax_h3', mode: 't2v', duration: 5, resolution: '768p', ratio: '16:9' } }),
        scene('s2', 2, {
          legacyVideoRefs: ['tk'],
          settings: { model: 'minimax_h3', mode: 'transform', duration: 5, resolution: '768p', ratio: '16:9' },
          firstFrame: 'a',
          lastFrame: 'a',
        }),
        // a link to a deleted take does not matter either: pinned as runnable
        scene('s3', 3, { legacyVideoRefs: ['deleted'], settings: { model: 'minimax_h3', mode: 't2v', duration: 5, resolution: '768p', ratio: '16:9' } }),
      )
      expect(useRuns.getState().check(['s1', 's2', 's3']).map((c) => c.reason)).toEqual([null, null, null])
      const r = useRuns.getState().enqueue(['s1', 's2', 's3'])
      expect(r.queued).toBe(3)
      await vi.advanceTimersByTimeAsync(1000)
      expect(f.submitted).toHaveLength(3)
      for (const req of f.submitted) expect(req).not.toHaveProperty('videos')
    })
  })

  it('loadRuns puts demo jobs that were processing back in the queue', () => {
    const t = { ...(useRuns.getState().takes[0] ?? {}), id: 'old', sceneId: 's1', number: 1, status: 'processing', progress: 50, startedAt: 5, createdAt: 1 } as Take
    useRuns.getState().loadRuns({ takes: [t], credits: 10, spent: 0 })
    expect(take('old')).toMatchObject({ status: 'queued', progress: 0, startedAt: null })
  })

  it('enqueue keeps the full image key list of the refs (before the model cap)', () => {
    useRuns.getState().enqueue(['s1', 's2'])
    const [a, b] = useRuns.getState().takes
    expect(a.imageKeysSnapshot).toEqual(['a:i1', 'a:i2'])
    expect(b.imageKeysSnapshot).toEqual([])
    expect(a).toMatchObject({ provider: 'dev', remoteId: null, charged: false, framesSnapshot: { first: null, last: null } })
  })

  it('a remote take left running without a remote id fails and is never submitted again', async () => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    const f = fakeProvider('canvasapp', 20_000)
    f.p.submit = (req) => {
      f.submitted.push(req)
      return new Promise(() => undefined) // the page "closes" while submitting
    }
    registerProvider(f.p)
    useProviderPrefs.setState({ provider: 'canvasapp' })
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    expect(f.submitted.length).toBe(1)
    expect(take(id)).toMatchObject({ status: 'processing', remoteId: null })

    // reload with the data saved meanwhile
    useRuns.getState().loadRuns({ takes: useRuns.getState().takes, credits: 100, spent: 0 })
    expect(take(id)).toMatchObject({ status: 'failed', error: UNKNOWN_SUBMIT_ERROR })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.submitted.length).toBe(1)
    expect(useRuns.getState().credits).toBe(100)
  })

  it('only the tab holding the engine lock runs jobs; another tab takes over when it is released', async () => {
    const locks = fakeLocks()
    setEngineLockManager(locks)
    const takeover = vi.fn(async () => true)
    setEngineHooks({ beforeTakeover: takeover })
    const releaseOther = locks.otherTab('sanovids-engine:p')
    const f = fakeProvider('dev')
    registerProvider(f.p)

    useRuns.getState().enqueue(['s2'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.submitted.length).toBe(0)
    expect(useRuns.getState().engineElsewhere).toBe(true)
    expect(useRuns.getState().takes[0].status).toBe('queued')

    releaseOther()
    await vi.advanceTimersByTimeAsync(3500)
    expect(takeover).toHaveBeenCalledWith('p')
    expect(useRuns.getState().engineElsewhere).toBe(false)
    expect(f.submitted.length).toBe(1)
    expect(locks.held.has('sanovids-engine:p')).toBe(true)

    // done → idle → the lock is let go
    const id = useRuns.getState().takes[0].id
    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'completed', progress: 100 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(take(id).status).toBe('completed')
    expect(locks.held.has('sanovids-engine:p')).toBe(false)
  })

  it('a tab that only displays progress leaves running takes alone', async () => {
    const locks = fakeLocks()
    setEngineLockManager(locks)
    locks.otherTab('sanovids-engine:p')
    const t = {
      id: 'old', sceneId: 's1', number: 1, status: 'processing', progress: 50, createdAt: 1, startedAt: 5, finishedAt: null,
      promptSnapshot: '', rawPromptSnapshot: '', refsSnapshot: [], videoRefsSnapshot: [], settings: project().scenes[0].settings,
      cost: 4, starred: false, posterId: null, videoId: null, error: null, position: null, provider: 'mock', remoteId: 'old',
    } as Take
    useRuns.getState().loadRuns({ takes: [t], credits: 10, spent: 0 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(take('old')).toMatchObject({ status: 'processing', progress: 50, startedAt: 5 })
    expect(useRuns.getState().engineElsewhere).toBe(true)
  })

  it('beforeTakeover = false: nothing runs and the lock is given back', async () => {
    const locks = fakeLocks()
    setEngineLockManager(locks)
    setEngineHooks({ beforeTakeover: async () => false })
    const f = fakeProvider('dev')
    registerProvider(f.p)
    useRuns.getState().enqueue(['s2'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.submitted.length).toBe(0)
    expect(locks.held.size).toBe(0)
  })
})

describe('takes of a newer SanoVids build (foreignProvider)', () => {
  /** A take as a newer build saved it: a provider this build does not know, maybe still running there. */
  const newerTake = (id: string, status: Take['status'], over: Record<string, unknown> = {}) =>
    ({ ...legacyTake(id, 's2'), status, provider: 'newsite', remoteId: 'job-' + id, charged: true, ...over }) as unknown as Take

  it('loaded queued / running: parked as failed, never submitted, polled, refunded or counted as work', async () => {
    const f = fakeProvider('mock')
    registerProvider(f.p)
    useRuns.getState().loadRuns({
      takes: [newerTake('q', 'queued'), newerTake('p', 'processing', { progress: 40 }), newerTake('done', 'completed', { remoteId: null })],
      credits: 100,
      spent: 0,
    })
    for (const id of ['q', 'p']) {
      expect(take(id)).toMatchObject({ status: 'failed', foreignStatus: id === 'q' ? 'queued' : 'processing', foreignProvider: 'newsite', provider: 'mock', charged: false, remoteId: 'job-' + id })
      expect(take(id).error).toContain('SanoVids bản mới hơn')
    }
    expect(take('done')).toMatchObject({ status: 'completed', foreignProvider: 'newsite', charged: false })
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.submitted).toEqual([])
    expect(f.polls()).toBe(0)
    expect(take('p')).toMatchObject({ status: 'failed', progress: 40 })
    // cancelling / removing them gives back no demo credit (they were never paid here)
    useRuns.getState().cancel('p')
    useRuns.getState().removeTakes(['q'])
    expect(useRuns.getState()).toMatchObject({ credits: 100, spent: 0 })
  })

  it('the engine parks one it finds running (backstop of migrate) instead of adopting or running it', async () => {
    const f = fakeProvider('mock')
    registerProvider(f.p)
    const dev = fakeProvider('dev')
    registerProvider(dev.p)
    const raw = { ...newerTake('x', 'processing'), provider: 'mock', foreignProvider: 'newsite', charged: false } as Take
    const queued = { ...raw, id: 'y', status: 'queued', remoteId: null } as Take
    useRuns.setState({ takes: [raw, queued] })
    useRuns.getState().enqueue(['s1']) // starts the engine (a dev take of this build)
    await vi.advanceTimersByTimeAsync(1000)
    expect(take('x')).toMatchObject({ status: 'failed', foreignStatus: 'processing', remoteId: 'job-x' })
    expect(take('y')).toMatchObject({ status: 'failed', foreignStatus: 'queued' })
    expect(f.submitted).toEqual([]) // the mock provider never saw them
    expect(dev.submitted.map((r) => r.sceneCode)).toEqual(['S01']) // this build's own take ran as usual
  })
})

describe('takes of a newer build’s model on a provider this build knows (foreignModel)', () => {
  const kling = { model: 'kling_3', mode: 't2v', duration: 10, resolution: '1080p', ratio: '16:9' }
  const newerModelTake = (id: string, status: Take['status'], over: Record<string, unknown> = {}) =>
    ({ ...legacyTake(id, 's2'), status, provider: 'canvasapp', remoteId: null, charged: true, settings: kling, ...over }) as unknown as Take

  it('loaded queued / running (no remote id yet): parked, never submitted, looked up or failed over it', async () => {
    const canvas = fakeProvider('canvasapp')
    const recovered: JobRequest[] = []
    canvas.p.recover = async (req) => (recovered.push(req), null)
    registerProvider(canvas.p)
    useRuns.getState().loadRuns({ takes: [newerModelTake('q', 'queued'), newerModelTake('p', 'processing', { startedAt: 5 })], credits: 100, spent: 0 })
    for (const id of ['q', 'p']) {
      expect(take(id)).toMatchObject({ status: 'failed', foreignStatus: id === 'q' ? 'queued' : 'processing', foreignModel: 'kling_3', provider: 'canvasapp' })
    }
    await vi.advanceTimersByTimeAsync(2000)
    expect(canvas.submitted).toEqual([])
    expect(recovered).toEqual([])
    expect(canvas.polls()).toBe(0)
    expect(useRuns.getState()).toMatchObject({ credits: 100, spent: 0 })
  })

  it('backstop: a take with an unknown model that reaches the engine is never sent (failed before the provider sees it)', async () => {
    const dev = fakeProvider('dev')
    registerProvider(dev.p)
    // no marker (as if it never went through migrate): the engine itself refuses it
    useRuns.setState({ takes: [{ ...newerModelTake('z', 'queued'), provider: 'dev' } as Take] })
    useRuns.getState().enqueue(['s1'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(take('z')).toMatchObject({ status: 'failed' })
    expect(take('z').error).toContain('Model của video này không có trong bản SanoVids này')
    expect(dev.submitted.map((r) => r.model)).toEqual(['seedance_2_5']) // only this build's own take
  })

  it('"Dọn job lỗi/đã huỷ" never deletes a parked take of a newer build (it may still be running — and paid — there)', () => {
    useRuns.getState().loadRuns({
      takes: [
        newerModelTake('parked', 'processing', { remoteId: 'prj:job' }),
        { ...legacyTake('f', 's2'), status: 'failed', error: 'boom' },
        { ...legacyTake('c', 's2'), status: 'cancelled' },
        { ...legacyTake('done', 's2'), status: 'completed' },
        { ...legacyTake('newerDone', 's2'), status: 'failed', provider: 'newsite' } as unknown as Take, // failed there: an ordinary failed take
      ],
      credits: 100,
      spent: 0,
    })
    expect(take('parked')).toMatchObject({ status: 'failed', foreignStatus: 'processing' })
    expect(isParkedTake(take('parked'))).toBe(true)
    expect(clearableTakes(useRuns.getState().takes).map((t) => t.id)).toEqual(['f', 'c', 'newerDone'])
  })

  it('backstop: a running one without a remote id is parked, never looked up', async () => {
    const canvas = fakeProvider('canvasapp')
    const recovered: JobRequest[] = []
    canvas.p.recover = async (req) => (recovered.push(req), null)
    registerProvider(canvas.p)
    const dev = fakeProvider('dev')
    registerProvider(dev.p)
    useRuns.setState({ takes: [newerModelTake('r', 'processing', { startedAt: 5 })] })
    useRuns.getState().enqueue(['s1'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(recovered).toEqual([])
    expect(take('r')).toMatchObject({ status: 'failed', foreignStatus: 'processing', foreignModel: 'kling_3' })
  })
})

describe('runs engine: downloading a finished video (abort, progress, refusals)', () => {
  /** A dev take that is processing on the fake provider, its job finished: the engine downloads it on the next tick. */
  async function finished(f: ReturnType<typeof fakeProvider>) {
    registerProvider(f.p)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'completed', progress: 100 })
    return id
  }
  /** fetchResult that waits until settled by hand (and records the options it got). */
  function manualFetch(f: ReturnType<typeof fakeProvider>) {
    const calls: { opts: FetchResultOptions | undefined; resolve: () => void; reject: (e: unknown) => void }[] = []
    f.p.fetchResult = (_rid, opts) =>
      new Promise((resolve, reject) => calls.push({ opts, resolve: () => resolve({ video: new Blob(['v'], { type: 'video/mp4' }), poster: new Blob(['p']) }), reject }))
    return calls
  }

  it('passes a signal and a progress callback; progress shows as "Đang tải về …" and is cleared when it completes', async () => {
    const f = fakeProvider('dev')
    const calls = manualFetch(f)
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(1)
    expect(calls[0].opts?.signal).toBeInstanceOf(AbortSignal)
    calls[0].opts!.onProgress!({ received: 45, total: 100 })
    expect(transferLabel(useTakeTransfers.getState().byTake[id])).toBe('Đang tải về 45%')
    calls[0].resolve()
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id).status).toBe('completed')
    expect(useTakeTransfers.getState().byTake).toEqual({})
  })

  it('cancel() aborts the download; the aborted fetch is not a failure (no retry counted, take stays cancelled)', async () => {
    const f = fakeProvider('dev')
    const calls = manualFetch(f)
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(250)
    calls[0].opts!.onProgress!({ received: 10, total: null })
    useRuns.getState().cancel(id)
    expect(calls[0].opts!.signal!.aborted).toBe(true)
    calls[0].reject(Object.assign(new Error('Đã dừng tải video.'), { code: 'aborted' }))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(take(id)).toMatchObject({ status: 'cancelled', error: 'Đã huỷ' })
    expect(calls).toHaveLength(1)
    expect(useTakeTransfers.getState().byTake).toEqual({})
  })

  it('a video over the size cap fails the take at once (paid wording), never five tries', async () => {
    const f = fakeProvider('dev')
    let tries = 0
    f.p.fetchResult = async () => {
      tries++
      throw Object.assign(new Error('Video lớn hơn 1 GB — SanoVids không tải về máy được.'), { code: 'too-large' })
    }
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(take(id).status).toBe('failed')
    expect(take(id).error).toContain('đã trừ credit dev')
    expect(take(id).error).toContain('Video lớn hơn 1 GB')
    expect(tries).toBe(1)
  })

  it('a download that outlived the gateway’s time limit and could not continue (too-slow) fails at once — no new try from 0', async () => {
    const f = fakeProvider('dev')
    let tries = 0
    f.p.fetchResult = async () => {
      tries++
      throw Object.assign(new Error('Tải video quá 60 phút nên SanoVids dừng lại.'), { code: 'too-slow' })
    }
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(take(id).status).toBe('failed')
    expect(take(id).error).toContain('đã trừ credit dev')
    expect(take(id).error).toContain('Tải video quá 60 phút')
    expect(tries).toBe(1)
  })

  it('remoteVideoReady: only once the job is finished — while it downloads and while it waits for the next try', async () => {
    const f = fakeProvider('dev')
    const calls = manualFetch(f)
    registerProvider(f.p)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    expect(remoteVideoReady(id)).toBe(false) // queued
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id).status).toBe('processing')
    expect(remoteVideoReady(id)).toBe(false) // the job still runs on the site
    f.statuses.set('r_' + id, { remoteId: 'r_' + id, state: 'completed', progress: 100 })
    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(1)
    expect(remoteVideoReady(id)).toBe(true) // downloading
    calls[0].reject(Object.assign(new Error('Mất kết nối khi đang tải video.'), { code: 'network' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(take(id).status).toBe('processing')
    expect(remoteVideoReady(id)).toBe(true) // waiting for the next try: the video exists all the same
    await vi.advanceTimersByTimeAsync(31_000)
    expect(calls).toHaveLength(2)
    calls[1].resolve()
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id).status).toBe('completed')
    expect(remoteVideoReady(id)).toBe(false)
  })

  it('"too many downloads at once" (deferred) is never counted as a failed try: five of them never fail the take', async () => {
    const f = fakeProvider('dev')
    let tries = 0
    f.p.fetchResult = async () => {
      tries++
      if (tries <= 6) throw Object.assign(new Error('Đang tải quá nhiều video cùng lúc — SanoVids tải video này sau.'), { code: 'deferred' })
      return { video: new Blob(['v'], { type: 'video/mp4' }), poster: new Blob(['p']) }
    }
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(6 * 16_000)
    expect(tries).toBe(7)
    expect(take(id).status).toBe('completed')
  })

  it('reloading the same project mid-download: the old download is aborted, and its late end never touches the new one', async () => {
    const f = fakeProvider('dev')
    const calls = manualFetch(f)
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(1)
    useRuns.getState().loadRuns({ takes: useRuns.getState().takes, credits: 100, spent: 0 }) // persist reload, same project
    expect(calls[0].opts!.signal!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(2) // downloaded again by the restarted engine
    calls[1].opts!.onProgress!({ received: 30, total: 100 })
    calls[0].reject(Object.assign(new Error('Đã dừng tải video.'), { code: 'aborted' })) // the old one ends late
    await vi.advanceTimersByTimeAsync(0)
    expect(transferLabel(useTakeTransfers.getState().byTake[id])).toBe('Đang tải về 30%') // not cleared by the old one
    useRuns.getState().cancel(id)
    expect(calls[1].opts!.signal!.aborted).toBe(true) // its controller is still the one cancel() reaches
    calls[1].reject(new Error('aborted'))
    await vi.advanceTimersByTimeAsync(0)
    expect(take(id).status).toBe('cancelled')
  })

  it('a failed download clears its progress; the take keeps waiting at 99 % for the next try', async () => {
    const f = fakeProvider('dev')
    const calls = manualFetch(f)
    const id = await finished(f)
    await vi.advanceTimersByTimeAsync(250)
    calls[0].opts!.onProgress!({ received: 10, total: 100 })
    calls[0].reject(Object.assign(new Error('Mất kết nối khi đang tải video.'), { code: 'network' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(useTakeTransfers.getState().byTake).toEqual({})
    expect(take(id)).toMatchObject({ status: 'processing', progress: 99 })
  })
})

describe('runs engine: imported takes ("Nhập job" — the job was made on canvasapp’s page)', () => {
  const draft = (jobId: string, sceneId: string, createdAt: number | null): SiteTakeDraft => ({
    jobId,
    remoteId: `proj:${jobId}`,
    nodeId: 'node',
    sceneId,
    job: { job_id: jobId, status: 'processing' },
    jobName: `Video ${jobId}`,
    createdAt,
    progress: 30,
    reimport: false,
    settings: { model: 'seedance_2_5', mode: 't2v', duration: 5, resolution: '480p', ratio: '16:9' },
    unknown: ['resolution'],
    inferred: [],
    prompt: 'A hero walks',
    refs: [],
    imageKeys: [],
    frames: { first: null, last: null },
    cost: 0,
    hint: null,
  })

  it('only claimed drafts become takes — processing with their remote id, numbered in creation order; polled and finished, never submitted', async () => {
    const f = fakeProvider('dev')
    registerProvider(f.p)
    useRuns.setState({ takes: [{ ...finishedTake('old'), sceneId: 's2', number: 3 }] })
    const asked: SiteJobClaim[] = []
    const res = useRuns.getState().importTakes({
      projectId: 'p',
      provider: 'dev',
      drafts: [draft('job_b', 's2', 2000), draft('job_a', 's2', 1000), draft('job_x', 's2', 1500), draft('gone', 's9', 1)],
      claim: (c) => {
        asked.push(...c)
        return c.filter((x) => x.job.job_id !== 'job_x').map((x) => x.key)
      },
    })
    expect(asked.map((c) => c.job.job_id)).toEqual(['job_a', 'job_x', 'job_b'])
    expect(res.skipped).toEqual([
      { jobId: 'gone', code: 'scene-gone' },
      { jobId: 'job_x', code: 'claimed' },
    ])
    const [a, b] = res.takeIds.map(take)
    expect([a.number, b.number]).toEqual([4, 5])
    expect(a).toMatchObject({ status: 'processing', remoteId: 'proj:job_a', provider: 'dev', charged: false, progress: 30, createdAt: 1000, startedAt: 1000, imported: { jobName: 'Video job_a', unknown: ['resolution'], inferred: [] } })
    // the same job again (a second scan / click) is never a second take
    expect(useRuns.getState().importTakes({ projectId: 'p', provider: 'dev', drafts: [draft('job_a', 's2', 1000)], claim: (c) => c.map((x) => x.key) })).toEqual({
      takeIds: [],
      skipped: [{ jobId: 'job_a', code: 'in-project' }],
    })
    f.statuses.set('proj:job_a', { remoteId: 'proj:job_a', state: 'completed' })
    f.statuses.set('proj:job_b', { remoteId: 'proj:job_b', state: 'processing', progress: 60 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(take(a.id).status).toBe('completed')
    expect(take(b.id).progress).toBe(60)
    expect(f.submitted).toEqual([])
    // "Chạy lại" (retry) of an imported take: a NEW take of its scene, never the imported one sent
    const r = useRuns.getState().retry(a.id)
    expect(r?.queued).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.submitted.map((s) => s.key)).not.toContain(a.id)
    expect(f.submitted).toHaveLength(1)
  })

  it('another project open now: nothing imported, the ledger never asked', () => {
    let asked = false
    const res = useRuns.getState().importTakes({
      projectId: 'other',
      provider: 'dev',
      drafts: [draft('job_a', 's2', 1000)],
      claim: (c) => {
        asked = true
        return c.map((x) => x.key)
      },
    })
    expect(res).toEqual({ takeIds: [], skipped: [{ jobId: 'job_a', code: 'project-changed' }] })
    expect(asked).toBe(false)
    expect(useRuns.getState().takes).toEqual([])
  })
})

describe('runs engine: "Huỷ" while a submit is on its way never loses "maybe billed" (PAY-H)', () => {
  type Outcome = 'uncertain' | 'unverifiable' | 'cancelled' | 'refused' | 'repost'
  /**
   * A paying provider on a server that does NOT dedupe the key (each POST = a new billed job), modelled on the canvasapp
   * adapter: `loseNext(created)` = the next POST's answer is lost (its job IS made when `created`) and its look-up ends
   * with what the test passes to `answer` — 'repost' = provably nothing there: posted again (same key) unless the take
   * was cancelled meanwhile, then "uncertain" like the adapter. Any later submit of a key looks first: its job found →
   * that job, no POST. `holdNext()`: the next submit waits BEFORE its POST (uploads, the canvas…) until `release()`,
   * then gives up if the take was cancelled. mayHaveSent(key) like the adapter: once the POST of the key went out.
   */
  function payingProvider() {
    const f = fakeProvider('dev')
    const jobs: { key: string; remoteId: string }[] = []
    const calls: { key: string; retryOfUnknown: boolean }[] = []
    const sent = new Set<string>()
    let lost: { created: boolean; outcome: Promise<Outcome> } | null = null
    let answer: (o: Outcome) => void = () => undefined
    let hold: Promise<void> | null = null
    let release: () => void = () => undefined
    f.p.mayHaveSent = (key) => sent.has(key)
    const post = (key: string) => {
      const remoteId = `r_${key}_${jobs.length + 1}`
      jobs.push({ key, remoteId })
      f.statuses.set(remoteId, { remoteId, state: 'completed', progress: 100 })
      return remoteId
    }
    const err = (code: string, extra: object = {}) => Object.assign(new Error(code), { code, ...extra })
    f.p.submit = async (req, opts = {}) => {
      calls.push({ key: req.key, retryOfUnknown: !!opts.retryOfUnknown })
      const mine = jobs.find((j) => j.key === req.key)
      if (mine) return { remoteId: mine.remoteId }
      if (opts.isCancelled?.()) throw err('cancelled')
      if (hold) {
        const h = hold
        hold = null
        await h
        if (opts.isCancelled?.()) throw err('cancelled')
      }
      sent.add(req.key) // the POST goes out now
      if (!lost) return { remoteId: post(req.key) }
      const l = lost
      lost = null
      if (l.created) post(req.key)
      const o = await l.outcome
      if (o === 'repost' && !opts.isCancelled?.()) return { remoteId: post(req.key) }
      if (o === 'uncertain' || o === 'repost') throw err('network', { uncertain: true })
      if (o === 'unverifiable') throw err('network', { uncertain: true, unverifiable: true })
      if (o === 'cancelled') throw err('cancelled')
      throw err('bad-request')
    }
    return {
      f,
      jobs,
      calls,
      sent,
      loseNext(created: boolean) {
        lost = { created, outcome: new Promise<Outcome>((r) => (answer = r)) }
      },
      answer: (o: Outcome) => answer(o),
      holdNext() {
        hold = new Promise<void>((r) => (release = r))
      },
      release: () => release(),
    }
  }

  async function sentAndLost(created = true) {
    const pp = payingProvider()
    registerProvider(pp.f.p)
    pp.loseNext(created)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'processing', remoteId: null })
    expect(requestInFlight(id)).toBe(true)
    return { pp, id }
  }

  const leaveAndKeep = () => {
    const leftOnDisk = JSON.parse(JSON.stringify(useRuns.getState().takes)) as Take[]
    useProject.getState().loadProject({ ...project(), id: 'q', scenes: [scene('q1', 1)] })
    useRuns.getState().loadRuns(null)
    return leftOnDisk
  }
  const reopen = async (leftOnDisk: Take[]) => {
    useProject.getState().loadProject(project())
    useRuns.getState().loadRuns({ takes: leftOnDisk, credits: 100, spent: 0 })
    await vi.advanceTimersByTimeAsync(0)
  }

  it('lost answer → Huỷ → "Chạy lại": the take stays "maybe billed" and is re-sent as THE SAME take — one job, never a new take', async () => {
    const { pp, id } = await sentAndLost(true)
    useRuns.getState().cancel(id)
    // marked at once: an app closed before the answer still never re-runs it as a new take
    expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, remoteId: null })
    expect(isUncertainSubmit(take(id))).toBe(true)
    // the request has no outcome yet: neither this take nor a new one goes now
    expect(useRuns.getState().retry(id)).toMatchObject({ queued: 0, error: requestInFlightText('dev') })
    expect(useRuns.getState().takes).toHaveLength(1)

    pp.answer('uncertain')
    await vi.advanceTimersByTimeAsync(250)
    expect(requestInFlight(id)).toBe(false)
    expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, remoteId: null, error: unknownSubmitError('dev') })
    expect(isUncertainSubmit(take(id))).toBe(true)
    expect(isUnverifiableSubmit(take(id))).toBe(false)

    expect(useRuns.getState().retry(id)).toMatchObject({ queued: 1 })
    expect(useRuns.getState().takes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(pp.calls).toEqual([
      { key: id, retryOfUnknown: false },
      { key: id, retryOfUnknown: true },
    ])
    expect(pp.jobs).toHaveLength(1) // the job of the lost answer, found — never a second one
    expect(take(id)).toMatchObject({ status: 'completed', remoteId: pp.jobs[0].remoteId })
  })

  it('an earlier request that can no longer be checked: the cancelled take offers only "Tạo lại" (unverifiable), never re-sent by itself', async () => {
    const { pp, id } = await sentAndLost(true)
    useRuns.getState().cancel(id)
    pp.answer('unverifiable')
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, error: unverifiableSubmitError('dev') })
    expect(isUnverifiableSubmit(take(id))).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(pp.calls).toHaveLength(1)
  })

  it.each([
    ['given up before the POST', 'cancelled'],
    ['refused by the provider (nothing created)', 'refused'],
  ] as const)('Huỷ, then the request ends with nothing sent (%s): the mark goes — "huỷ trước khi gửi"', async (_label, outcome) => {
    const { pp, id } = await sentAndLost(false)
    useRuns.getState().cancel(id)
    pp.answer(outcome)
    await vi.advanceTimersByTimeAsync(250)
    const t = take(id)
    expect(t).toMatchObject({ status: 'cancelled', remoteId: null, startedAt: null, error: 'Đã huỷ' })
    expect(t.submitUnknown).toBeUndefined()
    expect(isUncertainSubmit(t)).toBe(false)
    expect(pp.jobs).toHaveLength(0)
  })

  it('a take already "maybe billed" (retried) keeps it when its new send is cancelled and gives up', async () => {
    const { pp, id } = await sentAndLost(false)
    pp.answer('uncertain')
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'failed', submitUnknown: true })
    pp.loseNext(false)
    useRuns.getState().retry(id)
    await vi.advanceTimersByTimeAsync(250)
    useRuns.getState().cancel(id)
    pp.answer('cancelled')
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true })
    expect(isUncertainSubmit(take(id))).toBe(true)
  })

  it('Huỷ, then another project opened before the answer: never posted after the switch; reopened, the take reads "không rõ" — "Chạy lại" = the same key', async () => {
    const { pp, id } = await sentAndLost(false)
    useRuns.getState().cancel(id)
    const leftOnDisk = leaveAndKeep()
    // the look-up proves nothing was made: a take that was NOT cancelled would be posted again now
    pp.answer('repost')
    await vi.advanceTimersByTimeAsync(1000)
    expect(pp.jobs).toHaveLength(0) // cancelled before the switch: still cancelled for the provider (isCancelled)
    expect(requestInFlight(id)).toBe(false)

    await reopen(leftOnDisk)
    expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, remoteId: null, error: unknownSubmitError('dev') })
    expect(useRuns.getState().retry(id)).toMatchObject({ queued: 1 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(pp.jobs.map((j) => j.key)).toEqual([id])
    expect(take(id).status).toBe('completed')
  })

  it('Huỷ, another project opened, then the answer brings its job id: kept on the cancelled take when its project is opened again', async () => {
    const pp = payingProvider()
    registerProvider(pp.f.p)
    let answer: () => void = () => undefined
    const base = pp.f.p.submit
    pp.f.p.submit = async (req, opts) => {
      await new Promise<void>((r) => (answer = r))
      return base(req, { ...opts, isCancelled: () => false }) // its POST had gone out before the cancel: it answers
    }
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    useRuns.getState().cancel(id)
    const leftOnDisk = leaveAndKeep()
    answer()
    await vi.advanceTimersByTimeAsync(250)
    expect(pp.f.cancelled).toEqual([pp.jobs[0].remoteId]) // stopped there when possible, like a same-project cancel
    await reopen(leftOnDisk)
    expect(take(id)).toMatchObject({ status: 'cancelled', remoteId: pp.jobs[0].remoteId })
    expect(isUncertainSubmit(take(id))).toBe(false)
  })

  it('Huỷ, another project opened, nothing sent after all: reopened, the take is no longer "maybe billed"', async () => {
    const { pp, id } = await sentAndLost(false)
    useRuns.getState().cancel(id)
    const leftOnDisk = leaveAndKeep()
    expect(leftOnDisk[0]).toMatchObject({ status: 'cancelled', submitUnknown: true })
    pp.answer('cancelled')
    await vi.advanceTimersByTimeAsync(250)
    await reopen(leftOnDisk)
    expect(take(id)).toMatchObject({ status: 'cancelled', startedAt: null })
    expect(take(id).submitUnknown).toBeUndefined()
  })

  it.each([
    ['not found', null],
    ['found', 'r_found'],
  ] as const)('Huỷ during the look-up of a take left running (startup, %s): never "not billed"', async (_label, found) => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    const f = fakeProvider('canvasapp', 20_000)
    let answer: () => void = () => undefined
    f.p.recover = async () => {
      await new Promise<void>((r) => (answer = r))
      return found ? { remoteId: found } : null
    }
    registerProvider(f.p)
    useProviderPrefs.setState({ provider: 'canvasapp' })
    const left: Take = { ...legacyTake('t1', 's2'), provider: 'canvasapp', charged: false, status: 'processing', startedAt: 5, remoteId: null }
    useRuns.getState().loadRuns({ takes: [left], credits: 100, spent: 0 })
    await vi.advanceTimersByTimeAsync(250)
    expect(requestInFlight('t1')).toBe(true)
    useRuns.getState().cancel('t1')
    expect(useRuns.getState().retry('t1')).toMatchObject({ queued: 0 })
    answer()
    await vi.advanceTimersByTimeAsync(250)
    if (found) expect(take('t1')).toMatchObject({ status: 'cancelled', remoteId: 'r_found' })
    else {
      expect(take('t1')).toMatchObject({ status: 'cancelled', submitUnknown: true, remoteId: null, error: UNKNOWN_SUBMIT_ERROR })
      expect(isUncertainSubmit(take('t1'))).toBe(true)
    }
    expect(f.submitted).toHaveLength(0)
  })

  it('a look-up the provider cannot make from this page (deferred: SANO outside SANO, its server down a moment) leaves the take as it is, asked again after a poll interval', async () => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    const f = fakeProvider('canvasapp', 20_000)
    let reachable = false
    let asked = 0
    f.p.recover = async () => {
      asked++
      if (!reachable) throw new ProviderError('deferred', 'not here')
      return { remoteId: 'r_found', simulated: true }
    }
    registerProvider(f.p)
    useProviderPrefs.setState({ provider: 'canvasapp' })
    const left: Take = { ...legacyTake('t1', 's2'), provider: 'canvasapp', charged: false, status: 'processing', startedAt: 5, remoteId: null }
    useRuns.getState().loadRuns({ takes: [left], credits: 100, spent: 0 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(take('t1')).toMatchObject({ status: 'processing', remoteId: null, error: null })
    expect(take('t1').submitUnknown).toBeUndefined()
    expect(asked).toBe(1) // not again on every tick
    reachable = true // opened where it can ask: found, with what the job said
    await vi.advanceTimersByTimeAsync(20_000)
    expect(take('t1')).toMatchObject({ status: 'processing', remoteId: 'r_found', simulated: true })
    expect(f.submitted).toHaveLength(0)
  })

  it('a queued SANO take opened outside SANO (Electron, the public web) stays queued: no POST, never failed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      useRuns.getState().loadRuns({ takes: [legacyTake('t1', 's2', { provider: 'sano-gateway', charged: false })], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(20_000) // the real app provider, unavailable here: never started
      expect(take('t1')).toMatchObject({ status: 'queued', startedAt: null, remoteId: null, error: null })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('outside SANO a tab with only SANO takes stays idle and never holds the engine lock (a tab inside SANO runs them)', async () => {
    const locks = fakeLocks()
    const request = vi.spyOn(locks, 'request')
    setEngineLockManager(locks)
    const sano = (id: string, over: Partial<Take>) => legacyTake(id, 's2', { provider: 'sano-gateway', charged: false, ...over })
    const takes = [sano('q', {}), sano('p', { status: 'processing', startedAt: 5, remoteId: 'job_p' }), sano('s', { status: 'processing', startedAt: 5 })]
    useRuns.getState().loadRuns({ takes, credits: 100, spent: 0 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(request).not.toHaveBeenCalled()
    expect(locks.held.size).toBe(0)
    expect(useRuns.getState().takes.map((t) => [t.id, t.status, t.remoteId, t.error])).toEqual([
      ['q', 'queued', null, null],
      ['p', 'processing', 'job_p', null],
      ['s', 'processing', null, null],
    ])
  })

  it('outside SANO the engine lets the lock go once its other takes are done, leaving a queued SANO take as it is', async () => {
    const locks = fakeLocks()
    setEngineLockManager(locks)
    const f = fakeProvider('dev')
    registerProvider(f.p)
    f.statuses.set('r_d', { remoteId: 'r_d', state: 'processing', progress: 10 })
    const dev = legacyTake('d', 's1', { provider: 'dev', charged: false, status: 'processing', startedAt: 5, remoteId: 'r_d' })
    useRuns.getState().loadRuns({ takes: [dev, legacyTake('q', 's2', { provider: 'sano-gateway', charged: false })], credits: 100, spent: 0 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(locks.held.size).toBe(1)
    f.statuses.set('r_d', { remoteId: 'r_d', state: 'completed', progress: 100 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(take('d').status).toBe('completed')
    expect(locks.held.size).toBe(0)
    expect(take('q')).toMatchObject({ status: 'queued', startedAt: null, error: null })
  })

  /**
   * SANO's /api/video for the engine (the real SANO gateway behind it): the Bearer token only (401 without one or for a
   * refused one), jobs per account (the token's sub) — another account's job is 404, its key makes a new job.
   */
  function sanoServer() {
    const refused = new Set<string>()
    const opts = { mode: undefined as string | undefined }
    const jobs = new Map<string, { owner: string; key: string; status: string; progress?: number }>()
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const token = (init?.headers as Record<string, string> | undefined)?.Authorization?.replace('Bearer ', '')
      if (!token || refused.has(token)) return json(401, { error: 'unauthenticated' })
      const owner = String(JSON.parse(atob(token.split('.')[1])).sub)
      const u = new URL(String(url), 'https://sano.example')
      if (u.pathname.endsWith('/capabilities')) return json(200, { ...(opts.mode ? { mode: opts.mode } : {}), models: [{ id: 'seedance_2_5', label: 'Seedance 2.5', ratios: ['16:9'], resolutions: ['480p'], durations: [5], maxRefs: 4 }] })
      const result = u.pathname.match(/\/jobs\/([^/]+)\/result$/)
      if (result) {
        const job = jobs.get(decodeURIComponent(result[1]))
        return job?.owner === owner && job.status === 'done' ? new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } }) : json(404, { error: 'not found' })
      }
      if (init?.method === 'POST' && u.pathname.endsWith('/jobs')) {
        const body = JSON.parse(String(init.body))
        const key = String(body.idempotencyKey)
        const id = `${owner}_${key}`
        if (jobs.has(id)) return json(200, { id, status: jobs.get(id)!.status })
        if (body.expectMode && body.expectMode !== opts.mode) return json(409, { error: 'Máy chủ SanoVids vừa đổi chế độ chạy — chưa tạo job, không tính phí.', mode: opts.mode })
        jobs.set(id, { owner, key, status: 'queued' })
        return json(202, { id, status: 'queued' })
      }
      const key = u.searchParams.get('idempotencyKey')
      const id = key ? `${owner}_${key}` : decodeURIComponent(u.pathname.split('/').pop()!)
      const job = jobs.get(id)
      return job?.owner === owner ? json(200, { id, status: job.status, progress: job.progress }) : json(404, { error: 'not found' })
    })
    const sent = (path: string) => fetch.mock.calls.filter(([url]) => String(url) === `/api/video${path}`).length
    return { fetch, jobs, refused, sent, opts }
  }

  const sanoTake = (id: string, sceneId: string, over: Partial<Take> = {}) => legacyTake(id, sceneId, { provider: 'sano-gateway', charged: false, ...over })

  it.each(['none', 'refused', 'host fails'] as const)(
    'inside SANO without a usable token (%s): SANO takes wait with the sign-in text — no request, no lock, no refs read — and go on by themselves once SANO gives a new one',
    async (state) => {
      const server = sanoServer()
      const locks = fakeLocks()
      const request = vi.spyOn(locks, 'request')
      setEngineLockManager(locks)
      let token: string | null = state === 'refused' ? jwt({ sub: 'A' }) : null
      // 'host fails': the host's token() rejects until SANO has a token again
      stubInsideSano({ __SANO_GATEWAY__: { token: () => (token || state !== 'host fails' ? token : Promise.reject(new Error('host down'))) } })
      vi.mocked(getBlob).mockImplementation(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))
      const sano = getProvider('sano-gateway')
      try {
        if (state === 'refused') server.refused.add(token!)
        // the look that learns it (for a refused token, the one request: its 401)
        expect(await sano.refreshLimits?.({ force: true })).toBe('login')
        server.fetch.mockClear()
        vi.mocked(getBlob).mockClear()
        server.jobs.set('A_r', { owner: 'A', key: 'r', status: 'running', progress: 30 })
        server.jobs.set('A_x', { owner: 'A', key: 'x', status: 'running' })
        const takes = [
          sanoTake('q', 's1', { imageKeysSnapshot: ['a:i1'], promptSnapshot: '@image_1 runs' }),
          sanoTake('r', 's2', { status: 'processing', startedAt: 5, remoteId: 'A_r' }),
          sanoTake('x', 's2', { status: 'processing', startedAt: 5 }), // SANO reloaded mid-send: no job id
        ]
        useRuns.getState().loadRuns({ takes, credits: 100, spent: 0 })
        await vi.advanceTimersByTimeAsync(20_000)
        expect(server.fetch).not.toHaveBeenCalled()
        expect(request).not.toHaveBeenCalled()
        expect(getBlob).not.toHaveBeenCalled()
        expect(useRuns.getState().takes.map((t) => [t.id, t.status, t.remoteId, t.error])).toEqual([
          ['q', 'queued', null, null],
          ['r', 'processing', 'A_r', null],
          ['x', 'processing', null, null],
        ])
        expect(parkedReason(take('q'))).toBe(SANO_LOGIN_WAIT) // what the queue says: it goes on by itself
        useProviderPrefs.setState({ provider: 'sano-gateway' })
        expect(useRuns.getState().enqueue(['s2']).error).toBe(SANO_LOGIN_TEXT) // a new run is refused, saying why

        token = jwt({ sub: 'A', iat: 2 }) // signed in (again) in SANO: a new token, nothing clicked here
        await vi.advanceTimersByTimeAsync(16_000)
        expect(request).toHaveBeenCalled()
        expect(take('r').progress).toBe(30)
        expect(take('x')).toMatchObject({ status: 'processing', remoteId: 'A_x', account: accountKey('A') })
        expect(take('q')).toMatchObject({ status: 'processing', remoteId: 'A_q', account: accountKey('A') })
      } finally {
        server.fetch.mockRestore()
        vi.mocked(getBlob).mockImplementation(async () => null)
        sano.reset?.()
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
    },
  )

  it("account switch A → B → A: A's takes wait under B — never polled, looked up, failed or sent again there — and go on under A", async () => {
    const server = sanoServer()
    const [tokA, tokB] = [jwt({ sub: 'A' }), jwt({ sub: 'B' })]
    let token = tokA
    stubInsideSano({ __SANO_GATEWAY__: { token: () => token } })
    const sano = getProvider('sano-gateway')
    const a = { account: accountKey('A') }
    server.jobs.set('A_r', { owner: 'A', key: 'r', status: 'running', progress: 30 })
    server.jobs.set('A_x', { owner: 'A', key: 'x', status: 'running' })
    try {
      useRuns.getState().loadRuns({ takes: [sanoTake('r', 's2', { ...a, status: 'processing', startedAt: 5, remoteId: 'A_r' })], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(take('r').progress).toBe(30)

      token = tokB // B signs in in SANO (or another tab of SANO): seen within 3 s
      await vi.advanceTimersByTimeAsync(3_000)
      server.jobs.get('A_r')!.progress = 60
      useRuns.getState().loadRuns({
        takes: [
          sanoTake('r', 's2', { ...a, status: 'processing', startedAt: 5, remoteId: 'A_r', progress: 30 }),
          sanoTake('x', 's2', { ...a, status: 'processing', startedAt: 5 }),
          sanoTake('u', 's2', { ...a, status: 'failed', startedAt: 5, error: 'x', submitUnknown: true }),
          sanoTake('b', 's2'), // B's own new take
        ],
        credits: 100,
        spent: 0,
      })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(take('b')).toMatchObject({ status: 'processing', remoteId: 'B_b', account: accountKey('B') })
      expect(useRuns.getState().takes.slice(0, 2).map((t) => [t.id, t.status, t.remoteId, t.progress, t.error])).toEqual([
        ['r', 'processing', 'A_r', 30, null],
        ['x', 'processing', null, 0, null],
      ])
      expect(parkedReason(take('r'))).toBe(SANO_OTHER_ACCOUNT_WAIT)
      // "Thử lại" of A's maybe-billed take under B would make a second job there: refused, saying why
      expect(useRuns.getState().retry('u')?.error).toBe(SANO_OTHER_ACCOUNT)
      expect(take('u').status).toBe('failed')
      expect(server.jobs.has('B_u')).toBe(false)

      token = tokA // back to A
      await vi.advanceTimersByTimeAsync(16_000)
      expect(take('r').progress).toBe(60)
      expect(take('x')).toMatchObject({ status: 'processing', remoteId: 'A_x' })
      expect(parkedReason(take('b'))).toBe(SANO_OTHER_ACCOUNT_WAIT)
    } finally {
      server.fetch.mockRestore()
      sano.reset?.()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  it("a submit whose token turned out to be another account's just before its POST goes back to the queue unbound, then goes under that account", async () => {
    const server = sanoServer()
    const [tokA, tokB] = [jwt({ sub: 'A' }), jwt({ sub: 'B' })]
    let token = tokA
    stubInsideSano({ __SANO_GATEWAY__: { token: () => token } })
    const sano = getProvider('sano-gateway')
    const inner = server.fetch.getMockImplementation()!
    server.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/capabilities')) token = tokB // switched in SANO while this submit got ready
      return inner(url, init)
    })
    try {
      useRuns.getState().loadRuns({ takes: [sanoTake('q', 's2')], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(server.sent('/jobs')).toBe(0)
      expect(take('q')).toMatchObject({ status: 'queued', remoteId: null })
      expect(take('q').account).toBeUndefined()
      await vi.advanceTimersByTimeAsync(16_000)
      expect(take('q')).toMatchObject({ status: 'processing', remoteId: 'B_q', account: accountKey('B') })
      expect(server.sent('/jobs')).toBe(1)
    } finally {
      server.fetch.mockRestore()
      sano.reset?.()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  /** SANO with two accounts' tokens; `host.token` is what the host page gives now. */
  function twoAccounts() {
    const server = sanoServer()
    const tok = { A: jwt({ sub: 'A' }), B: jwt({ sub: 'B' }) }
    const host = { token: tok.A }
    stubInsideSano({ __SANO_GATEWAY__: { token: () => host.token } })
    const done = () => {
      server.fetch.mockRestore()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      // outside SANO now: its signal (an engine look) does not start a recheck on this test's fake clock
      getProvider('sano-gateway').reset?.()
    }
    return { server, tok, host, sano: getProvider('sano-gateway'), done }
  }

  it('a take queued under A waits when B signs in before it is sent — nothing posted (billed) under B — and goes under A once A is back', async () => {
    const { server, tok, host, sano, done } = twoAccounts()
    try {
      expect(await sano.refreshLimits?.({ force: true })).toBe('read') // signed in as A
      useProviderPrefs.setState({ provider: 'sano-gateway' })
      expect(useRuns.getState().enqueue(['s2']).queued).toBe(1)
      const id = useRuns.getState().takes[0].id
      host.token = tok.B // B signs in in SANO before the queue sent it
      await sano.refreshLimits?.({ force: true })
      expect(take(id).account).toBe(accountKey('A')) // what the read at ▶ said
      await vi.advanceTimersByTimeAsync(20_000)
      expect(server.sent('/jobs')).toBe(0)
      expect(take(id)).toMatchObject({ status: 'queued', remoteId: null })
      expect(parkedReason(take(id))).toBe(SANO_OTHER_ACCOUNT_WAIT)
      host.token = tok.A
      await vi.advanceTimersByTimeAsync(16_000)
      expect(take(id)).toMatchObject({ status: 'processing', remoteId: `A_${id}` })
      expect(server.sent('/jobs')).toBe(1)
    } finally {
      done()
    }
  })

  it.each(['quick', 'slow'] as const)('▶ right after a switch to B, before the 3 s recheck saw it (%s host token()): the take is bound to — and sent under — B', async (speed) => {
    const { server, tok, host, sano, done } = twoAccounts()
    try {
      expect(await sano.refreshLimits?.({ force: true })).toBe('read') // A read
      useProviderPrefs.setState({ provider: 'sano-gateway' })
      if (speed === 'slow') {
        // the host answers 0.5 s later: the take is not started before the read at ▶ ends
        const gw = (globalThis as unknown as { window: { __SANO_GATEWAY__: { token: () => unknown } } }).window.__SANO_GATEWAY__
        gw.token = () => {
          const t = host.token
          return new Promise((r) => setTimeout(() => r(t), 500))
        }
      }
      host.token = tok.B // switched in SANO, not read here yet
      expect(useRuns.getState().enqueue(['s2']).queued).toBe(1)
      const id = useRuns.getState().takes[0].id
      await vi.advanceTimersByTimeAsync(2000)
      expect(take(id)).toMatchObject({ status: 'processing', remoteId: `B_${id}`, account: accountKey('B') })
      expect(server.sent('/jobs')).toBe(1)
    } finally {
      done()
    }
  })

  it('▶ under the simulator: bound to the account read now (before the fresh read ends) and, SANO live by its POST, refused with nothing created', async () => {
    const { server, sano, done } = twoAccounts()
    try {
      server.opts.mode = 'simulator'
      expect(await sano.refreshLimits?.({ force: true })).toBe('read') // signed in as A
      useProviderPrefs.setState({ provider: 'sano-gateway' })
      expect(useRuns.getState().enqueue(['s2']).queued).toBe(1)
      const id = useRuns.getState().takes[0].id
      // on the take at once: a project closed before the fresh read ends keeps it bound (never sent under the next one)
      expect(take(id)).toMatchObject({ account: accountKey('A'), expectSimulated: true })
      server.opts.mode = 'live' // within the 10 min the last read stays firm
      await vi.advanceTimersByTimeAsync(2000)
      expect(take(id)).toMatchObject({ status: 'failed', error: SANO_NOW_LIVE, remoteId: null })
      expect(take(id).submitUnknown).toBeFalsy() // SANO's 409 said nothing was made: never "maybe billed"
      expect(server.sent('/jobs')).toBe(1)
      expect(server.jobs.size).toBe(0)
    } finally {
      done()
    }
  })

  it("cancelled while its POST is out and its account switched away meanwhile: the job it made is not cancelled under the other account", async () => {
    const { server, tok, host, sano, done } = twoAccounts()
    let answer = () => {}
    const inner = server.fetch.getMockImplementation()!
    server.fetch.mockImplementation(async (url, init) => {
      if (String(url) === '/api/video/jobs') await new Promise<void>((r) => (answer = r))
      return inner(url, init)
    })
    try {
      await sano.refreshLimits?.({ force: true })
      useRuns.getState().loadRuns({ takes: [sanoTake('q', 's2', { account: accountKey('A') })], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(server.sent('/jobs')).toBe(1) // on its way
      host.token = tok.B
      await vi.advanceTimersByTimeAsync(4_000) // B seen
      useRuns.getState().cancel('q')
      answer()
      await vi.advanceTimersByTimeAsync(1000)
      expect(take('q')).toMatchObject({ status: 'cancelled', remoteId: 'A_q' })
      expect(server.sent('/jobs/A_q/cancel')).toBe(0)
    } finally {
      done()
    }
  })

  it("the account switches while a take's POST is on its way: the engine keeps the lock until it answers (no second tab recovers it meanwhile)", async () => {
    const { server, tok, host, sano, done } = twoAccounts()
    const locks = fakeLocks()
    setEngineLockManager(locks)
    let answer = () => {}
    const inner = server.fetch.getMockImplementation()!
    server.fetch.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') await new Promise<void>((r) => (answer = r))
      return inner(url, init)
    })
    try {
      await sano.refreshLimits?.({ force: true })
      useRuns.getState().loadRuns({ takes: [sanoTake('q', 's2', { account: accountKey('A') })], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(server.sent('/jobs')).toBe(1) // on its way
      host.token = tok.B
      await vi.advanceTimersByTimeAsync(4_000) // B seen: the take is A's (parked), but its POST is still out
      expect(parkedReason(take('q'))).toBe(SANO_OTHER_ACCOUNT_WAIT)
      expect(locks.held.size).toBe(1)
      expect(sendingCount()).toBe(1) // an update restart still waits for it
      expect(currentRestartWork()).toEqual({ queued: 0, processing: 1, sending: 1 })
      stopEngine() // given back meanwhile (persist: a stale copy), then looked at again on SANO's signal: taken again
      await sano.refreshLimits?.({ force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(locks.held.size).toBe(1)
      answer()
      await vi.advanceTimersByTimeAsync(1000)
      expect(take('q')).toMatchObject({ status: 'processing', remoteId: 'A_q' })
      expect(locks.held.size).toBe(0) // now it only waits for A
    } finally {
      done()
    }
  })

  it('a take whose account was switched away after its poll went out is never downloaded — nor cancelled — under the other account (no failed try); back under A it finishes', async () => {
    const { server, tok, host, done } = twoAccounts()
    const a = { account: accountKey('A') }
    server.jobs.set('A_r', { owner: 'A', key: 'r', status: 'done' })
    server.jobs.set('A_c', { owner: 'A', key: 'c', status: 'queued' })
    let switched = false
    const inner = server.fetch.getMockImplementation()!
    server.fetch.mockImplementation(async (url, init) => {
      if (String(url) === '/api/video/jobs/A_r' && !switched) {
        switched = true
        host.token = tok.B // B signs in in SANO while A's poll is out: seen (3 s) before its answer
        await new Promise((r) => setTimeout(r, 3_500))
      }
      return inner(url, init)
    })
    try {
      const running = (id: string) => sanoTake(id, 's2', { ...a, status: 'processing', startedAt: 5, remoteId: `A_${id}` })
      useRuns.getState().loadRuns({ takes: [running('r'), running('c')], credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(server.sent('/jobs/A_r/result')).toBe(0)
      expect(take('r')).toMatchObject({ status: 'processing', error: null })
      useRuns.getState().cancel('c') // A's job, still queued there: its cancel is not sent under B
      await vi.advanceTimersByTimeAsync(10)
      expect(server.sent('/jobs/A_c/cancel')).toBe(0)
      host.token = tok.A
      await vi.advanceTimersByTimeAsync(20_000)
      expect(take('r').status).toBe('completed')
      expect(server.sent('/jobs/A_r/result')).toBe(1)
    } finally {
      done()
    }
  })

  it("a job made in SANO's simulator keeps that mark on its take, through save and migrate", async () => {
    const f = fakeProvider('dev')
    const submit = f.p.submit
    f.p.submit = async (req, opts) => ({ ...(await submit(req, opts)), simulated: true })
    registerProvider(f.p)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ remoteId: 'r_' + id, simulated: true })
    expect(migrateTake(JSON.parse(JSON.stringify(take(id)))).simulated).toBe(true)
  })

  it("…also on a take cancelled while its submit was on its way: the job id it gets late keeps SANO's simulator mark", async () => {
    const f = fakeProvider('dev')
    let answer = () => {}
    f.p.mayHaveSent = () => true
    f.p.submit = (req) => new Promise((r) => (answer = () => r({ remoteId: 'r_' + req.key, simulated: true })))
    registerProvider(f.p)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    useRuns.getState().cancel(id)
    answer()
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'cancelled', remoteId: 'r_' + id, simulated: true })
  })

  /** What persist wrote for the open project (a JSON copy). */
  const onDisk = () => JSON.parse(JSON.stringify(useRuns.getState().takes)) as Take[]

  it('Huỷ while the request is still BEFORE its POST (uploads, canvas): not "maybe billed" — even when the app closes right then, its "Chạy lại" is a new take, never a look-up that can only end "Tạo lại"', async () => {
    const pp = payingProvider()
    registerProvider(pp.f.p)
    pp.holdNext()
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    expect(take(id)).toMatchObject({ status: 'processing', remoteId: null })
    expect(requestInFlight(id)).toBe(true)
    useRuns.getState().cancel(id)
    expect(take(id)).toMatchObject({ status: 'cancelled', error: 'Đã huỷ' })
    expect(take(id).submitUnknown).toBeUndefined()
    expect(isUncertainSubmit(take(id))).toBe(false)
    const closedNow = onDisk() // the app closes now (an update installs: a cancelled take is not waited for)

    pp.release()
    await vi.advanceTimersByTimeAsync(250)
    expect(pp.jobs).toHaveLength(0) // it gave up before its POST
    expect(pp.sent.size).toBe(0)
    expect(take(id)).toMatchObject({ status: 'cancelled', startedAt: null })

    // after the restart: a plain cancelled take — "Chạy lại" queues a NEW take (the cost dialog in the app)
    const pp2 = payingProvider()
    registerProvider(pp2.f.p)
    useRuns.getState().loadRuns({ takes: closedNow, credits: 100, spent: 0 })
    expect(isUncertainSubmit(take(id))).toBe(false)
    expect(useRuns.getState().retry(id)).toMatchObject({ queued: 1 })
    expect(useRuns.getState().takes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(pp2.calls).toHaveLength(1)
    expect(pp2.calls[0]).toMatchObject({ retryOfUnknown: false })
    expect(pp2.calls[0].key).not.toBe(id)
  })

  it('…but once its POST went out (mayHaveSent), Huỷ marks it at once; a provider that cannot tell counts every cancel while sending', async () => {
    const pp = payingProvider()
    registerProvider(pp.f.p)
    pp.loseNext(true)
    useRuns.getState().enqueue(['s2'])
    const a = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(250)
    expect(pp.sent.has(a)).toBe(true)
    useRuns.getState().cancel(a)
    expect(take(a)).toMatchObject({ status: 'cancelled', submitUnknown: true })
    pp.answer('uncertain')
    await vi.advanceTimersByTimeAsync(250)

    const blind = payingProvider()
    delete blind.f.p.mayHaveSent
    registerProvider(blind.f.p)
    blind.holdNext()
    useRuns.getState().enqueue(['s1'])
    const b = useRuns.getState().takes.find((t) => t.sceneId === 's1')!.id
    await vi.advanceTimersByTimeAsync(250)
    useRuns.getState().cancel(b)
    expect(take(b)).toMatchObject({ status: 'cancelled', submitUnknown: true })
    blind.release()
    await vi.advanceTimersByTimeAsync(250)
    // nothing was sent after all: the mark goes
    expect(take(b).submitUnknown).toBeUndefined()
    expect(take(b).startedAt).toBeNull()
  })

  it.each(['job', 'uncertain', 'refused'] as const)(
    'Huỷ, then a switch writes the runs and the answer (%s) comes before the next project is loaded: it still reaches the take when its project is opened again',
    async (kind) => {
      const pp = payingProvider()
      registerProvider(pp.f.p)
      let id: string
      if (kind === 'job') {
        let answer: () => void = () => undefined
        const base = pp.f.p.submit
        pp.f.p.submit = async (req, opts) => {
          pp.sent.add(req.key) // its POST is on its way: the answer comes after the cancel
          await new Promise<void>((r) => (answer = r))
          return base(req, { ...opts, isCancelled: () => false })
        }
        useRuns.getState().enqueue(['s2'])
        id = useRuns.getState().takes[0].id
        await vi.advanceTimersByTimeAsync(250)
        useRuns.getState().cancel(id)
        const flushed = onDisk() // switchProject: flush() …
        answer() // … the answer comes while loadProjectData() reads the next project (same runs, same generation)
        await vi.advanceTimersByTimeAsync(250)
        useProject.getState().loadProject({ ...project(), id: 'q', scenes: [scene('q1', 1)] })
        useRuns.getState().loadRuns(null)
        await reopen(flushed)
        expect(take(id)).toMatchObject({ status: 'cancelled', remoteId: pp.jobs[0].remoteId })
        expect(isUncertainSubmit(take(id))).toBe(false)
        return
      }
      const lost = await sentAndLost(kind === 'uncertain')
      id = lost.id
      useRuns.getState().cancel(id)
      expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, error: 'Đã huỷ' })
      const flushed = onDisk()
      lost.pp.answer(kind)
      await vi.advanceTimersByTimeAsync(250)
      useProject.getState().loadProject({ ...project(), id: 'q', scenes: [scene('q1', 1)] })
      useRuns.getState().loadRuns(null)
      await reopen(flushed)
      if (kind === 'uncertain') {
        expect(take(id)).toMatchObject({ status: 'cancelled', submitUnknown: true, remoteId: null, error: unknownSubmitError('dev') })
        expect(isUncertainSubmit(take(id))).toBe(true)
      } else {
        // refused: nothing was created — never "Tạo lại" for it (the mark of its cancel went)
        expect(take(id)).toMatchObject({ status: 'cancelled', startedAt: null, error: 'Đã huỷ' })
        expect(take(id).submitUnknown).toBeUndefined()
      }
      // put on once: a later load of the project changes nothing more
      const after = take(id)
      useRuns.getState().loadRuns({ takes: onDisk(), credits: 100, spent: 0 })
      await vi.advanceTimersByTimeAsync(0)
      expect(take(id)).toEqual(after)
    },
  )

  it('"Dọn job lỗi/đã huỷ" never deletes a "maybe billed" take (its "Chạy lại" finds the job); a plain failed one goes', async () => {
    const { pp, id } = await sentAndLost(true)
    useRuns.getState().cancel(id)
    pp.answer('uncertain')
    await vi.advanceTimersByTimeAsync(250)
    useRuns.setState((s) => ({ takes: [...s.takes, { ...legacyTake('plain', 's1'), provider: 'dev', charged: false, status: 'failed', error: 'canvasapp không nhận job' }] }))
    expect(isUncertainSubmit(take(id))).toBe(true)
    expect(clearableTakes(useRuns.getState().takes).map((t) => t.id)).toEqual(['plain'])
  })

  it('the run dialog names a scene whose newest take may already be billed (a run there is a NEW take); a newer take ends it', async () => {
    const { pp, id } = await sentAndLost(true)
    // what the open dialog re-checks on (checkTakesKey): the newest take turning "maybe billed" changes it, progress does not
    const sending = checkTakesKey(useRuns.getState().takes, ['s2'])
    useRuns.setState((s) => ({ takes: s.takes.map((t) => (t.id === id ? { ...t, progress: (t.progress ?? 0) + 7 } : t)) }))
    expect(checkTakesKey(useRuns.getState().takes, ['s2'])).toBe(sending)
    expect(checkTakesKey(useRuns.getState().takes, ['s1'])).toBe('')
    useRuns.getState().cancel(id)
    pp.answer('uncertain')
    await vi.advanceTimersByTimeAsync(250)
    expect(checkTakesKey(useRuns.getState().takes, ['s2'])).not.toBe(sending)
    const [c] = useRuns.getState().check(['s2'])
    expect(c.ok).toBe(true)
    expect(c.warnings[0]).toBe(maybeBilledRunWarning('S02·T1', 'dev', false))
    expect(c.warnings[0]).toContain('“Chạy lại” trên S02·T1 tìm job cũ')
    expect(c.warnings[0]).toContain('credit dev')
    expect(useRuns.getState().check(['s1'])[0].warnings.some((w) => w.includes('lần gửi trước'))).toBe(false)
    // unverifiable: no look-up can help — the wording sends the user to the gateway's history instead
    useRuns.setState((s) => ({ takes: s.takes.map((t) => (t.id === id ? { ...t, error: unverifiableSubmitError('dev') } : t)) }))
    expect(useRuns.getState().check(['s2'])[0].warnings[0]).toBe(maybeBilledRunWarning('S02·T1', 'dev', true))
    expect(maybeBilledRunWarning('S02·T1', 'canvasapp', true)).toContain('lịch sử credit trên canvasapp.io.vn')
    // the user ran the scene anyway (a new take): no more warning
    useRuns.getState().enqueue(['s2'])
    expect(useRuns.getState().check(['s2'])[0].warnings.some((w) => w.includes('lần gửi trước'))).toBe(false)
  })

  it('…and one whose newest take was cancelled although its job exists (billed, still made there): a run is a NEW take that pays again', async () => {
    const pp = payingProvider()
    pp.f.p.poll = async (ids) => ids.map((remoteId) => ({ remoteId, state: 'processing' as const, progress: 40 })) // still being made
    registerProvider(pp.f.p)
    useRuns.getState().enqueue(['s2'])
    const id = useRuns.getState().takes[0].id
    await vi.advanceTimersByTimeAsync(500)
    expect(take(id)).toMatchObject({ status: 'processing', remoteId: pp.jobs[0].remoteId })
    useRuns.getState().cancel(id)
    expect(take(id)).toMatchObject({ status: 'cancelled', remoteId: pp.jobs[0].remoteId })
    expect(useRuns.getState().check(['s2'])[0].warnings[0]).toBe(paidCancelledRunWarning('S02·T1', 'dev'))
    expect(paidCancelledRunWarning('S02·T1', 'canvasapp')).toContain('vẫn tải được trên canvasapp.io.vn')
    // a scene that is blocked anyway says why, nothing else
    useProject.getState().updateScene('s2', { prompt: '' })
    const [blocked] = useRuns.getState().check(['s2'])
    expect(blocked.ok).toBe(false)
    expect(blocked.warnings.some((w) => w.includes('đã huỷ trong SanoVids'))).toBe(false)
  })
})

describe('canvasapp retired (locked build, D270)', () => {
  it('old canvasapp takes are parked while locked: never polled or sent, state and remote id kept; unlocking resumes them', async () => {
    ;(globalThis as { window?: unknown }).window = { bdpDesktop: { canvasapp: { request: async () => ({}) } } }
    const f = fakeProvider('canvasapp', 20_000)
    registerProvider(f.p)
    f.statuses.set('r_x', { remoteId: 'r_x', state: 'processing', progress: 30 })
    applyDevAccessState(bareState('locked'))
    try {
      useRuns.getState().loadRuns({
        takes: [
          legacyTake('ca1', 's1', { provider: 'canvasapp', status: 'processing', remoteId: 'r_x', charged: false, startedAt: 1 }),
          legacyTake('ca2', 's2', { provider: 'canvasapp', charged: false, createdAt: 2 }),
        ],
        credits: 100,
        spent: 0,
      })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(f.polls()).toBe(0)
      expect(f.submitted).toEqual([])
      expect(take('ca1')).toMatchObject({ status: 'processing', remoteId: 'r_x' })
      expect(take('ca2')).toMatchObject({ status: 'queued', remoteId: null })
      const parked = parkedReasons(useRuns.getState().takes)
      expect(parked).toEqual([CANVASAPP_RETIRED_REASON, CANVASAPP_RETIRED_REASON])
      expect(parkedCountText(parked)).toBe('2 take tạm dừng')
      applyDevAccessState(bareState('build'))
      await vi.advanceTimersByTimeAsync(21_000)
      expect(f.polls()).toBeGreaterThan(0)
    } finally {
      applyDevAccessState(bareState('build'))
    }
  })
})
