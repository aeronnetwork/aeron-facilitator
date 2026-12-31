import type { AppConfig } from './config.js'
import type { NetworkDeps } from './routes.js'

export type RailBuilder = (cfg: AppConfig) => Promise<NetworkDeps>

export type RailFailure = { readonly networkKey: string; readonly reason: string }

export type Rails = {
  /** The rails that came up, in the order their configs were given. */
  readonly networks: readonly NetworkDeps[]
  readonly failures: readonly RailFailure[]
}

/**
 * Bring up the rails a deployment serves, independently of one another.
 *
 * Two things this has to get right. A rail is expensive to build — a preset
 * without a pinned EIP-712 domain costs four RPC calls, and a Worker pays
 * them again on every cold isolate — so a built rail is cached and shared,
 * and a failed one is not: the next request retries it.
 *
 * And a chain that is down is not an outage. An Arc RPC refusing connections
 * is no reason to stop settling USDG, so the caller gets whichever rails
 * answered and the names of the ones that did not. Deciding what to do with
 * an empty list is the caller's business, not this registry's.
 */
export function createRailRegistry(build: RailBuilder): (configs: readonly AppConfig[]) => Promise<Rails> {
  const cached = new Map<string, Promise<NetworkDeps>>()

  const rail = (cfg: AppConfig): Promise<NetworkDeps> => {
    const existing = cached.get(cfg.networkKey)
    if (existing) return existing
    const building = build(cfg).catch((err: unknown) => {
      cached.delete(cfg.networkKey)
      throw err
    })
    cached.set(cfg.networkKey, building)
    return building
  }

  return async function rails(configs: readonly AppConfig[]): Promise<Rails> {
    const settled = await Promise.allSettled(configs.map(rail))
    const networks: NetworkDeps[] = []
    const failures: RailFailure[] = []
    for (const [i, result] of settled.entries()) {
      if (result.status === 'fulfilled') {
        networks.push(result.value)
        continue
      }
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
      failures.push({ networkKey: configs[i]!.networkKey, reason })
    }
    return { networks, failures }
  }
}
