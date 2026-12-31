import { resolveTokenDomain } from './boot.js'
import { createClients } from './chain.js'
import { loadConfigs, type AppConfig } from './config.js'
import { createRailRegistry } from './rails.js'
import { handle, type AppDeps, type NetworkDeps } from './routes.js'
import pageHtml from './page/index.html'
import { ASSETS } from './assets.js'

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
 * Chain setup can cost RPC round trips (token sanity check, EIP-712 domain
 * resolution) when a preset does not pin the domain, so a rail is built once
 * per isolate and shared by every request that isolate serves. The registry
 * keeps that cache and brings the rails up independently; see src/rails.ts.
 */
async function buildNetwork(cfg: AppConfig): Promise<NetworkDeps> {
  const { publicClient, walletClient, relayer } = createClients(cfg)
  const domain = await resolveTokenDomain(publicClient, cfg)
  return { cfg, publicClient, walletClient, domain, relayerAddress: relayer?.address ?? null }
}

const rails = createRailRegistry(buildNetwork)

/**
 * One rail failing to come up must not take the others down with it: an Arc
 * RPC that is refusing connections is not a reason to stop settling USDG. So
 * the service runs on whichever rails answered — /supported then lists only
 * those, which is the honest answer. Every rail failing is an outage, and
 * says so.
 */
async function deps(env: Env): Promise<AppDeps> {
  const { networks, failures } = await rails(loadConfigs(env as unknown as NodeJS.ProcessEnv))
  for (const { networkKey, reason } of failures) {
    console.error(`facilitator rail ${networkKey} unavailable:`, reason)
  }
  if (networks.length === 0) throw new Error('no network could be brought up')
  return { networks, pageHtml, assets: ASSETS }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
