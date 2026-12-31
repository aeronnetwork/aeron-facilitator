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
 * A chain that is down is not an outage. An Arc RPC refusing connections is no
 * reason to stop settling USDG, so the caller gets whichever rails answered
 * and the names of the ones that did not. Deciding what to do with an empty
 * list is the caller's business.
 *
 * Nothing is cached here. A rail holds chain clients, and on Workers those
 * must not outlive the request that made them; see src/chain.ts.
 */
export async function bringUpRails(build: RailBuilder, configs: readonly AppConfig[]): Promise<Rails> {
  const settled = await Promise.allSettled(configs.map(build))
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
