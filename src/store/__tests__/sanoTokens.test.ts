// Inside the SANO app with SANO's 即梦 wallet: a run above what is available (minus takes queued here, not taken by SANO
// yet) is refused before any take is made, and so is one while the balance is unknown; SANO's simulator and a
// wallet-less SANO (Ark) are not checked; a retried "maybe billed" take is checked by the gateway, not here. Real
// stores, a fake SANO /capabilities.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/imageStore', () => ({
  putBlob: vi.fn(async () => 'x'),
  getBlob: vi.fn(async () => null),
  getUrl: vi.fn(async () => null),
  cachedUrl: () => null,
  deleteMedia: vi.fn(async () => undefined),
  dataUrlToBlob: () => new Blob(),
  useMediaUrl: () => null,
}))

import type { Scene, Take } from '../../core/types'
import { sanoGatewayProvider } from '../../providers'
import { applyDevAccessState, bareState } from '../../providers/devAccess'
import { jwt, stubInsideSano } from '../../providers/__tests__/insideSano'
import { accountKey } from '../../providers/canvasapp/adapter'
import { LAYOUT, useProject } from '../project'
import { holdNewSubmits, SANO_UNKNOWN_SUBMIT_ERROR, sanoPendingTokens, useRuns } from '../runs'

const NB = ' '
const settings = { model: 'jimeng_2_5', mode: 't2v', duration: 5, resolution: '720p', ratio: '16:9' } as const
const scene: Scene = {
  id: 's1',
  order: 1,
  title: 'Mở đầu',
  prompt: 'a cat walks',
  refs: [],
  videoRefs: [],
  presetId: null,
  settings,
  firstFrame: null,
  lastFrame: null,
  color: null,
  position: { x: LAYOUT.scenesX, y: 60 },
  note: '',
}
const model = { id: 'jimeng_2_5', label: 'Seedance 2.5 (即梦)', ratios: ['16:9'], resolutions: ['720p'], durations: [5], maxRefs: 30, prices: [{ resolution: '720p', duration: 5, refs: false, tokens: 326500 }] }
const blank = useProject.getState().project
const A = accountKey('A')
const queuedTake = (cost: number, over: Partial<Take> = {}) => ({ id: `q${cost}`, sceneId: 's1', number: 9, provider: 'sano-gateway', status: 'queued', remoteId: null, cost, account: A, ...over }) as Take

/** SANO's /capabilities answers `body` (read now, as the Run dialog's own read on open does). */
async function sanoAnswers(body: unknown) {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }))
  expect(await sanoGatewayProvider().refreshLimits({ force: true })).toBe('read')
}

beforeEach(() => {
  stubInsideSano({ __SANO_GATEWAY__: { token: () => jwt({ sub: 'A' }) } })
  applyDevAccessState(bareState('locked'))
  useProject.setState({ project: { ...blank, id: 'sano', scenes: [scene], assets: [], folders: [] } })
  useRuns.setState({ takes: [] })
  holdNewSubmits(true) // nothing is sent: only what enqueue / retry decide is looked at
})
afterEach(() => {
  holdNewSubmits(false)
  useRuns.setState({ takes: [] })
  sanoGatewayProvider().reset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  applyDevAccessState(bareState('build'))
  useProject.setState({ project: blank })
})

describe("SANO's 即梦 wallet gates a run", () => {
  it('refused above what is available (takes not sent yet counted), nothing made; allowed within it', async () => {
    await sanoAnswers({ mode: 'live', models: [model], balance: { tokens: 1_000_000, withheld: 500_000 } })
    useRuns.setState({ takes: [queuedTake(200_000), queuedTake(50_000, { remoteId: 'job_x' }), queuedTake(70_000, { expectSimulated: true })] })
    expect(sanoPendingTokens(useRuns.getState().takes)).toBe(200_000) // SANO already counts job_x; the simulator take costs nothing
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject({ queued: 0, cost: 326500, error: `Không đủ token 即梦: cần 326${NB}500 token, còn 300${NB}000 token.` })
    expect(useRuns.getState().takes).toHaveLength(3)

    useRuns.setState({ takes: [] })
    const res = useRuns.getState().enqueue(['s1'])
    expect(res).toMatchObject({ queued: 1, cost: 326500 })
    expect(useRuns.getState().takes[0]).toMatchObject({ cost: 326500, provider: 'sano-gateway', costInTokens: true })
  })

  it('the balance not read yet: refused (never run blind)', async () => {
    expect(await sanoGatewayProvider().freshAccount!()).toBe(A) // signed in, /capabilities not read
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject({ queued: 0, error: 'Chưa đọc được số dư token 即梦 — mở lại hộp Chạy để đọc.' })
  })

  it("the balance being read again (the Run dialog's read on open), that read failed, or unreadable: refused", async () => {
    const unknown = { queued: 0, error: 'Chưa đọc được số dư token 即梦 — mở lại hộp Chạy để đọc.' }
    // a SANO without a wallet (Ark) last time: it may have one now
    await sanoAnswers({ mode: 'live', models: [{ ...model, prices: [] }] })
    let answer: ((r: Response) => void) | undefined
    vi.stubGlobal('fetch', () => new Promise<Response>((r) => (answer = r)))
    const again = sanoGatewayProvider().refreshLimits({ force: true })
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject(unknown)
    await vi.waitFor(() => expect(answer).toBeDefined())
    answer!(new Response(JSON.stringify({ error: 'down' }), { status: 500 }))
    expect(await again).toBe('kept')
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject(unknown)
    await sanoAnswers({ mode: 'live', models: [model], balance: { tokens: 5_000_000 } })
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject(unknown)
    expect(useRuns.getState().takes).toHaveLength(0)
  })

  it("SANO's simulator and a SANO without a wallet (Ark): not checked", async () => {
    await sanoAnswers({ mode: 'simulator', models: [model], balance: { tokens: 0, withheld: 0 } })
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject({ queued: 1 })
    useRuns.setState({ takes: [] })
    await sanoAnswers({ mode: 'live', models: [{ ...model, prices: [] }] })
    expect(useRuns.getState().enqueue(['s1'])).toMatchObject({ queued: 1 })
  })

  it('a retried "maybe billed" take is queued again here (the gateway checks it once its look-up shows SANO never got it)', async () => {
    await sanoAnswers({ mode: 'live', models: [model], balance: { tokens: 0, withheld: 0 } })
    const lost = queuedTake(326500, { id: 'tk1', status: 'failed', error: SANO_UNKNOWN_SUBMIT_ERROR, submitUnknown: true })
    useRuns.setState({ takes: [lost] })
    expect(useRuns.getState().retry('tk1')).toMatchObject({ queued: 1 })
  })
})
