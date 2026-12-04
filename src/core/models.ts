import type { ModelId, Mode, VideoSettings } from './types'

export interface ModelSpec {
  id: ModelId
  name: string
  short: string
  modes: Mode[]
  durations: number[]
  resolutions: string[]
  ratios: string[]
  maxRefImages: number
  promptLimit: (mode: Mode) => number
  /**
   * credits[resolution][duration] per video, 1 credit ≈ 1.000đ — the same table as canvasapp. The demo provider
   * charges it to the local demo wallet (useRuns.credits); on canvasapp it is the estimate of what the user's real
   * account will be billed. Display amounts with lib/credits formatCredits(n, kind), never as a bare number.
   */
  pricing: Record<string, Record<number, number>>
  color: string
}

export const MODELS: Record<ModelId, ModelSpec> = {
  seedance_2_5: {
    id: 'seedance_2_5',
    name: 'Seedance 2.5',
    short: 'SD 2.5',
    modes: ['t2v'],
    durations: [5, 10, 15, 30],
    resolutions: ['480p', '720p', '1080p'],
    ratios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxRefImages: 30,
    promptLimit: () => 20000,
    pricing: {
      '480p': { 5: 5, 10: 8, 15: 12, 30: 25 }, // canvasapp 2026-10-27: Seedance 2.5 chỉ còn 480p
      '720p': { 5: 5, 10: 10, 15: 15, 30: 20 },
      '1080p': { 5: 10, 10: 15, 15: 20, 30: 25 },
    },
    color: '#e8894a',
  },
  minimax_h3: {
    id: 'minimax_h3',
    name: 'MiniMax-H3',
    short: 'H3',
    modes: ['t2v', 'i2v', 'transform'],
    durations: [5, 10, 15],
    resolutions: ['768p', '2k'],
    ratios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxRefImages: 9,
    promptLimit: (mode) => (mode === 'transform' ? 20000 : 7000),
    pricing: {
      '768p': { 5: 4, 10: 6, 15: 8 },
      '2k': { 5: 6, 10: 8, 15: 10 },
    },
    color: '#7c9cff',
  },
  // 即梦 (Jimeng) = Seedance sold in mainland China: only through SANO's gateway, which prices them in tokens
  // (/capabilities prices) — no SanoVids table (pricing {}). Text → Video only: they send no reference images.
  jimeng_2_5: jimeng('jimeng_2_5', 'Seedance 2.5 (即梦)', '即梦 2.5', ['480p', '720p', '1080p', '4k'], [5, 10, 15, 30], 30),
  jimeng_2_5_flash: jimeng('jimeng_2_5_flash', 'Seedance 2.5 Flash (即梦)', '即梦 2.5F', ['480p', '720p'], [5, 10, 15, 30], 10),
  jimeng_2_0: jimeng('jimeng_2_0', 'Seedance 2.0 (即梦)', '即梦 2.0', ['480p', '720p', '1080p', '4k'], [5, 10, 15], 9),
  jimeng_2_0_fast: jimeng('jimeng_2_0_fast', 'Seedance 2.0 Fast (即梦)', '即梦 2.0F', ['480p', '720p'], [5, 10, 15], 9),
  jimeng_2_0_mini: jimeng('jimeng_2_0_mini', 'Seedance 2.0 Mini (即梦)', '即梦 2.0M', ['480p', '720p'], [5, 10, 15], 9),
}

function jimeng(id: ModelId, name: string, short: string, resolutions: string[], durations: number[], maxRefImages: number): ModelSpec {
  const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
  return { id, name, short, modes: ['t2v'], durations, resolutions, ratios, maxRefImages, promptLimit: () => 20000, pricing: {}, color: '#3fb6a8' }
}

/**
 * Mode names as shown for Seedance (its t2v sends reference images). Kept for compatibility: prefer
 * `modeLabel(mode, model)`, which is right for every model.
 */
export const MODE_LABEL: Record<Mode, string> = {
  t2v: 'Text → Video (+ảnh)',
  i2v: 'Ảnh → Video',
  transform: 'Khung đầu → cuối',
}

/**
 * Name of a mode for a model: "(+ảnh)" only where that model + mode really sends reference images (MiniMax-H3's
 * Text → Video sends none). Without a model (several models at once) the plain name.
 */
export function modeLabel(mode: Mode, model?: ModelId): string {
  const label = MODE_LABEL[mode] ?? String(mode)
  const sendsImages = !!model && usesRefs({ model, mode, duration: 0, resolution: '', ratio: '' })
  return sendsImages ? label : label.replace(/\s*\(\+ảnh\)$/, '')
}

/**
 * A model this build knows: an own key of MODELS (never an inherited name such as "constructor" or "toString", which a
 * file of a newer build or from elsewhere may hold). Anything else is a newer build's model (see Scene.foreignModel).
 */
export function isModelId(v: unknown): v is ModelId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(MODELS, v)
}

/** Badge of a scene / preset on a model of a newer SanoVids build (Scene.foreignModel): "veo_3_1 · bản mới hơn". */
export const foreignModelBadge = (model: string): string => `${model} · bản mới hơn`
/** The model picker's stand-in entry for that model while it is selected: "veo_3_1 (bản mới hơn)". */
export const foreignModelOption = (model: string): string => `${model} (bản mới hơn)`

export function costOf(s: VideoSettings): number {
  const spec = isModelId(s.model) ? MODELS[s.model] : undefined
  return spec?.pricing[s.resolution]?.[s.duration] ?? 0
}

/** Clamp settings so they are valid for the chosen model (an unknown model becomes Seedance 2.5). */
export function normalizeSettings(s: Partial<VideoSettings> & { model?: ModelId }): VideoSettings {
  const model: ModelId = isModelId(s.model) ? s.model : 'seedance_2_5'
  const spec = MODELS[model]
  const mode = s.mode && spec.modes.includes(s.mode) ? s.mode : spec.modes[0]
  const duration = s.duration && spec.durations.includes(s.duration) ? s.duration : spec.durations.includes(15) ? 15 : spec.durations[0]
  const resolution = s.resolution && spec.resolutions.includes(s.resolution) ? s.resolution : spec.resolutions[0]
  const ratio = s.ratio && spec.ratios.includes(s.ratio) ? s.ratio : '16:9'
  return { model, mode, duration, resolution, ratio }
}

/** "15s · 480P · 16:9". Tolerates settings of another build missing a field (a take of a newer build's route). */
export function settingsLabel(s: VideoSettings): string {
  const duration = typeof s?.duration === 'number' && Number.isFinite(s.duration) ? `${s.duration}s` : '?s'
  return `${duration} · ${String(s?.resolution ?? '').toUpperCase()} · ${s?.ratio ?? ''}`
}

/** Whether this mode sends reference images. */
export function usesRefs(s: VideoSettings): boolean {
  // Every 即梦 model is Seedance too: its Text → Video sends the scene's reference images (SANO hands them to 即梦).
  return s.model === 'seedance_2_5' || s.model.startsWith('jimeng_') || s.mode === 'i2v'
}
