// Which credits paid a take, and the run dialog's balance preview (docs/SPEC-v2.md §9).
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/imageStore', () => ({
  putBlob: vi.fn(async () => 'x'),
  getBlob: vi.fn(async () => null),
  getUrl: vi.fn(async () => null),
  cachedUrl: () => null,
  deleteMedia: vi.fn(async () => undefined),
  dataUrlToBlob: () => new Blob(),
  useMediaUrl: () => null,
}))

import type { Take } from '../../../core/types'
import { getProvider } from '../../../providers'
import { SANO_LOGIN_WAIT, SANO_OTHER_ACCOUNT_WAIT, SANO_UNAVAILABLE } from '../../../providers/sano/gateway'
import { jwt, stubInsideSano } from '../../../providers/__tests__/insideSano'
import { UNKNOWN_SUBMIT_ERROR } from '../../../store/runs'
import { cancelQuestion, cancelToastText, runCostPreview, takeCostLabel, takeCostLine, takeCreditKind, type CancelFacts } from '../creditText'

type T = Pick<Take, 'provider' | 'charged' | 'cost' | 'status' | 'remoteId' | 'error'> & Partial<Pick<Take, 'foreignProvider' | 'foreignCharged' | 'foreignStatus'>>
const take = (patch: Partial<T>): T => ({ provider: 'mock', charged: true, cost: 20, status: 'completed', remoteId: null, error: null, ...patch })

describe('takeCreditKind / takeCostLabel', () => {
  it('follows the take provider (old takes without one ran on the demo)', () => {
    expect(takeCreditKind({})).toBe('demo')
    expect(takeCreditKind({ provider: 'canvasapp' })).toBe('canvasapp')
    expect(takeCostLabel({ provider: 'mock', cost: 1500 })).toBe('1.500 credit demo')
    expect(takeCostLabel({ provider: 'canvasapp', cost: 20 })).toBe('20 credit canvasapp')
    expect(takeCreditKind({ provider: 'dev' })).toBe('dev')
    expect(takeCostLabel({ provider: 'dev', cost: 20 })).toBe('20 credit dev')
  })
})

describe('takeCostLine / takeCostLabel — a newer build\'s provider (migrate: mock + foreignProvider)', () => {
  it('never shows its cost as credit demo nor as "not charged": "—" with what the newer build saved', () => {
    const paid = take({ provider: 'mock', charged: false, foreignProvider: 'newsite', foreignCharged: true })
    expect(takeCostLine(paid)).toEqual({ kind: 'demo', amount: '—', note: 'đã trả ở bản SanoVids mới hơn (newsite) — xem chi phí ở bản đó', struck: false, foreign: true })
    expect(takeCostLabel(paid)).toBe('—')
    expect(takeCostLine(take({ provider: 'mock', foreignProvider: 'newsite', foreignCharged: false })).note).toBe('bản SanoVids mới hơn (newsite) ghi là chưa trừ credit')
    expect(takeCostLine(take({ provider: 'mock', foreignProvider: 'newsite' })).note).toBe('chi phí do bản SanoVids mới hơn (newsite) ghi — mở bằng bản đó để xem')
    const parked = take({ provider: 'mock', status: 'failed', foreignProvider: 'newsite', foreignStatus: 'processing', foreignCharged: true })
    expect(takeCostLine(parked).note).toBe('có thể vẫn đang chạy và tính credit ở bản SanoVids mới hơn (newsite) — xem chi phí ở bản đó')
    // an ordinary old demo take keeps its demo line
    expect(takeCostLine(take({ provider: 'mock' })).foreign).toBeUndefined()
  })
})

describe('takeCostLine / takeCostLabel — a take sent through the SANO gateway', () => {
  it('names SANO, never canvasapp, as the site that accepts and bills the job', async () => {
    const done = takeCostLine(take({ provider: 'sano-gateway', charged: false, remoteId: 'job_1' }))
    expect(done).toMatchObject({ amount: '—', note: 'chi phí chưa được máy chủ xác nhận — kiểm tra trên web SanoVids', struck: false })
    const queued = take({ provider: 'sano-gateway', status: 'queued' })
    stubInsideSano() // inside SANO, not signed in: it waits for that (once the token was read)
    await vi.waitFor(() => expect(takeCostLine(queued).note).toBe(SANO_LOGIN_WAIT))
    stubInsideSano({ __SANO_GATEWAY__: { token: () => jwt({ sub: 'A' }) } })
    getProvider('sano-gateway').reset?.() // forgets the unsigned look (its next look reads the token)
    // once the token was read (its account known): another SANO account's take waits, an own one goes
    await vi.waitFor(() => expect(takeCostLine({ ...queued, account: 'another' }).note).toBe(SANO_OTHER_ACCOUNT_WAIT))
    expect(takeCostLine(queued).note).toBe('token 即梦 · máy chủ giữ khi nhận job, trừ thật khi video xong')
    getProvider('sano-gateway').reset?.()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    expect(takeCostLabel({ ...take({ provider: 'sano-gateway' }), costInTokens: true })).toBe('20 token')
    // saved by an older build: its cost is a SanoVids credit estimate, never shown as tokens
    expect(takeCostLabel(take({ provider: 'sano-gateway' }))).toBe('—')
    expect(takeCostLine(take({ provider: 'sano-gateway', status: 'failed' })).amount).toBe('—')
    for (const status of ['completed', 'failed', 'cancelled', 'queued'] as const) {
      expect(takeCostLine(take({ provider: 'sano-gateway', remoteId: 'job_1', status })).note).not.toContain('canvasapp')
    }
  })

  it('outside the SANO app a waiting take says it only runs inside SANO', () => {
    expect(takeCostLine(take({ provider: 'sano-gateway', status: 'queued' }))).toMatchObject({ note: SANO_UNAVAILABLE, struck: false })
    // what is (maybe) billed stays said: running with its job id (poll gets no news here either), an unknown earlier send
    expect(takeCostLine(take({ provider: 'sano-gateway', status: 'processing', remoteId: 'job_1' }))).toMatchObject({
      note: 'Máy chủ SanoVids chỉ dùng được khi mở SanoVids bên trên web SanoVids · chi phí chưa được máy chủ xác nhận — kiểm tra trên web SanoVids',
      struck: false,
    })
    expect(takeCostLine({ ...take({ provider: 'sano-gateway', status: 'queued' }), submitUnknown: true }).note).toBe(
      'Máy chủ SanoVids chỉ dùng được khi mở SanoVids bên trên web SanoVids · token 即梦 · lần gửi trước không rõ đã bị trừ chưa — SanoVids tìm job cũ trước khi gửi lại',
    )
  })

  it("a take of SANO's simulator is shown unbilled, never paid", () => {
    const sim = takeCostLine({ ...take({ provider: 'sano-gateway', remoteId: 'job_1' }), simulated: true, costInTokens: true })
    expect(sim).toMatchObject({ amount: '20 token', note: 'giả lập — clip mẫu, không phát sinh phí', struck: true })
    // queued under the simulator, not sent yet: unbilled too (SANO refuses it once it runs live), still saying why it waits
    expect(takeCostLine({ ...take({ provider: 'sano-gateway', status: 'queued' }), expectSimulated: true })).toMatchObject({
      note: 'Máy chủ SanoVids chỉ dùng được khi mở SanoVids bên trên web SanoVids · giả lập — clip mẫu, không phát sinh phí',
      struck: true,
    })
    // its answer lost, or cancelled on the way: SANO made a sample clip at most (expectMode), never a billed job
    for (const status of ['failed', 'cancelled'] as const) {
      expect(takeCostLine({ ...take({ provider: 'sano-gateway', status }), expectSimulated: true, submitUnknown: true, startedAt: 1 })).toMatchObject({
        note: 'giả lập — clip mẫu, không phát sinh phí',
        struck: true,
      })
    }
  })

  it("SANO's 即梦 wallet: withheld while the job runs, then the final charge (0 = nothing taken)", () => {
    const NB = '\u00a0'
    const sent = (status: Take['status'], tokens: Take['tokens']) => takeCostLine({ ...take({ provider: 'sano-gateway', remoteId: 'job_1', status, cost: 326500 }), tokens })
    // (outside SANO here: a running take also says why it waits, before what SANO holds)
    expect(sent('processing', { withheld: 326500 })).toMatchObject({ amount: `326${NB}500 token`, note: expect.stringContaining(`· đang giữ 326${NB}500 token — trừ thật khi video xong`), struck: false })
    expect(sent('completed', { withheld: 326500, charged: 300000 })).toMatchObject({ amount: `300${NB}000 token`, note: 'máy chủ đã trừ', struck: false })
    expect(sent('failed', { withheld: 326500, charged: 0 })).toMatchObject({ amount: `326${NB}500 token`, note: 'không bị trừ token — máy chủ trả lại phần đã giữ', struck: true })
    // cancelled here while SANO held tokens (polling stopped): never "đang giữ" forever
    expect(sent('cancelled', { withheld: 326500 }).note).toBe(`máy chủ đã giữ 326${NB}500 token, chưa báo số trừ thật — kiểm tra trên web SanoVids`)
    // the queue row / take strip amount: the charge, else what is withheld, else the quote
    expect(takeCostLabel({ provider: 'sano-gateway', cost: 326500, tokens: { withheld: 326500, charged: 300000 } })).toBe(`300${NB}000 token`)
    expect(takeCostLine(take({ provider: 'sano-gateway', status: 'failed', cost: 326500 })).note).toBe('máy chủ SanoVids không nhận job — không bị trừ token')
  })

  it.each(['completed', 'failed', 'cancelled', 'processing', 'queued'] as const)('SANO %s: a job id and the local demo charge flag are not a fee receipt', (status) => {
    for (const charged of [false, true, undefined]) {
      const line = takeCostLine(take({ provider: 'sano-gateway', remoteId: 'job_1', status, charged }))
      expect(line).toMatchObject({ amount: '—', struck: false })
      expect(line.note).toContain('chi phí chưa được máy chủ xác nhận')
      expect(line.note).not.toMatch(/đã trả|đã trừ|không phát sinh phí/)
    }
  })
})

describe('takeCostLine — development mode (dev)', () => {
  it('paid with simulated credit dev once the simulation accepted the job — never "canvasapp" or "demo"', () => {
    const done = takeCostLine(take({ provider: 'dev', charged: false, remoteId: 'r1' }))
    expect(done).toMatchObject({ kind: 'dev', amount: '20 credit dev', struck: false })
    expect(done.note).toContain('đã trả bằng credit dev')
    expect(done.note).toContain('giả lập')
    expect(done.note).not.toMatch(/canvasapp|demo/)

    const failed = takeCostLine(take({ provider: 'dev', charged: false, remoteId: 'r1', status: 'failed' }))
    expect(failed.struck).toBe(false)
    expect(failed.note).toContain('máy chủ giả lập quyết định')
  })

  it('not accepted / unknown / cancelled point at the simulation and the dev panel', () => {
    expect(takeCostLine(take({ provider: 'dev', status: 'queued' })).note).toBe('credit dev · trừ trên máy chủ giả lập khi job được nhận')
    const rejected = takeCostLine(take({ provider: 'dev', status: 'failed', error: '402' }))
    expect(rejected).toMatchObject({ struck: true, note: 'máy chủ giả lập không nhận job — không bị trừ credit' })
    const unknown = takeCostLine(take({ provider: 'dev', status: 'failed', error: UNKNOWN_SUBMIT_ERROR }))
    expect(unknown.struck).toBe(false)
    expect(unknown.note).toContain('Bảng phát triển')
    const sending = takeCostLine({ ...take({ provider: 'dev', charged: false, status: 'cancelled' }), startedAt: 1000 })
    expect(sending.note).toContain('máy chủ giả lập đã nhận job')
    expect(sending.note).not.toContain('canvasapp')
  })
})

describe('takeCostLine', () => {
  it('demo: paid with demo credits, refunded when it failed or was cancelled', () => {
    const ok = takeCostLine(take({}))
    expect(ok).toMatchObject({ kind: 'demo', amount: '20 credit demo', struck: false })
    expect(ok.note).toContain('đã trả bằng credit demo')

    for (const status of ['failed', 'cancelled'] as const) {
      const r = takeCostLine(take({ status }))
      expect(r.struck).toBe(true)
      expect(r.note).toContain('đã hoàn')
    }
  })

  it('canvasapp: paid with canvasapp credits once accepted, never "refunded" by SanoVids', () => {
    const done = takeCostLine(take({ provider: 'canvasapp', charged: false, remoteId: 'r1' }))
    expect(done).toMatchObject({ kind: 'canvasapp', amount: '≈ 20 credit', struck: false })
    expect(done.note).toBe('đã trả bằng credit canvasapp')

    const failed = takeCostLine(take({ provider: 'canvasapp', charged: false, remoteId: 'r1', status: 'failed' }))
    expect(failed.struck).toBe(false)
    expect(failed.note).toContain('canvasapp quyết định')
  })

  it('canvasapp: a wrong charged flag never turns it into a demo refund', () => {
    const r = takeCostLine(take({ provider: 'canvasapp', charged: true, remoteId: 'r1', status: 'cancelled' }))
    expect(r.kind).toBe('canvasapp')
    expect(r.note).not.toContain('demo')
    expect(r.note).not.toContain('đã hoàn')
  })

  it('canvasapp: not accepted yet / never accepted / unknown', () => {
    expect(takeCostLine(take({ provider: 'canvasapp', status: 'queued' })).note).toContain('trừ trên canvasapp khi job được nhận')
    const rejected = takeCostLine(take({ provider: 'canvasapp', status: 'failed', error: 'Hết credit' }))
    expect(rejected.struck).toBe(true)
    expect(rejected.note).toContain('không bị trừ')
    const unknown = takeCostLine(take({ provider: 'canvasapp', status: 'failed', error: UNKNOWN_SUBMIT_ERROR }))
    expect(unknown.struck).toBe(false)
    expect(unknown.note).toContain('không rõ')
  })

  it('canvasapp: cancelled before sending is free; cancelled while sending may still be billed', () => {
    const notSent = takeCostLine({ ...take({ provider: 'canvasapp', charged: false, status: 'cancelled' }), startedAt: null })
    expect(notSent.struck).toBe(true)
    expect(notSent.note).toContain('không bị trừ')
    const sending = takeCostLine({ ...take({ provider: 'canvasapp', charged: false, status: 'cancelled' }), startedAt: 1000 })
    expect(sending.struck).toBe(false)
    expect(sending.note).toContain('có thể đã trừ')
    expect(sending.note).not.toContain('không bị trừ')
  })
})

describe('runCostPreview', () => {
  it('demo: before → after, blocked when short', () => {
    expect(runCostPreview('demo', 30, 1000)).toEqual({ kind: 'demo', total: 30, before: 1000, after: 970, short: false, mayBeShort: false })
    expect(runCostPreview('demo', 30, 20)).toMatchObject({ after: -10, short: true })
  })

  it('canvasapp: real balance → estimated after, never blocked (only a warning)', () => {
    expect(runCostPreview('canvasapp', 30, 377)).toMatchObject({ before: 377, after: 347, short: false, mayBeShort: false })
    expect(runCostPreview('canvasapp', 30, 10)).toMatchObject({ after: -20, short: false, mayBeShort: true })
  })

  it('dev (development mode): the simulated balance warns like canvasapp, never blocks', () => {
    expect(runCostPreview('dev', 30, 1000)).toMatchObject({ kind: 'dev', after: 970, short: false, mayBeShort: false })
    expect(runCostPreview('dev', 30, 10)).toMatchObject({ after: -20, short: false, mayBeShort: true })
  })

  it('canvasapp: unknown balance stays unknown', () => {
    expect(runCostPreview('canvasapp', 30, null)).toMatchObject({ before: null, after: null, short: false, mayBeShort: false })
    expect(runCostPreview('canvasapp', 30, Number.NaN)).toMatchObject({ before: null, after: null })
  })
})

describe('cancel wording (actions.cancelTake)', () => {
  const facts = (patch: Partial<CancelFacts>): CancelFacts => ({
    label: 'S03·T2',
    provider: 'canvasapp',
    status: 'processing',
    cost: 20,
    demoPaid: false,
    sentAway: true,
    videoReady: false,
    ...patch,
  })

  it('asks only when the video is already made (paid) and not downloaded yet — in the words of its gateway', () => {
    expect(cancelQuestion(facts({}))).toBeNull()
    expect(cancelQuestion(facts({ status: 'queued', sentAway: false }))).toBeNull()
    expect(cancelQuestion(facts({ provider: 'mock', videoReady: true }))).toBeNull()
    const real = cancelQuestion(facts({ videoReady: true }))!
    expect(real).toContain('S03·T2: video đã tạo xong trên canvasapp và đã trừ credit')
    expect(real).toContain('vẫn tải được trên canvasapp.io.vn')
    expect(real).toContain('chạy lại cảnh sẽ trừ credit lần nữa')
    expect(real.endsWith('Vẫn huỷ?')).toBe(true)
    const dev = cancelQuestion(facts({ provider: 'dev', videoReady: true }))!
    expect(dev).toContain('canvasapp giả lập và đã trừ credit dev')
    expect(dev).toContain('Bảng phát triển')
    expect(dev).not.toContain('canvasapp.io.vn')
  })

  it('the toast says what the cancel meant: refund, a dropped paid video, a job still running there, or nothing sent', () => {
    expect(cancelToastText(facts({ provider: 'mock', demoPaid: true, sentAway: false }))).toEqual({ text: 'Đã huỷ S03·T2 · hoàn 20 credit demo.', warning: false })
    expect(cancelToastText(facts({ videoReady: true }))).toEqual({
      text: 'Đã huỷ S03·T2 trong SanoVids — video đã tạo xong (đã trừ credit) không được tải về; vẫn tải được trên canvasapp.io.vn.',
      warning: true,
    })
    expect(cancelToastText(facts({ provider: 'dev', videoReady: true })).text).toContain('job vẫn còn trong Bảng phát triển')
    // never "still running there" once the job is done
    expect(cancelToastText(facts({ videoReady: true })).text).not.toContain('vẫn chạy ở đó')
    expect(cancelToastText(facts({}))).toEqual({ text: 'Đã huỷ S03·T2 trong SanoVids — job đã gửi sang canvasapp.io.vn vẫn chạy ở đó.', warning: true })
    expect(cancelToastText(facts({ sentAway: false }))).toEqual({
      text: 'Đã huỷ S03·T2 lúc đang gửi sang canvasapp.io.vn — nếu job đã được nhận thì có thể đã trừ credit.',
      warning: true,
    })
    expect(cancelToastText(facts({ sentAway: false, status: 'queued' }))).toEqual({ text: 'Đã huỷ S03·T2.', warning: false })
  })

  it('a SANO cancellation never promises the next run will be billed (it may use the simulator)', () => {
    const text = cancelQuestion(facts({ provider: 'sano-gateway', videoReady: true }))!
    expect(text).toContain('vẫn lấy được trên web SanoVids')
    expect(text).toContain('chi phí lượt chạy mới theo chế độ SANO xác nhận khi chạy')
    expect(text).not.toMatch(/đã trả|đã trừ|sẽ tính phí|sẽ trừ credit|canvasapp/)
  })

  it('cancelling a SANO send with no reply reports unknown delivery rather than a charge (also valid for simulator takes)', () => {
    const text = cancelToastText(facts({ provider: 'sano-gateway', sentAway: false })).text
    expect(text).toContain('chưa rõ máy chủ đã nhận job chưa')
    expect(text).toContain('kiểm tra trên web SanoVids')
    expect(text).not.toMatch(/trừ credit|tính phí|canvasapp/)
  })
})
