// Right panel. Switches on the selection:
// 1 scene → SceneInspector · ≥2 scenes → MultiSceneInspector · else 1 asset (canvas or library) → AssetInspector
// · several assets → short summary · take (video) nodes → TakeSummary · nothing → tips.
// Library cards vs canvas nodes: the selection the user changed last wins (see selection.ts).
import { shortcutText } from '../../lib/platformText'
import { Bug, Cloud, Eye, FileText, Film, Keyboard, Link2, MousePointerClick, Plus, Sparkles } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { newScene } from '../../actions'
import { sanoGatewayProvider, useProviderLimits } from '../../providers'
import { useCreditKind } from '../../store/credits'
import { useProject } from '../../store/project'
import { useRuns } from '../../store/runs'
import { useUI } from '../../store/ui'
import { AssetChip, MediaImg } from '../common/Media'
import { sanoModeNote } from '../runs/creditText'
import { useActiveProvider } from '../runs/shared'
import { useFileDropGuard } from '../sidebar/shared'
import { AssetInspector } from './AssetInspector'
import './inspector.css'
import { MultiSceneInspector } from './MultiSceneInspector'
import { SceneInspector } from './SceneInspector'
import { STATUS_TEXT, useTakeInfos } from './hooks'
import { changedSource, existingIds, pickView, type SelectionSource } from './selection'

/** Which selection the user changed last (kept outside React so it survives the panel being closed). */
let lastSource: SelectionSource = 'canvas'
useUI.subscribe((s, prev) => {
  lastSource = changedSource(s, prev, lastSource)
})

export function Inspector() {
  const selectedIds = useUI((s) => s.selectedIds)
  const librarySelection = useUI((s) => s.librarySelection)
  const scenes = useProject(useShallow((s) => existingIds(s.project.scenes, selectedIds)))
  const canvasAssets = useProject(useShallow((s) => existingIds(s.project.assets, selectedIds)))
  const libraryAssets = useProject(useShallow((s) => existingIds(s.project.assets, librarySelection)))
  const takes = useRuns(useShallow((s) => existingIds(s.takes, selectedIds)))
  useFileDropGuard()

  // Re-rendered on every selection change (both are subscribed above), after lastSource was updated.
  const view = pickView({ scenes, canvasAssets, takes, libraryAssets }, lastSource)
  let content
  if (view.kind === 'scene') content = <SceneInspector key={view.id} sceneId={view.id} />
  else if (view.kind === 'scenes') content = <MultiSceneInspector sceneIds={view.ids} />
  else if (view.kind === 'asset') content = <AssetInspector key={view.id} assetId={view.id} />
  else if (view.kind === 'assets') content = <MultiAssetSummary assetIds={view.ids} />
  else if (view.kind === 'takes') content = <TakeSummary takeIds={view.ids} />
  else content = <EmptyInspector />

  return (
    <div className="in-root" aria-label="Thuộc tính">
      {content}
    </div>
  )
}

function MultiAssetSummary({ assetIds }: { assetIds: string[] }) {
  const assets = useProject(
    useShallow((s) => {
      const set = new Set(assetIds)
      return s.project.assets.filter((a) => set.has(a.id))
    }),
  )
  return (
    <div className="in-empty">
      <div className="in-empty-icon">
        <Link2 size={18} />
      </div>
      <h3>{assets.length} mục đang chọn</h3>
      <div className="in-chip-wrap">
        {assets.map((a) => (
          <AssetChip key={a.id} asset={a} />
        ))}
      </div>
      <p className="muted">
        Chọn thêm một hoặc nhiều cảnh rồi bấm <span className="kbd">C</span> để nối tất cả cùng lúc, hoặc kéo các thẻ này thả vào một cảnh.
      </p>
    </div>
  )
}

/** Take (video) nodes selected on the canvas: what they are and what can be done with them. */
function TakeSummary({ takeIds }: { takeIds: string[] }) {
  const infos = useTakeInfos(takeIds)
  const single = infos.length === 1 ? infos[0] : null
  return (
    <div className="in-empty in-take-sum">
      {single?.posterId ? (
        <button type="button" className="in-take-poster" onClick={() => useUI.getState().openDialog({ kind: 'take', takeId: single.id })} title="Xem video">
          <MediaImg id={single.posterId} className="media-img" />
        </button>
      ) : (
        <div className="in-empty-icon">
          <Film size={18} />
        </div>
      )}
      <h3>{single ? `Video ${single.label}` : `${infos.length} video đang chọn`}</h3>
      {single?.status && (
        <p className="muted">
          <span className={`status-dot ${single.status}`} /> {STATUS_TEXT[single.status]}
          {single.status === 'processing' ? ` · ${single.progress}%` : ''}
        </p>
      )}
      {single && (
        <div className="in-empty-actions">
          <button type="button" className="btn" onClick={() => useUI.getState().openDialog({ kind: 'take', takeId: single.id })}>
            <Eye size={14} /> Xem
          </button>
        </div>
      )}
      <p className="muted">Kéo video vào một Thư mục để lưu file, hoặc thả ra chỗ trống trên canvas để tạo cảnh tiếp theo từ video đó.</p>
    </div>
  )
}

const SHORTCUTS: [string, string][] = [
  ['N', 'Cảnh mới / cảnh tiếp theo'],
  ['C', 'Nối mục đang chọn vào cảnh'],
  [shortcutText('Ctrl+Enter'), 'Chạy cảnh đang chọn'],
  ['F', 'Vừa màn hình'],
  ['E', 'Đổi chế độ hiện dây nối'],
  ['Del', 'Xoá / cắt dây nối'],
  [shortcutText('Ctrl+Z'), 'Hoàn tác'],
]

function EmptyInspector() {
  const counts = useProject(useShallow((s) => [s.project.scenes.length, s.project.assets.length]))
  const takeCount = useRuns((s) => s.takes.length)
  const openDialog = useUI((s) => s.openDialog)
  // Which provider the next run uses (docs/SPEC-v2.md §9, §11): "no cost" is only true for simulated credits.
  const creditKind = useCreditKind()
  const sano = useActiveProvider() === 'sano-gateway'
  useProviderLimits((s) => s.rev['sano-gateway']) // SANO's mode (the footer) changes with its revision
  return (
    <div className="in-empty">
      <div className="in-empty-icon">
        <MousePointerClick size={18} />
      </div>
      <h3>Chưa chọn gì</h3>
      <p className="muted">Chọn một cảnh để sửa prompt, tham chiếu và cấu hình. Chọn nhiều cảnh để sửa hàng loạt.</p>
      <div className="in-stats">
        <span>
          <b>{counts[0]}</b> cảnh
        </span>
        <span>
          <b>{counts[1]}</b> tham chiếu
        </span>
        <span>
          <b>{takeCount}</b> video
        </span>
      </div>

      <div className="in-tips">
        <div className="in-tips-title">
          <Link2 size={13} /> Cách nối
        </div>
        <ul>
          <li>Kéo nhân vật từ Thư viện thả vào bất kỳ đâu trên thẻ cảnh.</li>
          <li>Kéo từ chấm bên phải thẻ nhân vật trên canvas sang cảnh. Thả ra chỗ trống để tạo cảnh mới.</li>
          <li>
            Chọn nhiều nhân vật + nhiều cảnh rồi bấm <span className="kbd">C</span> — nối tất cả một lần.
          </li>
          <li>
            Gõ <span className="kbd">@</span> trong prompt để chèn <span className="mono">@image_1</span>… hoặc nối & chèn từ thư viện.
          </li>
          <li>Thả một video (take) ra chỗ trống trên canvas để tạo cảnh tiếp theo từ video đó.</li>
        </ul>
      </div>

      <div className="in-tips">
        <div className="in-tips-title">
          <Keyboard size={13} /> Phím tắt
        </div>
        <div className="in-keys">
          {SHORTCUTS.map(([k, label]) => (
            <div key={k} className="in-key-row">
              <span className="kbd">{k}</span>
              <span>{label}</span>
            </div>
          ))}
        </div>
        <button type="button" className="btn btn-sm btn-ghost in-all-keys" onClick={() => openDialog({ kind: 'shortcuts' })}>
          Xem tất cả phím tắt <span className="kbd">?</span>
        </button>
      </div>

      <div className="in-empty-actions">
        <button type="button" className="btn btn-primary" onClick={() => newScene()}>
          <Plus size={14} /> Cảnh mới
        </button>
        <button type="button" className="btn" onClick={() => openDialog({ kind: 'import' })}>
          <FileText size={14} /> Nhập prompt cũ
        </button>
      </div>
      {/* Shown only inside SANO, in place of the tip cards (inspector.css). */}
      <button type="button" className="btn btn-sm btn-ghost in-guide" onClick={() => openDialog({ kind: 'shortcuts' })}>
        Cách nối và phím tắt <span className="kbd">?</span>
      </button>
      {creditKind === 'dev' ? (
        <p className="in-empty-foot faint">
          <Bug size={12} /> Chế độ Phát triển: canvasapp giả lập trong máy, video giả, credit dev — không tốn tiền thật.
        </p>
      ) : creditKind === 'demo' ? (
        <p className="in-empty-foot faint">
          <Sparkles size={12} /> Demo cũ: video giả, credit giả lập — không tốn tiền thật.
        </p>
      ) : sano ? (
        <p className="in-empty-foot faint">
          <Cloud size={12} /> Tạo video qua máy chủ SanoVids: {sanoModeNote(sanoGatewayProvider().mode())}.
        </p>
      ) : (
        <p className="in-empty-foot faint">
          <Cloud size={12} /> Đang dùng canvasapp: video thật, mỗi lần chạy trừ credit canvasapp.
        </p>
      )}
    </div>
  )
}
