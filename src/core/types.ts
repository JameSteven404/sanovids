// Domain model for "SanoVids" (schema v2).
// The project (assets, presets, scenes, positions) is undoable.
// Runs (takes + jobs) live in a separate store and are NOT part of undo history.
//
// v2: the prompt is exactly what the user writes. Media references are numbered tokens:
//   @image_N — N-th reference image of the scene (scene.refs order, each image of an asset gets its own number)
// Tokens are renumbered automatically when references are reordered/removed (see core/compile.ts remapTokens).
// Reference videos (@video_N) were retired in 0.6.0: old links are kept inert (Scene.legacyVideoRefs,
// Take.legacyVideoRefsSnapshot — never read except by the open-project notice, src/videoRetired.ts), and @video text
// left in a prompt stays verbatim but blocks the run (core/compile retiredVideoTokens). Never reuse `videoRefs`,
// `legacyVideoRefs`, `@video_N` or the `vref` wire kind with another meaning.

export type ModelId = 'seedance_2_5' | 'minimax_h3' | 'jimeng_2_5' | 'jimeng_2_5_flash' | 'jimeng_2_0' | 'jimeng_2_0_fast' | 'jimeng_2_0_mini'
export type Mode = 't2v' | 'i2v' | 'transform'
export type AssetKind = 'character' | 'location' | 'prop' | 'style'
export type EdgeMode = 'hidden' | 'selected' | 'all'
export type ViewMode = 'canvas' | 'table' | 'storyboard'

export interface XY {
  x: number
  y: number
}

/** Canvas node size set by the user (resize handle). Missing/null = default size. */
export interface Size {
  w: number
  h: number
}

/** A reusable reference: a character, a location, a prop... One asset can hold several images. */
export interface Asset {
  id: string
  kind: AssetKind
  name: string
  /** Short tag without "@", unique per project (search + legacy @Tag mentions). */
  tag: string
  description: string
  /** Keys into the media store (IndexedDB). First image is the primary one. */
  imageIds: string[]
  color: string
  /** Shown as a node on the canvas when set. Assets always exist in the library regardless. */
  position: XY | null
  /** Canvas node size (null/undefined = default). */
  size?: Size | null
}

export interface VideoSettings {
  model: ModelId
  mode: Mode
  duration: number
  resolution: string
  ratio: string
}

/**
 * The `settings` object of a scene / preset exactly as a newer SanoVids build saved it, for a model this build does
 * not know (see Scene.foreignModel). Flat JSON: primitive values only (migrate keeps at most 32 keys / 2 KB).
 */
export type ForeignSettings = Record<string, string | number | boolean>

export interface Preset extends VideoSettings {
  id: string
  name: string
  /** Model id of a newer build this build does not know (see Scene.foreignModel); applyPreset copies it to scenes. */
  foreignModel?: string
  /** The preset's original settings as the newer build saved them (see Scene.foreignSettings). */
  foreignSettings?: ForeignSettings
}

export interface Scene {
  id: string
  /** Display order, 1-based. S01, S02... Kept dense by the store. */
  order: number
  title: string
  /** The prompt exactly as it will be sent, with @image_N tokens (old @video_N text is kept but blocks the run). */
  prompt: string
  /** Ordered asset ids used as reference images. Order decides @image_N numbering. */
  refs: string[]
  /**
   * @deprecated Always [] — reference videos were retired (0.6.0). Kept in the type and in saved files (a 0.5.0 build
   * reads [] = no reference video) and so that code written before the retirement still compiles; nothing reads or
   * writes take ids here any more (migrateProject moves old ones to `legacyVideoRefs`).
   */
  videoRefs: string[]
  /**
   * Take ids this scene used as @video_N before reference videos were retired, kept inert (could be turned back on
   * later with the same meaning). Only the open-project notice reads it (src/videoRetired.ts); never copied to a new
   * scene, dropped on duplicate / import (the takes do not travel). Missing = none.
   */
  legacyVideoRefs?: string[]
  /** Preset the settings came from (informational; settings are copied, not linked). */
  presetId: string | null
  settings: VideoSettings
  /** H3 transform frames: asset ids for first and last frame. */
  firstFrame: string | null
  lastFrame: string | null
  color: string | null
  position: XY
  /** Canvas card size (null/undefined = default). */
  size?: Size | null
  note: string
  /**
   * Model id saved by a newer SanoVids build that this build does not know (e.g. a later provider's model). Migrate
   * keeps it instead of silently turning the scene into Seedance 2.5: `settings` still holds valid stand-in values
   * (normalizeSettings) so every reader keeps working, but the scene must not run until the user picks a model
   * (`updateSettings` with `model` drops both foreign fields; `applyPreset` copies the preset's). New scenes made from
   * this one (next scene, scene from a take, duplicate) keep both fields. A later build that knows the model restores
   * `settings` from `foreignSettings` and drops both.
   */
  foreignModel?: string
  /** The scene's original `settings` as the newer build saved them (the stand-in `settings` would lose them on save). */
  foreignSettings?: ForeignSettings
}

export interface ProjectSettings {
  /** Rewrite @image_N tokens when references are reordered or removed (@video text is never rewritten). */
  autoRenumber: boolean
}

/**
 * A folder on the user's computer shown as a "Thư mục" node on the canvas. Wires into it copy finished videos there:
 *   take  → folder ('save')     that video (+ its prompt .txt) is copied when wired, or as soon as it finishes;
 *   scene → folder ('autosave') every take of that scene that finishes from then on is copied there.
 * Files are never overwritten (" (2)" is added). The wires are project data (undoable); the files are not.
 */
export interface SaveFolder {
  id: string
  /** Shown on the node: the folder's own name. */
  name: string
  /**
   * Desktop app: absolute path of the folder. The main process only writes to folders the user picked on this
   * computer, so a path from another machine (imported project) asks to "Chọn lại thư mục". Web: null — the browser
   * keeps a folder handle per folder id (lib/saveFolders.ts), never a path.
   */
  path: string | null
  position: XY
  /** Canvas node size (null/undefined = default). */
  size?: Size | null
  /** What a wire into the folder does. Only 'copy' for now (the video stays in SanoVids too). */
  mode: 'copy'
  /** Scenes wired in ('autosave'): each of their takes that completes from then on is saved here. */
  autoScenes?: string[]
  /** Takes wired in ('save'): copied when wired, or when they finish. */
  takes?: string[]
}

export interface Project {
  id: string
  name: string
  /**
   * 2 for every project this build makes. A newer build's number (3…) is kept as it was saved (migrateProject reads such
   * a file as v2): written back as 2, a build that relies on the number would migrate its v3 data a second time.
   */
  schemaVersion: number
  createdAt: number
  updatedAt: number
  assets: Asset[]
  presets: Preset[]
  /** Factory name migration applied (>= 2); retain higher versions and subsequent user renames. */
  presetNames?: number
  scenes: Scene[]
  settings: ProjectSettings
  /** "Thư mục" nodes (missing in projects made before folders existed = none). */
  folders?: SaveFolder[]
}

export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'

/** One generation attempt of a scene. Shown as a Take (video) node on the canvas. */
export interface Take {
  id: string
  sceneId: string
  /** 1-based number within the scene: T1, T2... */
  number: number
  status: JobStatus
  progress: number
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  /** Exact compiled prompt that was sent. */
  promptSnapshot: string
  /** Scene prompt at the time of the run, for "restore prompt". */
  rawPromptSnapshot: string
  refsSnapshot: string[]
  /** @deprecated Always [] — reference videos were retired (0.6.0); old ones are in `legacyVideoRefsSnapshot`. */
  videoRefsSnapshot: string[]
  /** Reference videos the take was queued with before the retirement (inert, see Scene.legacyVideoRefs). */
  legacyVideoRefsSnapshot?: string[]
  settings: VideoSettings
  cost: number
  starred: boolean
  /** Media-store key of the poster frame. */
  posterId: string | null
  /** Media-store key of the (demo) video. */
  videoId: string | null
  error: string | null
  /** Canvas position once the user dragged the node; null = auto (to the right of its scene). */
  position: XY | null
  /** Canvas node size (null/undefined = default). */
  size?: Size | null
  /**
   * File name the user gave the video, without extension (sanitized, see core/fileNames cleanTakeFileName). Every save
   * uses it (download, zip, auto-download, folder nodes). Missing = the default "S01_T1 - <scene title>".
   */
  fileName?: string
  // ---- provider fields (optional: takes saved before providers existed have none; migrateTake fills them) ----
  /** Video provider that runs this take. Missing = 'mock' (the old demo). */
  provider?: TakeProvider
  /** Job id at the provider once submitted — lets the engine resume polling after a reload. Null = not submitted. */
  remoteId?: string | null
  /**
   * A remote submit whose outcome is unknown (answer lost: maybe created and billed at the provider). Kept through
   * retries and cancel until a job id is stored; such a take is only re-sent as itself (same key), never as a new take.
   */
  submitUnknown?: boolean
  /** Its job came back with SANO's mode 'simulator': a sample clip, nothing billed (providers/sano). */
  simulated?: boolean
  /**
   * Queued while SANO said it runs its simulator (the Run dialog: no fee): sent only while SANO still says so — never
   * billed behind that promise (providers/sano SANO_NOW_LIVE).
   */
  expectSimulated?: boolean
  /**
   * SANO's 即梦 wallet for this job, in whole tokens (providers/sano): `withheld` once SANO took the job, `charged` once
   * it ended (the final amount; 0 = nothing taken). Missing = SANO said nothing (no wallet: simulator, Ark).
   */
  tokens?: { withheld?: number; charged?: number }
  /**
   * `cost` is SANO's 即梦 token price (store/runs sets it on 'sano-gateway' takes since SANO priced in tokens). Missing
   * on such a take: an older build saved a SanoVids credit estimate there — never shown as tokens.
   */
  costInTokens?: true
  /**
   * The provider account (VideoProvider.account: SANO's token sub as a key) its job was sent or looked up under: SANO
   * jobs are per account, so under another one the take waits (store/runs cannotRunHere), never failed or sent again.
   */
  account?: string
  /** Enqueue-time identity is not verified yet: persisted so another tab cannot submit the cached account. */
  accountBindingPending?: true
  /** Cost was taken from the local (demo) credit counter → refunded on failure/cancel. Missing = true. */
  charged?: boolean
  /**
   * H3 transform frames at enqueue time: "assetId:imageId" (the exact picture sent), or a bare asset id for takes of
   * older versions. Missing = read from the scene when submitting.
   */
  framesSnapshot?: { first: string | null; last: string | null }
  /**
   * Image keys (`assetId:imageId`, see core/compile imageKey) of the scene's references at enqueue time, in
   * @image_N order — the full list, before the model's image cap. Lets "restore prompt" renumber exactly.
   */
  imageKeysSnapshot?: string[]
  /**
   * Provider id saved by a newer SanoVids build that this build does not know (migrate then gives the take
   * provider 'mock' and charged false: it was never paid here, nothing is refunded). Missing = a known provider.
   */
  foreignProvider?: string
  /**
   * Model id (settings.model, kept as it was saved) of a newer SanoVids build that this build does not know, on a take
   * of any provider — e.g. a later canvasapp model: such a take is never sent, polled or looked up here (it may be
   * running, and paid, in that build); a queued / running one is parked like a foreignProvider take. A build that
   * knows the model gives the status back (migrateTake). Missing = a known model.
   */
  foreignModel?: string
  /**
   * Status such a take (foreignProvider / foreignModel) had in the newer build while it was still running
   * ('queued' / 'processing'): migrate parks it as 'failed' here (the engine, the queue counters, "Dọn job lỗi" and
   * "Cập nhật khi xong" skip it) and keeps its remoteId; a build that knows the provider / model gives the status back.
   */
  foreignStatus?: JobStatus
  /** The take's settings as the newer build saved them (foreignProvider / foreignModel takes; flat, primitives only). */
  foreignSettings?: ForeignSettings
  /** `charged` as the newer build saved it (a foreignProvider take gets charged false here). Missing = it had none. */
  foreignCharged?: boolean
  /** `error` as the newer build saved it, when parking replaced it with the "bản mới hơn" text. */
  foreignError?: string
  /**
   * The take was IMPORTED ("Nhập job"): its job was created on canvasapp's own page (the user pressed "Tạo video" on a
   * node of the "SanoVids bridge" session), not by SanoVids. It is born `processing` with `remoteId` set, so the queue
   * only polls and downloads it — it is never submitted, and "Chạy lại" makes a NEW take (cost dialog). The job list
   * does not say everything a take records: `unknown` fields hold placeholders (shown "?", never restored, cost "—");
   * `inferred` ones come from the bridge node (canvas or SanoVids' own entry) whose prompt matched the job's — likely,
   * not sure (shown "≈", never restored as settings but the mode restored references need: components/runs/
   * importedTake.restorePlan). See providers/canvasapp/siteJobs.ts.
   */
  imported?: TakeImport
}

/** Settings / data of an imported take that canvasapp's job list does not tell for sure. */
export type ImportedField = 'mode' | 'resolution' | 'duration' | 'ratio' | 'prompt' | 'refs'

export interface TakeImport {
  /** When SanoVids imported it (local time). */
  at: number
  /** canvasapp's job_name, when it had one (≤ 200 chars). */
  jobName: string | null
  /** Not known at all: the take holds a placeholder value. */
  unknown: ImportedField[]
  /** Taken from the bridge node: likely, not sure. Never in `unknown` too. */
  inferred: ImportedField[]
}

/**
 * Provider that runs a take (same ids as providers/types ProviderId):
 *   'dev'        development mode — an in-app simulation of canvasapp.io.vn (no network, fake credits);
 *   'canvasapp'  the real canvasapp.io.vn gateway (desktop only, real credits);
 *   'mock'       the old demo provider ("Demo cũ"): only takes saved before development mode existed;
 *   'sano-gateway' the SANO server, for the web build running inside the SANO app (providers/sano).
 */
export type TakeProvider = 'mock' | 'canvasapp' | 'dev' | 'sano-gateway'

export interface CompiledImage {
  /** 1-based N in @image_N */
  n: number
  assetId: string
  imageId: string
}

export interface CompiledPrompt {
  text: string
  images: CompiledImage[]
  /** Assets in reference order (only those that send at least one image). */
  assetIds: string[]
  charCount: number
  limit: number
  /** Problems that likely produce a wrong video. */
  warnings: string[]
  /** Low-priority hints (e.g. a connected image never mentioned in the prompt). */
  notes: string[]
  /**
   * Tokens of the compiled prompt that have NO media behind them in this request (beyond the images actually sent, in
   * a mode that sends none, unbound "@image_?N" placeholders, and every retired @video token). A take with any of
   * these must not run.
   */
  unsentTokens: string[]
  /**
   * Retired @video tokens of the compiled prompt as written ("@video_1", "@Video 2", "@video_?3(S01·T1)"), in order,
   * without duplicates (core/compile retiredVideoTokens). Also in `unsentTokens`; core/runRules names them first.
   */
  retiredTokens: string[]
}
