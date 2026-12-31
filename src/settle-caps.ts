/**
 * Hard caps on what the relayer pays gas for.
 *
 * The rate limits in limits.ts are approximate: each Cloudflare machine counts
 * for itself, and parallel requests get past them. Every settlement passes
 * through one queue, so a count kept there is exact.
 */
export type Caps = { readonly payerPerMinute: number; readonly totalPerHour: number }

/** An hour at the cap spends about 0.006 OKB at 0.02 gwei. */
export const DEFAULT_CAPS: Caps = { payerPerMinute: 120, totalPerHour: 3000 }

export type Count = { readonly windowStart: number; readonly used: number }

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS

/**
 * New work is admitted only up to this share of a cap. The rest is for sellers
 * that verified, did the work, and have yet to settle.
 */
const ADMIT_PAYER = 0.5
const ADMIT_TOTAL = 0.9

const windowOf = (now: number, length: number): number => Math.floor(now / length) * length

export function usedNow(count: Count | undefined, now: number, length: number): number {
  return count && count.windowStart === windowOf(now, length) ? count.used : 0
}

export function countOne(count: Count | undefined, now: number, length: number): Count {
  return { windowStart: windowOf(now, length), used: usedNow(count, now, length) + 1 }
}

export type Usage = { readonly payer: number; readonly total: number }

/** Why this settlement may not be sent, or null when it may. */
export function overCap(usage: Usage, caps: Caps): string | null {
  if (usage.payer >= caps.payerPerMinute) return 'this payer is over its settlement limit; nothing was sent, try again in a minute'
  if (usage.total >= caps.totalPerHour) return 'the relayer is over its hourly settlement limit; nothing was sent, try again later'
  return null
}

export const admitsNewWork = (usage: Usage, caps: Caps): boolean =>
  usage.payer < caps.payerPerMinute * ADMIT_PAYER && usage.total < caps.totalPerHour * ADMIT_TOTAL
