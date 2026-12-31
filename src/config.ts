import { z } from 'zod'
import { DEFAULT_NETWORK, resolveNetwork, type NativeCurrency } from './networks.js'
import { DEFAULT_CAPS, type Caps } from './settle-caps.js'

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address')

/** An empty var is an unset var: wrangler writes "" where a secret is absent. */
const optional = <T extends z.ZodType>(schema: T) =>
  schema.optional().or(z.literal('').transform(() => undefined))

const gwei = z.coerce.number().nonnegative()

const envSchema = z.object({
  /** Which preset to start from. See networks.ts. */
  NETWORK: optional(z.string().min(1)),

  RPC_URL: optional(z.string().url()),
  // A keyed endpoint, tried before the public one. Its quota follows the key
  // rather than the caller's IP, which is what a Worker needs: Cloudflare's
  // egress is shared, and the public RPC rate-limits it.
  RPC_URL_PRIMARY: optional(z.string().url()),

  CHAIN_ID: optional(z.coerce.number().int().positive()),
  CHAIN_NAME: optional(z.string().min(1)),

  ASSET_ADDRESS: optional(address),
  /** Deprecated name for ASSET_ADDRESS, kept so a deployed var keeps working. */
  USDG_ADDRESS: optional(address),
  ASSET_SYMBOL: optional(z.string().min(1)),
  ASSET_DECIMALS: optional(z.coerce.number().int().min(0).max(36)),

  NATIVE_NAME: optional(z.string().min(1)),
  NATIVE_SYMBOL: optional(z.string().min(1)),
  NATIVE_DECIMALS: optional(z.coerce.number().int().min(0).max(36)),

  /** Floor for maxFeePerGas, in Gwei. 0 leaves the price to the node. */
  MIN_MAX_FEE_GWEI: optional(gwei),
  /** Tip in Gwei. Unset leaves the tip to the node. */
  PRIORITY_FEE_GWEI: optional(gwei),

  RELAYER_PRIVATE_KEY: optional(z.string().regex(/^0x[0-9a-fA-F]{64}$/)),

  // The token's EIP-712 domain is a chain constant, so presets pin it and a
  // var can still override. `npm run check:token` proves a pair against the
  // contract; without one we fall back to discovery over RPC.
  TOKEN_NAME: optional(z.string().min(1)),
  TOKEN_VERSION: optional(z.string().min(1)),

  /** Hard caps on settlements sent, kept by the relayer's queue. */
  MAX_SETTLES_PER_PAYER_MINUTE: optional(z.coerce.number().int().positive()),
  MAX_SETTLES_PER_HOUR: optional(z.coerce.number().int().positive()),

  PORT: z.coerce.number().int().min(1).max(65535).default(4175),
})

export type AppConfig = {
  readonly networkKey: string
  /** CAIP-2 identifier the x402 payloads carry. */
  readonly network: string
  readonly CHAIN_ID: number
  readonly CHAIN_NAME: string
  readonly RPC_URL: string
  readonly RPC_URL_BACKUPS: readonly string[]
  readonly RPC_URL_PRIMARY?: string | undefined
  readonly ASSET_ADDRESS: string
  readonly ASSET_SYMBOL: string
  readonly ASSET_DECIMALS: number
  readonly NATIVE: NativeCurrency
  readonly MIN_MAX_FEE_WEI: bigint
  readonly PRIORITY_FEE_WEI: bigint | null
  readonly RELAYER_PRIVATE_KEY?: string | undefined
  readonly TOKEN_NAME?: string | undefined
  readonly TOKEN_VERSION?: string | undefined
  readonly CAPS: Caps
  readonly PORT: number
  readonly EXPLORER: string
  readonly MULTICALL3?: string | undefined
}

const toWei = (g: number): bigint => BigInt(Math.round(g * 1e9))

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid configuration: ${detail}`)
  }
  const e = parsed.data
  const networkKey = e.NETWORK ?? DEFAULT_NETWORK
  const preset = resolveNetwork(networkKey)
  const chainId = e.CHAIN_ID ?? preset.chainId

  return {
    networkKey,
    network: `eip155:${chainId}`,
    CHAIN_ID: chainId,
    CHAIN_NAME: e.CHAIN_NAME ?? preset.chainName,
    RPC_URL: e.RPC_URL ?? preset.rpcUrl,
    // An explicit RPC_URL replaces the preset's endpoint and its mirrors both:
    // mixing a chosen endpoint with mirrors nobody asked for hides an outage.
    RPC_URL_BACKUPS: e.RPC_URL ? [] : preset.backupRpcUrls,
    RPC_URL_PRIMARY: e.RPC_URL_PRIMARY,
    ASSET_ADDRESS: e.ASSET_ADDRESS ?? e.USDG_ADDRESS ?? preset.asset.address,
    ASSET_SYMBOL: e.ASSET_SYMBOL ?? preset.asset.symbol,
    ASSET_DECIMALS: e.ASSET_DECIMALS ?? preset.asset.decimals,
    NATIVE: {
      name: e.NATIVE_NAME ?? preset.nativeCurrency.name,
      symbol: e.NATIVE_SYMBOL ?? preset.nativeCurrency.symbol,
      decimals: e.NATIVE_DECIMALS ?? preset.nativeCurrency.decimals,
    },
    MIN_MAX_FEE_WEI: e.MIN_MAX_FEE_GWEI === undefined ? preset.minMaxFeePerGasWei : toWei(e.MIN_MAX_FEE_GWEI),
    PRIORITY_FEE_WEI:
      e.PRIORITY_FEE_GWEI === undefined ? preset.priorityFeePerGasWei : toWei(e.PRIORITY_FEE_GWEI),
    RELAYER_PRIVATE_KEY: e.RELAYER_PRIVATE_KEY,
    // An address given without a domain must not inherit the preset's: a
    // pinned name from the wrong token fails every signature it checks.
    ...domainFor(e, preset.asset),
    CAPS: {
      payerPerMinute: e.MAX_SETTLES_PER_PAYER_MINUTE ?? DEFAULT_CAPS.payerPerMinute,
      totalPerHour: e.MAX_SETTLES_PER_HOUR ?? DEFAULT_CAPS.totalPerHour,
    },
    PORT: e.PORT,
    EXPLORER: preset.explorer,
    MULTICALL3: chainId === preset.chainId ? preset.multicall3 : undefined,
  }
}

function domainFor(
  e: { ASSET_ADDRESS?: string | undefined; USDG_ADDRESS?: string | undefined; TOKEN_NAME?: string | undefined; TOKEN_VERSION?: string | undefined },
  presetAsset: { address: string; tokenName: string; tokenVersion: string },
): { TOKEN_NAME?: string | undefined; TOKEN_VERSION?: string | undefined } {
  if (e.TOKEN_NAME && e.TOKEN_VERSION) return { TOKEN_NAME: e.TOKEN_NAME, TOKEN_VERSION: e.TOKEN_VERSION }
  const configured = e.ASSET_ADDRESS ?? e.USDG_ADDRESS
  const isPresetAsset = !configured || configured.toLowerCase() === presetAsset.address.toLowerCase()
  if (!isPresetAsset) return { TOKEN_NAME: e.TOKEN_NAME, TOKEN_VERSION: e.TOKEN_VERSION }
  return { TOKEN_NAME: presetAsset.tokenName, TOKEN_VERSION: presetAsset.tokenVersion }
}

/*
 * One deployment, several chains.
 *
 * `NETWORK` picks a single preset and is unchanged. `NETWORKS` names a list,
 * and then the Worker serves every one of them from the same origin: a
 * payment is routed by the network its requirements name, not by the hostname
 * it arrived at.
 *
 * The catch is that most vars here describe a chain rather than a deployment.
 * An unscoped TOKEN_NAME is correct for exactly one of the networks and wrong
 * for the rest — a pinned domain from the wrong token fails every signature
 * it checks — so in multi-network mode those vars must carry the network in
 * their name: `ARC_MAINNET_RPC_URL_PRIMARY`, `XLAYER_TOKEN_NAME`. An
 * unscoped one is refused at boot rather than applied to a chain it does not
 * describe.
 */

/**
 * Vars that say what a token or a chain *is*. Under several networks each one
 * is right for exactly one of them, and a wrong one is silently wrong — a
 * domain pinned from USDG makes every Arc signature look forged. They live in
 * wrangler.jsonc where they can be edited, so an unscoped one is refused.
 */
const IDENTITY_SCOPED = [
  'CHAIN_ID',
  'CHAIN_NAME',
  'ASSET_ADDRESS',
  'USDG_ADDRESS',
  'ASSET_SYMBOL',
  'ASSET_DECIMALS',
  'NATIVE_NAME',
  'NATIVE_SYMBOL',
  'NATIVE_DECIMALS',
  'MIN_MAX_FEE_GWEI',
  'PRIORITY_FEE_GWEI',
  'TOKEN_NAME',
  'TOKEN_VERSION',
] as const

/**
 * Endpoints, which are chain-specific too but are held as secrets: once set,
 * `RPC_URL_PRIMARY` cannot be read back, only replaced. Refusing an unscoped
 * one would mean a deploy that answers 503 to everything until someone
 * remembers the key, so an unscoped endpoint stays with the default network —
 * the rail that existed before the list did — and the others take theirs from
 * their preset or from a scoped var.
 */
const ENDPOINT_SCOPED = ['RPC_URL', 'RPC_URL_PRIMARY'] as const

const CHAIN_SCOPED = [...IDENTITY_SCOPED, ...ENDPOINT_SCOPED] as const

/** `XLAYER_` for `xlayer`, `ARC_MAINNET_` for `arc-mainnet`. */
export const scopePrefix = (networkKey: string): string =>
  `${networkKey.toUpperCase().replace(/-/g, '_')}_`

const present = (v: string | undefined): v is string => v !== undefined && v !== ''

/** The networks this deployment serves, in the order it advertises them. */
export function networkKeys(env: NodeJS.ProcessEnv): readonly string[] {
  const listed = (env.NETWORKS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (listed.length === 0) return [env.NETWORK?.trim() || DEFAULT_NETWORK]
  return [...new Set(listed)]
}

/**
 * A config per served network. One network behaves exactly as before, vars
 * and all; several require the chain-scoped vars to name their chain.
 */
export function loadConfigs(env: NodeJS.ProcessEnv): readonly AppConfig[] {
  const keys = networkKeys(env)
  if (keys.length === 1) return [loadConfig({ ...env, NETWORK: keys[0] })]
  assertScoped(env, keys)
  return keys.map((key) => loadConfig(scopedEnv(env, key)))
}

function scopedEnv(env: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv {
  const prefix = scopePrefix(key)
  const scoped: NodeJS.ProcessEnv = { ...env, NETWORK: key }
  const inheritsEndpoints = key === DEFAULT_NETWORK
  for (const name of CHAIN_SCOPED) {
    const legacy = inheritsEndpoints && (ENDPOINT_SCOPED as readonly string[]).includes(name)
    if (!legacy) delete scoped[name]
    const value = env[`${prefix}${name}`]
    if (present(value)) scoped[name] = value
  }
  // The relayer is a deployment's own key, so it is shared across the rails
  // by default: one address, one gas budget per chain. A scoped key replaces
  // it where a chain needs its own signer.
  const scopedRelayer = env[`${prefix}RELAYER_PRIVATE_KEY`]
  if (present(scopedRelayer)) scoped.RELAYER_PRIVATE_KEY = scopedRelayer
  return scoped
}

function assertScoped(env: NodeJS.ProcessEnv, keys: readonly string[]): void {
  const unscoped = IDENTITY_SCOPED.filter((name) => present(env[name]))
  if (unscoped.length === 0) return
  const suggestion = keys.map((k) => scopePrefix(k)).join(' or ')
  throw new Error(
    `Invalid configuration: NETWORKS serves ${keys.join(', ')}, so ` +
      `${unscoped.join(', ')} describe no single chain. Prefix each with the ` +
      `network it belongs to (${suggestion}) or drop it and let the preset answer.`,
  )
}
