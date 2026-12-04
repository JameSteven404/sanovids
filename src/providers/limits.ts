// What the run check makes of a gateway's SettingsLimits (what /api/video-profiles says it runs now) — pure, no stores.
// Used by store/runs check() and every one-scene Run button (through core/runGate's `settingsBlock`), so they agree.
//
//   'server' + firm   → a sure refusal: the scene cannot run (settingsRunBlock), skipped by the queue, no credit spent.
//   'fallback' / older → a warning only (settingsRunWarning): the submit reads again first and decides then.
//   'none'            → nothing (not read yet: the submit reads and decides).
import { costOf } from '../core/models'
import type { CompiledPrompt, Scene, VideoSettings } from '../core/types'
import type { ProviderId, SettingsLimits } from './types'

/**
 * The pictures a scene's job sends — its images + the frames of 'transform' — as settingsRunBlock's `refs` (SANO's
 * maxRefs): the Run dialog / queue (store/runs check()) and every one-scene Run button count them alike.
 */
export const jobRefCount = (scene: Pick<Scene, 'settings' | 'firstFrame' | 'lastFrame'>, compiled: Pick<CompiledPrompt, 'images'>): number =>
  compiled.images.length + (scene.settings.mode === 'transform' ? Number(!!scene.firstFrame) + Number(!!scene.lastFrame) : 0)

/**
 * Credits a new take of `s` costs: the gateway's own price from its last read (canvasapp's pricing table, even when
 * that read is older or a guess — it is canvasapp's newest known price), else SanoVids' table. SANO prices in tokens
 * and has no fallback: NaN ("—") when it gave no price. `refs`: the pictures the job sends, when known. Every cost
 * shown before a run (cards, inspector, presets, menus, the run dialog) and the cost a take keeps come from here.
 */
export function takeCost(limits: SettingsLimits, s: VideoSettings, refs?: number): number {
  return limits.price?.(s, refs) ?? costOf(s)
}

/** A refusal text as a short reason (the run gate's reasons carry no final period). */
const bare = (text: string) => text.replace(/\.\s*$/, '')

/**
 * The gateway's sure refusal of `s` (the first reason of a firm 'server' read, without its final '.'), else null.
 * `refs`: the pictures the job sends, when the caller knows them (SettingsLimits.issues).
 */
export function settingsRunBlock(limits: SettingsLimits, s: VideoSettings, refs?: number): string | null {
  if (limits.source !== 'server' || !limits.firm) return null
  const issue = limits.issues(s, refs)[0]
  return issue ? bare(issue.reason) : null
}

/**
 * What the submit may still refuse in `s` when SanoVids is not sure (a guess or an older read): one line, else null.
 * `id` names the gateway's credits (development mode: "credit dev").
 * `refs` counts the job's pictures, just as in settingsRunBlock — stale reference limits still warn.
 */
export function settingsRunWarning(limits: SettingsLimits, s: VideoSettings, id: ProviderId = 'canvasapp', refs?: number): string | null {
  if (limits.source === 'none' || (limits.source === 'server' && limits.firm)) return null
  const issues = limits.issues(s, refs)
  if (!issues.length) return null
  const why =
    limits.source === 'fallback'
      ? 'chưa đọc được cấu hình model nên đang theo cấu hình mặc định như trang canvasapp'
      : 'theo lần đọc cấu hình model trước, SanoVids đọc lại trước khi gửi'
  return `Có thể bị từ chối khi gửi (không tốn ${limitsSite(id).credit}): ${issues.map((i) => bare(i.reason)).join('; ')} — ${why}`
}

/**
 * How the UI names the site whose limits these are — the real canvasapp, or its simulation in development mode — and
 * its credits ("credit dev" in development mode, CLAUDE.md).
 */
export function limitsSite(id: ProviderId): { short: string; full: string; credit: string } {
  if (id === 'sano-gateway') return { short: 'SanoVids', full: 'máy chủ SanoVids', credit: 'token' }
  return id === 'dev'
    ? { short: 'canvasapp giả lập', full: 'canvasapp giả lập (chế độ Phát triển)', credit: 'credit dev' }
    : { short: 'canvasapp', full: 'canvasapp.io.vn', credit: 'credit' }
}
