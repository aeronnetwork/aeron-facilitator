/** True when the caller is still within its limit. */
export type Limiter = (key: string) => Promise<boolean>

/** A Workers rate limiting binding. */
export type RateLimitBinding = { limit(options: { key: string }): Promise<{ success: boolean }> }

/**
 * A first, approximate filter by caller. What bounds the gas is settle-caps.ts.
 *
 * /verify is held tighter than /settle on purpose. A seller verifies, does the
 * work, then settles, so a refusal has to come at the first step: one at the
 * second would leave the seller unpaid for work already delivered. The numbers
 * are in wrangler.jsonc.
 */
export type Limits = {
  readonly verifyCaller: Limiter
  readonly settleCaller: Limiter
}

/** The limiter protects the gas budget; losing it is no reason to stop paying. */
export function limiter(binding: RateLimitBinding): Limiter {
  return async (key) => {
    try {
      return (await binding.limit({ key })).success
    } catch (err) {
      console.error('rate limiter unavailable:', err instanceof Error ? err.message : err)
      return true
    }
  }
}

/** Requests from Workers in other zones all arrive from this one address. */
const WORKERS_ADDRESS = '2a06:98c0:3600::103'

/** One IPv6 customer usually holds a whole /64, so that is what is counted. */
function ipv6Network(ip: string): string {
  const [head = '', tail] = ip.toLowerCase().split('::')
  const left = head.split(':').filter(Boolean)
  const right = (tail ?? '').split(':').filter(Boolean)
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length)
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right]
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/** Who is calling: an address, or the zone when the caller is a Worker. */
export function callerKey(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  // Only Cloudflare can send from this address, so only here is cf-worker true.
  if (ip === WORKERS_ADDRESS) return `worker:${request.headers.get('cf-worker') ?? 'unknown'}`
  return ip.includes(':') ? ipv6Network(ip) : ip
}
