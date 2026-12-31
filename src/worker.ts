import { resolveTokenDomain } from './boot.js'
import { createClients } from './chain.js'
import type { Eip712Domain } from './eip3009.js'
import { loadConfigs, type AppConfig } from './config.js'
import { limiter, type Limits, type RateLimitBinding } from './limits.js'
import { bringUpRails } from './rails.js'
import { createBroadcaster, type RelayerNamespace } from './relayer.js'
import { handle, type AppDeps, type NetworkDeps } from './routes.js'
import pageHtml from './page/index.html'
import { ASSETS } from './assets.js'

export { RelayerQueueObject } from './relayer.js'

/** What wrangler.jsonc binds, beside the plain vars and secrets of Env. */
export type Bindings = {
  readonly RELAYER_QUEUE: RelayerNamespace
  readonly VERIFY_CALLER_LIMIT: RateLimitBinding
  readonly SETTLE_CALLER_LIMIT: RateLimitBinding
  readonly VERIFY_PAYER_LIMIT: RateLimitBinding
  readonly SETTLE_PAYER_LIMIT: RateLimitBinding
}

export type Env = {
  /** A comma-separated list of presets, served side by side from one origin. */
  readonly NETWORKS?: string
  /** A single preset. Still honoured; NETWORKS wins when both are set. */
  readonly NETWORK?: string
  readonly RPC_URL?: string
  readonly RPC_URL_PRIMARY?: string
  readonly CHAIN_ID?: string
  readonly CHAIN_NAME?: string
  readonly ASSET_ADDRESS?: string
  /** Deprecated alias for ASSET_ADDRESS. */
  readonly USDG_ADDRESS?: string
  readonly ASSET_SYMBOL?: string
  readonly ASSET_DECIMALS?: string
  readonly MIN_MAX_FEE_GWEI?: string
  readonly PRIORITY_FEE_GWEI?: string
  readonly RELAYER_PRIVATE_KEY?: string
  readonly TOKEN_NAME?: string
  readonly TOKEN_VERSION?: string
  /**
   * With several networks each of the above may be scoped to one of them —
   * ARC_MAINNET_RPC_URL_PRIMARY, XLAYER_TOKEN_NAME. See src/config.ts.
   */
  readonly [scoped: string]: string | undefined
}

/**
 * Discovering a token's EIP-712 domain costs RPC calls, so the answer is kept
 * for the isolate. Only the answer: it is plain data. Clients, and anything
 * else that holds a pending promise, belong to one request, because the
 * Workers runtime cancels a request that waits on another one's I/O.
 */
const domains = new Map<string, Eip712Domain>()

const limitsFor = (env: Bindings): Limits => ({
  verifyCaller: limiter(env.VERIFY_CALLER_LIMIT),
  settleCaller: limiter(env.SETTLE_CALLER_LIMIT),
  verifyPayer: limiter(env.VERIFY_PAYER_LIMIT),
  settlePayer: limiter(env.SETTLE_PAYER_LIMIT),
})

async function buildNetwork(cfg: AppConfig, queue: RelayerNamespace): Promise<NetworkDeps> {
  const { publicClient, relayer } = createClients(cfg)
  const key = `${cfg.networkKey}:${cfg.ASSET_ADDRESS}`
  const domain = domains.get(key) ?? (await resolveTokenDomain(publicClient, cfg))
  domains.set(key, domain)
  const broadcast = relayer ? createBroadcaster(queue, cfg, relayer.address) : null
  return { cfg, publicClient, broadcast, domain, relayerAddress: relayer?.address ?? null }
}

/**
 * One rail failing to come up must not take the others down with it: an Arc
 * RPC that is refusing connections is not a reason to stop settling USDG. So
 * the service runs on whichever rails answered — /supported then lists only
 * those, which is the honest answer. Every rail failing is an outage, and
 * says so.
 */
async function deps(env: Env & Bindings): Promise<AppDeps> {
  const { networks, failures } = await bringUpRails(
    (cfg) => buildNetwork(cfg, env.RELAYER_QUEUE),
    loadConfigs(env as unknown as NodeJS.ProcessEnv),
  )
  for (const { networkKey, reason } of failures) {
    console.error(`facilitator rail ${networkKey} unavailable:`, reason)
  }
  if (networks.length === 0) throw new Error('no network could be brought up')
  return { networks, pageHtml, assets: ASSETS, limits: limitsFor(env) }
}

export default {
  async fetch(request: Request, env: Env & Bindings): Promise<Response> {
    try {
      return await handle(request, await deps(env))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('facilitator request failed:', message)
      return new Response(JSON.stringify({ error: 'facilitator unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
  },
}
