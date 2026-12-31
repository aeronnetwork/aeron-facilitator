import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  http,
  type PublicClient,
  type WalletClient,
  type Account,
  type Chain,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AppConfig } from './config.js'

/**
 * The public RPC rate-limits per IP, and a Worker leaves through Cloudflare's
 * shared egress, where roughly a third of plain requests come back 429. Two
 * defences: `batch` folds the calls a single verify makes into one request,
 * and the longer backoff rides out a limit that resets on a window rather
 * than instantly. viem retries 429 on its own; it just gives up too early.
 */
const PUBLIC_RPC = { batch: true, retryCount: 6, retryDelay: 300, timeout: 15_000 } as const

/** The keyed endpoint should not be retried for long: failing over is cheaper. */
const KEYED_RPC = { batch: true, retryCount: 2, retryDelay: 200, timeout: 10_000 } as const

/**
 * Prefer the keyed endpoint when one is configured, and keep the public RPC
 * behind it so a provider outage degrades instead of stopping settlement.
 */
function rpc(cfg: AppConfig) {
  const mirrors = cfg.RPC_URL_BACKUPS.map((url) => http(url, PUBLIC_RPC))
  const publicRpcs = [http(cfg.RPC_URL, PUBLIC_RPC), ...mirrors]
  const keyed = cfg.RPC_URL_PRIMARY ? [http(cfg.RPC_URL_PRIMARY, KEYED_RPC)] : []
  const transports = [...keyed, ...publicRpcs]
  if (transports.length === 1) return transports[0]!
  return fallback(transports, { retryCount: 0 })
}

/**
 * The chain we settle on, built from configuration rather than a constant:
 * the native currency is OKB on one chain and USDC on another, and viem needs
 * to be told which before it prices anything.
 */
export function targetChain(cfg: AppConfig): Chain {
  return defineChain({
    id: cfg.CHAIN_ID,
    name: cfg.CHAIN_NAME,
    nativeCurrency: { ...cfg.NATIVE },
    rpcUrls: { default: { http: [cfg.RPC_URL] } },
  })
}

export type ChainClients = {
  readonly publicClient: PublicClient
  readonly walletClient: WalletClient | null
  readonly relayer: Account | null
}

export function createClients(cfg: AppConfig): ChainClients {
  const chain = targetChain(cfg)
  const publicClient = createPublicClient({ chain, transport: rpc(cfg) })
  if (!cfg.RELAYER_PRIVATE_KEY) return { publicClient, walletClient: null, relayer: null }
  const relayer = privateKeyToAccount(cfg.RELAYER_PRIVATE_KEY as `0x${string}`)
  const walletClient = createWalletClient({ chain, transport: rpc(cfg), account: relayer })
  return { publicClient, walletClient, relayer }
}
