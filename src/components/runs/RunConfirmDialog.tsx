import { Bug, Cloud, FlaskConical, LoaderCircle, LogIn, Play, RefreshCw, Sparkles, TriangleAlert, Wallet } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { openDevPanel, runNow } from '../../actions'
import { compileScene, sceneCode } from '../../core/compile'
import { MODELS, settingsLabel } from '../../core/models'
import type { Asset, Scene } from '../../core/types'
import { devAllowed, PROVIDER_LABEL, providerOf, refreshProviderLimits, sanoGatewayProvider } from '../../providers'
import { limitsSite } from '../../providers/limits'
import { tokenMillions, tokenShare, tokenVnd } from '../../lib/credits'
import {
  CREDIT_HINT,
  creditUnitLabel,
  formatCreditNumber,
  formatCredits,
  formatVnd,
  isSimulatedCredit,
  refreshRealCredits,
  useCreditInfo,
  type CreditInfo,
} from '../../store/credits'
import { useProject } from '../../store/project'
import { checkTakesKey, sanoPendingTokens, sanoRunWallet, sanoShortText, useRuns, type SceneRunCheck } from '../../store/runs'
import { useUI } from '../../store/ui'
import { AssetAvatar } from '../common/Media'
import { Modal } from '../common/Modal'
import { loginToCanvasapp } from '../topbar/CreditPill'
import { runCostPreview, type RunCostPreview } from './creditText'
import { ProviderBadge, useActiveLimits } from './shared'
import './runs.css'

interface Row {
  scene: Scene
  check: SceneRunCheck
  assets: Asset[]
  images: number
}

interface TakeStat {
  completed: number
  active: number
}

/** The scene already has a finished take or a job that is queued / processing. */
function hasTakeOrJob(stat: TakeStat | undefined): boolean {
  return !!stat && (stat.completed > 0 || stat.active > 0)
}

/**
 * Cost summary + validation before sending scenes to the queue (a sheet). The header names the credits the run
 * spends (useCreditInfo(): the provider new takes use):
 *   dev        development mode — the simulated canvasapp account ("credit dev", not real money): current simulated
 *              balance → estimated after ("trừ khi máy chủ giả lập nhận job"); never blocked here (a low balance
 *              only warns — the simulated server answers 402 like canvasapp).
 *   canvasapp  the user's real account — current real balance → estimated after ("trừ trên canvasapp khi job được
 *              nhận"); never blocked here (a low real balance only warns: canvasapp decides).
 *   demo       (legacy) the old demo's play money — blocked when short.
 * Every amount goes through formatCredits / formatCreditNumber.
 */
export function RunConfirmDialog({ sceneIds, follow }: { sceneIds: string[]; follow?: boolean }) {
  const close = useUI((s) => s.closeDialog)
  const project = useProject((s) => s.project)
  const takes = useRuns((s) => s.takes)
  // What the gateway runs now (/api/video-profiles): read when the dialog opens (TTL-gated — nothing is sent while the
  // last read is fresh); the checks below (store/runs check()) skip what it surely refuses and warn on a guess.
  const { provider, limits, info: limitsInfo } = useActiveLimits()
  const info = useCreditInfo()
  const kind = info.kind
  const demo = kind === 'demo'
  const dev = kind === 'dev'
  /** Not real money (development mode / old demo): the dashed, neutral look. */
  const sim = isSimulatedCredit(kind)
  const unit = creditUnitLabel(kind)
  // dev / canvasapp: make sure the gateway balance shown is recent (throttled — no request when read < 15 s ago).
  useEffect(() => {
    if (!demo) void refreshRealCredits()
  }, [demo])
  const [onlyNew, setOnlyNew] = useState(false)
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())
  // check() also reads each scene's newest take ("maybe billed" / paid-cancelled warnings): re-check when one changes.
  const takesKey = useMemo(() => checkTakesKey(takes, sceneIds), [takes, sceneIds])

  const rows = useMemo<Row[]>(() => {
    const checks = new Map(useRuns.getState().check(sceneIds).map((c) => [c.sceneId, c]))
    const assetMap = new Map(project.assets.map((a) => [a.id, a]))
    return project.scenes
      .filter((s) => checks.has(s.id))
      .sort((a, b) => a.order - b.order)
      .map((scene) => {
        const compiled = compileScene(project, scene)
        return {
          scene,
          check: checks.get(scene.id)!,
          assets: scene.refs.map((id) => assetMap.get(id)).filter((a): a is Asset => !!a),
          images: compiled.images.length,
        }
      })
    // provider / limits: the checks depend on what the provider accepts (/api/video-profiles) — `limits` keeps its
    // identity while what it refuses is unchanged, so a re-read with the same answer re-checks nothing.
  }, [project, sceneIds, provider, limits, takesKey])
  // A read in flight may still turn a "sẽ chạy" into "bị bỏ qua" (or back): say so instead of a silent flip.
  const limitsPending = limitsInfo.reading && !(limits.source === 'server' && limits.firm)
  const site = limitsSite(provider)
  // Inside the SANO app: SANO owns the account and the costs (no balance to show, no canvasapp words).
  const sano = provider === 'sano-gateway'
  // What SANO said it runs (read with its limits, whose revision re-renders this): real costs only when it said 'live'.
  const sanoMode = sano ? sanoGatewayProvider().mode() : null
  // SANO's simulator: a sample clip, nothing billed — the amounts below are shown struck, never as the run's cost
  const free = sanoMode === 'simulator'
  const sanoSays = sanoMode === 'live' ? 'video thật, chi phí do máy chủ quản lý' : sanoMode === 'simulator' ? 'Giả lập — clip mẫu, không phát sinh phí' : 'Máy chủ SanoVids chưa báo chế độ chạy'
  // SANO's 即梦 wallet and prices: read afresh on open (one GET — the balance must be today's, not 10 minutes old)
  useEffect(() => {
    if (sano) void refreshProviderLimits('sano-gateway', { force: true })
  }, [sano])
  // null = nothing to check (simulator, no wallet: Ark); undefined = unknown — not read yet, being read again (the read
  // above) or that read failed: blocks until a read ends well (store/runs enqueue checks the same)
  const wallet = sano ? sanoRunWallet() : null

  // Development mode locked: a scene that had simulated (DEV) takes now runs for real — say so next to the cost.
  const hadDevTakes = useMemo(() => {
    if (kind !== 'canvasapp' || devAllowed()) return false
    const ids = new Set(sceneIds)
    return takes.some((t) => ids.has(t.sceneId) && providerOf(t) === 'dev')
  }, [kind, sceneIds, takes])

  const stats = useMemo(() => {
    const m = new Map<string, TakeStat>()
    for (const t of takes) {
      const s = m.get(t.sceneId) ?? { completed: 0, active: 0 }
      if (t.status === 'completed') s.completed++
      else if (t.status === 'queued' || t.status === 'processing') s.active++
      m.set(t.sceneId, s)
    }
    return m
  }, [takes])

  // "Only scenes without a take": a scene whose job is still queued/processing already has its take coming —
  // queueing it again would spend the credits twice.
  const shown = onlyNew ? rows.filter((r) => !hasTakeOrJob(stats.get(r.scene.id))) : rows
  const hiddenCount = rows.length - shown.length
  const runnable = shown.filter((r) => r.check.ok && !excluded.has(r.scene.id))
  const skipped = shown.filter((r) => !r.check.ok).length
  const withWarnings = shown.filter((r) => r.check.ok && r.check.warnings.length).length
  const total = runnable.reduce((t, r) => t + r.check.cost, 0)
  // Only the old demo spent the local demo credits (store/runs enqueue): dev / canvasapp are never blocked here.
  const preview = runCostPreview(kind, total, info.balance)
  // SANO's wallet: never above what is available minus takes queued here not taken by SANO yet (store/runs enqueue)
  const pending = wallet ? sanoPendingTokens(takes) : 0
  const available = wallet ? wallet.tokens - wallet.withheld : null
  const left = wallet === null ? null : available === null ? NaN : available - pending
  const tokensShort = left !== null && !(total <= left)
  const tokensWhy = wallet === undefined && limitsInfo.reading ? 'Đang đọc số dư token 即梦…' : sanoShortText(total, left ?? NaN)
  const short = preview.short || tokensShort
  const canRun = runnable.length > 0 && !short
  const selectable = shown.filter((r) => r.check.ok)
  const allChecked = selectable.length > 0 && selectable.every((r) => !excluded.has(r.scene.id))

  const toggle = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const toggleAll = () => setExcluded(allChecked ? new Set(selectable.map((r) => r.scene.id)) : new Set())

  const run = () => {
    if (!canRun) return
    const res = runNow(runnable.map((r) => r.scene.id))
    if (res.error) return
    // Re-run from the take viewer: show the new take there (its progress, then the video).
    const only = runnable.length === 1 ? runnable[0].scene.id : null
    const newest = follow && only ? useRuns.getState().takes.filter((t) => t.sceneId === only).sort((a, b) => b.number - a.number)[0] : undefined
    if (newest) useUI.getState().openDialog({ kind: 'take', takeId: newest.id })
    else close()
  }

  const title = sceneIds.length === 1 && rows[0] ? `Chạy ${sceneCode(rows[0].scene.order)}` : `Chạy ${rows.length} cảnh`

  return (
    <ModalShell
      title={title}
      headerExtra={<CreditSourceBadge kind={kind} sano={sano} />}
      onClose={close}
      footer={
        <>
          <div className="rq-foot-info">
            {wallet !== null ? (
              <TokenFooter total={total} left={left!} short={tokensShort} why={tokensWhy} />
            ) : sano ? (
              <span className="rq-balance real">
                <Cloud size={14} /> Tạo video qua máy chủ SanoVids · {sanoSays}
              </span>
            ) : (
              <FooterBalance preview={preview} info={info} />
            )}
          </div>
          <button type="button" className="btn" onClick={close}>
            Huỷ
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canRun}
            onClick={run}
            autoFocus
            title={
              !runnable.length
                ? 'Không có cảnh nào chạy được'
                : tokensShort
                  ? tokensWhy
                  : short
                    ? 'Không đủ credit demo'
                    : dev
                      ? 'Gửi sang canvasapp giả lập (chế độ Phát triển) — trừ credit dev khi máy chủ giả lập nhận job (không phải tiền thật)'
                      : demo
                        ? 'Gửi vào hàng đợi (demo cũ — credit giả lập)'
                        : sano
                          ? `Tạo video qua máy chủ SanoVids — ${sanoSays}`
                          : 'Gửi sang canvasapp.io.vn — trừ credit canvasapp (tiền thật) khi job được nhận'
            }
          >
            <Play size={14} fill="currentColor" />
            Chạy {runnable.length} cảnh{free ? ' · không phát sinh phí' : Number.isFinite(total) ? ` · ${formatCredits(total, kind)}` : ''}
          </button>
        </>
      }
    >
      <div className="rq-sheet-summary">
        <div className="rq-stat">
          <span>Sẽ chạy</span>
          <b className="mono">{runnable.length}</b>
          <small>trên {shown.length} cảnh</small>
        </div>
        {sano ? (
          <div className={`rq-stat${free ? '' : ' real'}`} title="Giá token 即梦 theo bảng giá máy chủ SanoVids — giữ khi máy chủ nhận job, trừ thật khi video xong">
            <span>Chi phí</span>
            <b className="mono">{free ? <s>{formatCreditNumber(total, kind)}</s> : formatCreditNumber(total, kind)}</b>
            <small>{free ? 'giả lập · không phát sinh phí' : tokenCostNote(total, available, wallet)}</small>
          </div>
        ) : (
          <div className={`rq-stat${sim ? '' : ' real'}`} title={CREDIT_HINT[kind] ?? undefined}>
            <span>Chi phí</span>
            <b className="mono">{sim ? formatCreditNumber(total) : `≈ ${formatCreditNumber(total)}`}</b>
            <small>{sim ? `${unit} · giả lập` : `${unit} canvasapp · ≈ ${formatVnd(total)}`}</small>
          </div>
        )}
        {wallet !== null ? (
          <div className={`rq-stat real${tokensShort ? ' short' : ''}`} title="Số dư token 即梦 của máy chủ SanoVids, trừ phần máy chủ đang giữ cho job chưa xong và take đang chờ gửi">
            <span>Số dư 即梦 sau khi chạy</span>
            <b className="mono">{left !== null && Number.isFinite(left) && Number.isFinite(total) ? formatCredits(left - total, kind) : '—'}</b>
            <small>
              {wallet
                ? `đang có ${formatCredits(available, kind)} · máy chủ giữ ${formatCredits(wallet.withheld, kind)}${pending ? ` · chờ gửi ${formatCredits(pending, kind)}` : ''}`
                : limitsInfo.reading
                  ? 'đang đọc số dư 即梦…'
                  : 'chưa đọc được số dư 即梦'}
            </small>
          </div>
        ) : sano ? null : demo ? (
          <div className={`rq-stat${short ? ' short' : ''}`} title={CREDIT_HINT.demo ?? undefined}>
            <span>Số dư demo sau khi chạy</span>
            <b className="mono">{formatCreditNumber(preview.after)}</b>
            <small>đang có {formatCredits(preview.before, 'demo')}</small>
          </div>
        ) : (
          <div
            className={`rq-stat real${preview.mayBeShort ? ' short' : ''}`}
            title={dev ? 'Ước tính: máy chủ giả lập trừ credit dev khi nhận từng job' : 'Ước tính: canvasapp trừ credit khi nhận từng job'}
          >
            <span>{dev ? 'Số dư DEV sau khi chạy (ước tính)' : 'Số dư canvasapp sau khi chạy (ước tính)'}</span>
            <b className="mono">{preview.after === null ? '—' : `≈ ${formatCreditNumber(preview.after)}`}</b>
            <small>{gatewayBalanceHint(info)}</small>
          </div>
        )}
        <div className="rq-stat rq-stat-provider">
          <span>Nhà cung cấp</span>
          <ProviderBadge provider={provider} />
          <small>{PROVIDER_LABEL[provider]}</small>
        </div>
      </div>

      <div className="rq-confirm-top">
        <div className="rq-summary">
          <span className="badge">{shown.length} cảnh</span>
          <span className="badge ok">{runnable.length} sẽ chạy</span>
          {skipped > 0 && <span className="badge danger">{skipped} bị bỏ qua</span>}
          {withWarnings > 0 && (
            <span className="badge warn">
              <TriangleAlert size={11} /> {withWarnings} có cảnh báo
            </span>
          )}
          {limitsPending ? (
            <span className="badge" title={`Đọc model / chế độ ${site.short} đang cho tạo — danh sách bên dưới tự cập nhật`}>
              <LoaderCircle size={11} className="rq-spin" /> Đang đọc cấu hình model từ {site.short}…
            </span>
          ) : limits.source === 'fallback' ? (
            <span className="badge warn" title={`Chưa đọc được cấu hình model từ ${site.full}: đang theo cấu hình mặc định như trang canvasapp (MiniMax-H3 tạm khoá): cảnh có cảnh báo có thể bị từ chối khi gửi (không tốn ${site.credit}). SanoVids đọc lại trước khi gửi (sau 1 phút nếu chính một lần gửi vừa đọc hỏng) hoặc khi mở lại hộp Chạy (sau 1 phút)`}>
              <TriangleAlert size={11} /> Chưa đọc được cấu hình model
            </span>
          ) : null}
        </div>
        <span className="rq-spacer" />
        <label className="checkbox">
          <input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />
          Chỉ chạy cảnh chưa có take (bỏ qua cảnh đang chạy)
          {onlyNew && hiddenCount > 0 && <span className="faint">(ẩn {hiddenCount} cảnh đã có take hoặc đang chạy)</span>}
        </label>
      </div>

      {shown.length === 0 ? (
        <div className="empty">{rows.length ? 'Mọi cảnh đã chọn đều đã có take hoàn thành hoặc đang chạy.' : 'Không có cảnh nào để chạy.'}</div>
      ) : (
        <div className="rq-table-wrap">
          <table className="rq-table">
            <colgroup>
              <col className="rq-w-check" />
              <col className="rq-w-code" />
              <col className="rq-w-title" />
              <col className="rq-w-settings" />
              <col className="rq-w-refs" />
              <col className="rq-w-warn" />
              <col className="rq-w-credit" />
              <col className="rq-w-status" />
            </colgroup>
            <thead>
              <tr>
                <th className="rq-col-check">
                  <input type="checkbox" checked={allChecked} disabled={!selectable.length} onChange={toggleAll} aria-label="Chọn tất cả" />
                </th>
                <th>Cảnh</th>
                <th>Tên</th>
                <th>Cấu hình</th>
                <th title="Ảnh tham chiếu (@image_N)">Ảnh</th>
                <th>Cảnh báo</th>
                <th className="num" title={sim ? `${unit} (giả lập, không phải tiền thật)` : sano ? 'Token 即梦 theo bảng giá máy chủ SanoVids' : 'Credit canvasapp (ước tính, tiền thật)'}>
                  {sano ? 'Token' : 'Credit'}
                </th>
                <th>Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <ConfirmRow
                  key={r.scene.id}
                  row={r}
                  stat={stats.get(r.scene.id)}
                  included={r.check.ok && !excluded.has(r.scene.id)}
                  onToggle={() => toggle(r.scene.id)}
                  kind={kind}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dev ? (
        <div className="rq-confirm-note sim">
          <Bug size={13} />
          <span>
            Chế độ Phát triển: SanoVids chạy đúng các bước của cổng canvasapp (tải ảnh, lưu canvas, tạo job, theo dõi, tải video) nhưng tới canvasapp giả lập trong máy —
            không gọi mạng, credit dev không phải tiền thật. Video giả ghi nhãn @image_N để kiểm tra đúng nhân vật; muốn thử lỗi thì mở{' '}
            <button type="button" className="rq-link" onClick={() => openDevPanel('faults')}>
              Bảng phát triển
            </button>
            .
          </span>
        </div>
      ) : demo ? (
        <div className="rq-confirm-note">
          <Sparkles size={13} />
          <span>Demo cũ: video giả, không gửi đi đâu. {CREDIT_HINT.demo}. Credit demo của job lỗi/huỷ được hoàn lại.</span>
        </div>
      ) : sano ? (
        <div className={`rq-confirm-note ${sanoMode === 'simulator' ? 'sim' : 'real'}`}>
          <Cloud size={13} />
          <span>
            {sanoMode === 'live' ? (
              <>
                Tạo video qua <b>máy chủ SanoVids</b> bằng tài khoản SanoVids đang đăng nhập — video thật, chi phí do máy chủ quản lý.
              </>
            ) : (
              <b>{sanoSays}.</b>
            )}{' '}
            Huỷ take trong SanoVids chỉ dừng được job còn đang chờ trên SANO.
          </span>
        </div>
      ) : (
        <div className="rq-confirm-note real">
          <TriangleAlert size={13} />
          <span>
            Gửi sang <b>canvasapp.io.vn</b> bằng tài khoản của bạn — credit thật, trừ trên canvasapp khi job được nhận{devAllowed() ? ' (số dư DEV không liên quan)' : ''}. Huỷ
            take trong SanoVids không dừng job đã gửi sang canvasapp.
            {hadDevTakes && ' Take cũ của cảnh là take giả lập (DEV) — lần này chạy thật trên canvasapp.io.vn (credit thật).'}
          </span>
        </div>
      )}
    </ModalShell>
  )
}

function ConfirmRow({ row, stat, included, onToggle, kind }: { row: Row; stat: TakeStat | undefined; included: boolean; onToggle: () => void; kind: CreditInfo['kind'] }) {
  const { scene, check, assets, images } = row
  const spec = MODELS[scene.settings.model]
  const warnings = check.warnings
  return (
    <tr className={!check.ok ? 'bad' : included ? '' : 'off'}>
      <td className="rq-col-check">
        <input type="checkbox" checked={included} disabled={!check.ok} onChange={onToggle} aria-label={`Chạy ${sceneCode(scene.order)}`} />
      </td>
      <td>
        <span className="badge accent mono">{sceneCode(scene.order)}</span>
      </td>
      <td className="rq-cell-title" title={scene.title || undefined}>
        {scene.title || <span className="faint">Chưa đặt tên</span>}
      </td>
      <td className="rq-cell-settings" title={`${spec?.name ?? scene.settings.model} · ${settingsLabel(scene.settings)}`}>
        <span className="rq-model">
          <i style={{ background: spec?.color }} />
          {spec?.short ?? scene.settings.model}
        </span>
        <span className="mono rq-settings-line">{settingsLabel(scene.settings)}</span>
      </td>
      <td>
        {assets.length ? (
          <span className="rq-refs" title={`${images} ảnh tham chiếu: ${assets.map((a) => a.name).join(', ')}`}>
            <span className="rq-avatars">
              {assets.slice(0, 3).map((a) => (
                <AssetAvatar key={a.id} asset={a} size={18} />
              ))}
            </span>
            <span className="faint mono">{images}</span>
          </span>
        ) : (
          <span className="faint">—</span>
        )}
      </td>
      <td className="rq-cell-warn">
        {warnings.length ? (
          <span className="rq-warn" title={warnings.join('\n')}>
            <TriangleAlert size={12} />
            <span className="rq-ellipsis">{warnings[0]}</span>
            {warnings.length > 1 && <b>+{warnings.length - 1}</b>}
          </span>
        ) : (
          <span className="faint">—</span>
        )}
      </td>
      <td className="num mono">{formatCreditNumber(check.cost, kind)}</td>
      <td className="rq-cell-status">
        {!check.ok ? (
          <span className="rq-skip" title={`Bỏ qua: ${check.reason}`}>
            Bỏ qua: {check.reason}
          </span>
        ) : !included ? (
          <span className="faint">Không chạy</span>
        ) : (
          <span className="rq-ok">
            OK
            {stat?.active ? (
              <span className="rq-active-note" title="Cảnh này đang có job chờ/đang tạo — chạy thêm sẽ tạo thêm take và tốn thêm credit">
                {' '}
                · đang có {stat.active} job
              </span>
            ) : stat?.completed ? (
              <span className="faint"> · đã có {stat.completed} take</span>
            ) : null}
          </span>
        )}
      </td>
    </tr>
  )
}

/** Extra-wide modal (room for the title + warning columns) with the dialog's body wrapper. */
function ModalShell({
  title,
  headerExtra,
  onClose,
  footer,
  children,
}: {
  title: string
  headerExtra?: ReactNode
  onClose: () => void
  footer: ReactNode
  children: ReactNode
}) {
  return (
    <Modal title={title} headerExtra={headerExtra} onClose={onClose} footer={footer} size="xwide">
      <div className="rq-confirm">{children}</div>
    </Modal>
  )
}

/** Header: which credits this run spends. */
function CreditSourceBadge({ kind, sano }: { kind: CreditInfo['kind']; sano: boolean }) {
  if (sano) {
    return (
      <span className="rq-src real" title="Máy chủ SanoVids tạo video bằng tài khoản SanoVids đang đăng nhập">
        <Cloud size={12} />
        Tạo video qua máy chủ SanoVids
      </span>
    )
  }
  if (kind === 'dev') {
    return (
      <span className="rq-src demo" title={CREDIT_HINT.dev ?? undefined}>
        <FlaskConical size={12} />
        Trả bằng credit dev · giả lập
      </span>
    )
  }
  if (kind === 'demo') {
    return (
      <span className="rq-src demo" title={CREDIT_HINT.demo ?? undefined}>
        <FlaskConical size={12} />
        Trả bằng credit demo · giả lập
      </span>
    )
  }
  return (
    <span className="rq-src real" title="Credit thật của tài khoản canvasapp.io.vn (1 credit ≈ 1.000đ)">
      <Wallet size={12} />
      Trả bằng credit canvasapp · tiền thật
    </span>
  )
}

/** Under SANO's cost: "≈ 0,33 triệu token · 3,3% số dư · ≈ 32.650đ" (what is known of it). */
function tokenCostNote(total: number, available: number | null, wallet: ReturnType<typeof sanoRunWallet>): string {
  if (!Number.isFinite(total)) return 'token · máy chủ chưa có giá cho cảnh đã chọn'
  return [tokenMillions(total), tokenShare(total, available), tokenVnd(total, wallet?.vndPerMillion)].filter(Boolean).join(' · ')
}

/** Footer for SANO's 即梦 wallet: what is available → what is left after the run, and why it cannot run. */
function TokenFooter({ total, left, short, why }: { total: number; left: number; short: boolean; why: string }) {
  const after = Number.isFinite(left) && Number.isFinite(total) ? left - total : null
  return (
    <>
      <span className={`rq-balance real${short ? ' short' : ''}`} title="Token 即梦 của máy chủ SanoVids — máy chủ giữ khi nhận job, trừ thật khi video xong (job lỗi không bị trừ)">
        <Wallet size={14} />
        即梦 <b className="mono">{formatCreditNumber(Number.isFinite(left) ? left : null, 'sano')}</b> → <b className="mono">{formatCredits(after, 'sano')}</b>
        <span className="rq-balance-note">· giữ khi máy chủ nhận job, trừ thật khi video xong</span>
      </span>
      {short && <span className="rq-short">{why}</span>}
    </>
  )
}

/** Small line under the estimated gateway balance: where the number comes from, or why it is unknown. */
function gatewayBalanceHint(info: CreditInfo): string {
  const dev = info.kind === 'dev'
  if (info.balance !== null && info.status !== 'login-required') {
    return `đang có ${formatCredits(info.balance, info.kind)}${info.status === 'error' ? ' (chưa cập nhật được)' : ''} · trừ khi job được nhận`
  }
  switch (info.status) {
    case 'login-required':
      return dev ? 'chưa đăng nhập tài khoản giả lập — chưa biết số dư' : 'chưa đăng nhập canvasapp — chưa biết số dư'
    case 'loading':
      return dev ? 'đang đọc số dư giả lập…' : 'đang đọc số dư canvasapp…'
    case 'unavailable':
      return 'không đọc được số dư (chỉ có trong bản desktop)'
    default:
      return dev ? 'chưa đọc được số dư giả lập' : 'chưa đọc được số dư canvasapp'
  }
}

/** Footer: the gateway balance → estimated after (dev: simulated, canvasapp: real), or the old demo wallet. */
function FooterBalance({ preview, info }: { preview: RunCostPreview; info: CreditInfo }) {
  const [busy, setBusy] = useState(false)
  if (preview.kind === 'demo') {
    return (
      <span className={`rq-balance${preview.short ? ' short' : ''}`} title={CREDIT_HINT.demo ?? undefined}>
        <FlaskConical size={14} />
        Số dư demo <b className="mono">{formatCreditNumber(preview.before)}</b> → <b className="mono">{formatCredits(preview.after, 'demo')}</b>
        {preview.short && preview.after !== null && <span className="rq-short">Thiếu {formatCredits(-preview.after, 'demo')}</span>}
      </span>
    )
  }
  const dev = preview.kind === 'dev'
  const act = (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    void fn().finally(() => setBusy(false))
  }
  const loading = busy || info.refreshing
  const stale = info.status === 'error' && preview.before !== null ? `\nSố dư này là số cuối cùng đọc được — chưa cập nhật được: ${info.error ?? 'lỗi không rõ'}` : ''
  return (
    <>
      <span
        className={`rq-balance real${dev ? ' sim' : ''}${preview.mayBeShort ? ' short' : ''}`}
        title={
          (dev
            ? `${CREDIT_HINT.dev}. Ước tính lần chạy này ${formatCredits(preview.total, 'dev')}.`
            : `Credit thật của tài khoản canvasapp.io.vn (1 credit ≈ 1.000đ). Ước tính lần chạy này ≈ ${formatVnd(preview.total)}.`) + stale
        }
      >
        {dev ? <FlaskConical size={14} /> : <Wallet size={14} />}
        {dev ? 'DEV' : 'canvasapp'} <b className="mono">{formatCreditNumber(preview.before)}</b> →{' '}
        <b className="mono">{preview.after === null ? '—' : `≈ ${formatCredits(preview.after, preview.kind)}`}</b>
        <span className="rq-balance-note">{dev ? '· trừ khi máy chủ giả lập nhận job' : '· trừ trên canvasapp khi job được nhận'}</span>
      </span>
      {preview.mayBeShort && <span className="rq-short warn">{dev ? 'Có thể không đủ credit dev' : 'Có thể không đủ credit canvasapp'}</span>}
      {info.status === 'login-required' ? (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => act(loginToCanvasapp)}
          title={dev ? 'Mở trang đăng nhập giả lập (không cần mật khẩu)' : 'Mở trang đăng nhập của canvasapp.io.vn'}
        >
          {busy ? <LoaderCircle size={13} className="rq-spin" /> : <LogIn size={13} />} {dev ? 'Đăng nhập (giả lập)' : 'Đăng nhập canvasapp'}
        </button>
      ) : (
        info.status !== 'unavailable' && (
          <button
            type="button"
            className="icon-btn rq-icon-sm"
            disabled={loading}
            onClick={() => act(info.refresh)}
            title={dev ? 'Đọc lại số credit dev' : 'Đọc lại số credit canvasapp'}
            aria-label={dev ? 'Đọc lại số credit dev' : 'Đọc lại số credit canvasapp'}
          >
            {loading ? <LoaderCircle size={14} className="rq-spin" /> : <RefreshCw size={14} />}
          </button>
        )
      )}
    </>
  )
}
