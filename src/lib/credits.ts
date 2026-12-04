// Credit display helpers (pure, no stores). docs/SPEC-v2.md §9 "Demo credits vs real credits".
//
// Four kinds of credits exist and must never be confused:
//   'dev'        development mode: the balance of the SIMULATED canvasapp account (providers/dev), read from its
//                /api/me like the real one (store/credits). Fake — label it "credit dev" (DEV_CREDIT_HINT).
//   'canvasapp'  the user's real canvasapp.io.vn balance (1 credit ≈ 1.000đ), read from /api/me (store/credits).
//   'demo'       the old demo's local play money (useRuns.credits, store/runs). Only takes of the old demo provider
//                ('mock', saved before development mode) were paid with it — kept for their cost lines.
//   'sano'       SANO's 即梦 tokens (provider 'sano-gateway'): real money, priced and held by the SANO server
//                (providers/sano: /capabilities prices + balance, Take.tokens). Shown "326 500 token": a space groups
//                thousands, never '.' (Vietnamese readers take "65.300" for 65,3).
//
// ---- API ----
//   creditKindOf(providerId)                 'dev' → 'dev', 'canvasapp' → 'canvasapp', 'mock' → 'demo', 'sano-gateway'
//                                            → 'sano' (real money, never held back by the demo wallet).
//   isSimulatedCredit(kind)                  'dev' / 'demo': not real money.
//   formatCredits(n, kind, { short? })       "1.234 credit dev" | "1.234 credit demo" | "1.234 credit" | "326 500 token";
//                                            short: "1.234 cr" ("326 500 tk") for every kind (the UI adds its small mark
//                                            next to a short fake amount). null / NaN → "—" (never invent a number).
//   formatCreditNumber(n, kind?)             "1.234" (vi-VN grouping, up to 2 decimals "1.234,5"); kind 'sano': "326 500";
//                                            unknown → "—".
//   creditUnitLabel(kind, { short? })        "credit dev" | "credit demo" | "credit" | "token"; short: "cr" | "tk".
//   tokenMillions(n)                         "≈ 0,33 triệu token" (the compact form next to a token amount).
//   tokenShare(n, of)                        "3,3% số dư" (null when the balance is not a positive number).
//   tokenVnd(n, vndPerMillion)               "≈ 32.650đ" from SANO's admin price of 1 000 000 tokens; null without one.
//   tokenAmounts(v)                          SANO's { withheld?, charged? } kept only as finite amounts ≥ 0 (trust boundary).
//   formatVnd(credits)                       "1.234.000đ" (1 credit ≈ 1.000đ; meaningful for canvasapp — and its
//                                            simulation — only).
//   CREDIT_SOURCE_LABEL[kind]                "credit dev" | "credit demo" | "credit canvasapp" | "token 即梦".
//   DEV_CREDIT_HINT                          tooltip for every dev amount: "Credit giả lập của chế độ Phát triển — …".
//   DEMO_CREDIT_HINT                         tooltip for every demo amount: "Credit giả lập — không phải tiền thật".
//   CREDIT_HINT[kind]                        the tooltip of a kind (canvasapp / sano: null).
//   CREDIT_MARK[kind]                        small mark next to a short fake amount ("20 cr" + "dev" / "demo");
//                                            null for real money (canvasapp, sano).
//   DEMO_CREDITS_DEFAULT                     1000: demo balance of NEW runs data (store/runs; saved balances are kept).
//   chargedDemo(take)                        the take was paid with demo credits (so a failure/cancel refunds them).
//                                            Always false for dev / canvasapp takes.
import type { Take } from '../core/types'
import { providerOf, type ProviderId } from '../providers/types'

export type CreditKind = 'demo' | 'canvasapp' | 'dev' | 'sano'

/** Demo balance of new runs data (and what "Đặt lại credit demo" sets). */
export const DEMO_CREDITS_DEFAULT = 1000

/** 1 canvasapp credit ≈ 1.000đ (docs/canvasapp-api-notes.md). */
export const VND_PER_CREDIT = 1000

export const DEMO_CREDIT_HINT = 'Credit giả lập — không phải tiền thật'
export const DEV_CREDIT_HINT = 'Credit giả lập của chế độ Phát triển — không phải tiền thật'

export const CREDIT_HINT: Record<CreditKind, string | null> = { demo: DEMO_CREDIT_HINT, dev: DEV_CREDIT_HINT, canvasapp: null, sano: null }

export const CREDIT_SOURCE_LABEL: Record<CreditKind, string> = { demo: 'credit demo', dev: 'credit dev', canvasapp: 'credit canvasapp', sano: 'token 即梦' }

/** Small mark drawn next to a short simulated amount ("20 cr dev"), so it is never taken for real credits. */
export const CREDIT_MARK: Record<CreditKind, string | null> = { demo: 'demo', dev: 'dev', canvasapp: null, sano: null }

export const creditKindOf = (provider: ProviderId): CreditKind =>
  provider === 'canvasapp' ? 'canvasapp' : provider === 'sano-gateway' ? 'sano' : provider === 'dev' ? 'dev' : 'demo'

/** Not real money: development-mode or old-demo credits. */
export const isSimulatedCredit = (kind: CreditKind): boolean => kind === 'dev' || kind === 'demo'

export interface CreditFormatOptions {
  /** Compact form for tight spots (scene cards, chips): "20 cr". */
  short?: boolean
}

const UNKNOWN = '—'

const known = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n)

/** What groups the thousands of a token amount: a no-break space ("326 500"), never '.' (owner's rule). */
const TOKEN_GROUP = '\u00a0'

/**
 * Number in Vietnamese notation: "." groups thousands, "," before decimals (at most 2, trailing zeros dropped); kind
 * 'sano' (tokens): a space groups thousands instead ("326 500"). Done by hand rather than with Intl so the output is the
 * same in every browser / Electron / test runtime.
 */
export function formatCreditNumber(n: number | null | undefined, kind?: CreditKind): string {
  if (!known(n)) return UNKNOWN
  const rounded = Math.round(Math.abs(n) * 100) / 100
  const [int, frac = ''] = rounded.toFixed(2).split('.')
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, kind === 'sano' ? TOKEN_GROUP : '.')
  const decimals = frac.replace(/0+$/, '')
  return (n < 0 && rounded !== 0 ? '-' : '') + grouped + (decimals ? ',' + decimals : '')
}

export function creditUnitLabel(kind: CreditKind, opts: CreditFormatOptions = {}): string {
  if (opts.short) return kind === 'sano' ? 'tk' : 'cr'
  return kind === 'demo' ? 'credit demo' : kind === 'dev' ? 'credit dev' : kind === 'sano' ? 'token' : 'credit'
}

/** "20 credit dev" | "20 credit demo" | "20 credit" | "326 500 token" | short "20 cr". Unknown amount → "—". */
export function formatCredits(n: number | null | undefined, kind: CreditKind, opts: CreditFormatOptions = {}): string {
  if (!known(n)) return UNKNOWN
  return `${formatCreditNumber(n, kind)} ${creditUnitLabel(kind, opts)}`
}

/** A token amount in millions, next to the exact one: "≈ 0,33 triệu token" ("< 0,01 triệu token" when smaller). */
export function tokenMillions(n: number | null | undefined): string {
  if (!known(n)) return UNKNOWN
  const m = n / 1e6
  return m > 0 && Math.round(m * 100) === 0 ? '< 0,01 triệu token' : `≈ ${formatCreditNumber(m, 'sano')} triệu token`
}

/** The share of the balance a token amount is: "3,3% số dư" (one decimal); null when the balance is not > 0. */
export function tokenShare(n: number | null | undefined, balance: number | null | undefined): string | null {
  if (!known(n) || !known(balance) || balance <= 0) return null
  const pct = Math.round((n / balance) * 1000) / 10
  return `${pct === 0 && n > 0 ? '< 0,1' : formatCreditNumber(pct, 'sano')}% số dư`
}

/** A token amount in đồng from SANO's admin price of 1 000 000 tokens: "≈ 32.650đ"; null without that price. */
export function tokenVnd(n: number | null | undefined, vndPerMillion: number | null | undefined): string | null {
  if (!known(n) || !known(vndPerMillion) || vndPerMillion <= 0) return null
  return `≈ ${formatCreditNumber(Math.round((n * vndPerMillion) / 1e6))}đ`
}

/** SANO's { withheld?, charged? } token amounts, keeping only finite amounts ≥ 0; undefined when none is left. */
export function tokenAmounts(v: unknown): { withheld?: number; charged?: number } | undefined {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const out: { withheld?: number; charged?: number } = {}
  for (const k of ['withheld', 'charged'] as const) {
    const n = r[k]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[k] = n
  }
  return out.withheld === undefined && out.charged === undefined ? undefined : out
}

/** Approximate value in đồng: "1.234.000đ". Unknown → "—". */
export function formatVnd(credits: number | null | undefined): string {
  if (!known(credits)) return UNKNOWN
  return `${formatCreditNumber(Math.round(credits * VND_PER_CREDIT))}đ`
}

/** Paid with demo credits (refunded on failure / cancel). Old takes without the field: yes. dev / canvasapp: never. */
export function chargedDemo(t: Pick<Take, 'provider' | 'charged'>): boolean {
  return providerOf(t) === 'mock' && t.charged !== false
}
