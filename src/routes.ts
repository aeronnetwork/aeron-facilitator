import { formatUnits, type Address, type PublicClient } from 'viem'
import { z } from 'zod'
import type { AppConfig } from './config.js'
import type { Eip712Domain } from './eip3009.js'
import { callerKey, type Limits } from './limits.js'
import {
  paymentPayloadSchema,
  requirementsSchema,
  verifyPayment,
  type PaymentPayload,
  type Requirements,
} from './payments.js'
import type { Broadcaster } from './relayer.js'
import { settlePayment } from './settle.js'

/** Everything needed to verify and settle on one chain. */
export type NetworkDeps = {
  readonly cfg: AppConfig
  readonly publicClient: PublicClient
  /** Null without a relayer key: the rail then verifies and does not settle. */
  readonly broadcast: Broadcaster | null
  readonly domain: Eip712Domain
  readonly relayerAddress: string | null
}

export type AppDeps = {
  /**
   * The rails this facilitator serves, in the order it advertises them. The
   * first is the one the flat `/status` fields describe, because monitors
   * already read those and a rail was added, not swapped.
   */
  readonly networks: readonly NetworkDeps[]
  readonly pageHtml: string
  readonly limits?: Limits | undefined
  /** Same-origin static files the page needs, keyed by path. */
  readonly assets?: Readonly<Record<string, { readonly body: string; readonly type: string }>>
}

const requestSchema = z.object({
  x402Version: z.number(),
  paymentPayload: paymentPayloadSchema,
  paymentRequirements: requirementsSchema,
})

function parseRequest(body: unknown): { payment: PaymentPayload; requirements: Requirements } | null {
  const parsed = requestSchema.safeParse(body)
  if (!parsed.success) return null
  return { payment: parsed.data.paymentPayload, requirements: parsed.data.paymentRequirements }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })

const TOO_MANY = 'too many requests; nothing was sent, try again in a minute'
const RETRY = { 'retry-after': '60' }

const verifyLimited = (): Response => json({ isValid: false, invalidReason: TOO_MANY }, 429, RETRY)

const settleLimited = (network: string): Response =>
  json({ success: false, transaction: '', network, errorReason: TOO_MANY }, 429, RETRY)

/** Read a JSON body without letting a malformed one throw past the route. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return null
  }
}

/**
 * Which rail a payment belongs to is the payment's own answer: the CAIP-2 id
 * in its requirements. Nothing here guesses, and a payload that disagrees
 * with its requirements is caught by verifyPayment, which checks both.
 */
const railFor = (deps: AppDeps, network: string): NetworkDeps | undefined =>
  deps.networks.find((n) => n.cfg.network === network)

const railNames = (deps: AppDeps): string => deps.networks.map((n) => n.cfg.network).join(', ')

const unsupported = (deps: AppDeps, network: string): string =>
  `unsupported network ${network}; this facilitator settles ${railNames(deps)}`

/**
 * The relayer's gas budget, in whatever the chain charges gas in: OKB on
 * X Layer, USDC on Arc.
 */
async function relayerBalance(rail: NetworkDeps): Promise<string | null> {
  if (!rail.relayerAddress) return null
  try {
    const wei = await rail.publicClient.getBalance({ address: rail.relayerAddress as Address })
    return formatUnits(wei, rail.cfg.NATIVE.decimals)
  } catch {
    return null
  }
}

type RailStatus = {
  network: string
  chain: string
  asset: string
  assetSymbol: string
  settlement: 'enabled' | 'verify-only'
  relayer: string | null
  relayerNative: string | null
  gasSymbol: string
  explorer: string
}

async function railStatus(rail: NetworkDeps): Promise<RailStatus> {
  const { cfg, broadcast, relayerAddress } = rail
  return {
    network: cfg.network,
    chain: cfg.CHAIN_NAME,
    asset: cfg.ASSET_ADDRESS,
    assetSymbol: cfg.ASSET_SYMBOL,
    settlement: broadcast ? 'enabled' : 'verify-only',
    relayer: relayerAddress,
    relayerNative: await relayerBalance(rail),
    gasSymbol: cfg.NATIVE.symbol,
    explorer: cfg.EXPLORER,
  }
}

async function status(deps: AppDeps): Promise<Response> {
  // One balance read per rail, in parallel: a slow chain must not decide how
  // long /status takes for the others.
  const rails = await Promise.all(deps.networks.map(railStatus))
  const primary = rails[0]!
  return json({
    name: 'Aeron Facilitator',
    // Flat fields describe the primary rail, unchanged, because monitors and
    // the status page already read them. `networks` is the whole answer.
    network: primary.network,
    chain: primary.chain,
    asset: primary.asset,
    assetSymbol: primary.assetSymbol,
    scheme: 'exact',
    settlement: primary.settlement,
    relayer: primary.relayer,
    relayerNative: primary.relayerNative,
    gasSymbol: primary.gasSymbol,
    // The same number under its old name; monitors already read this field.
    relayerEth: primary.relayerNative,
    networks: rails,
    endpoints: ['/supported', '/verify', '/settle', '/status', '/healthz'],
  })
}

async function verify(deps: AppDeps, request: Request): Promise<Response> {
  if (deps.limits && !(await deps.limits.verifyCaller(callerKey(request)))) return verifyLimited()
  const parsed = parseRequest(await readJson(request))
  if (!parsed) return json({ isValid: false, invalidReason: 'malformed request body' }, 400)
  const rail = railFor(deps, parsed.requirements.network)
  if (!rail) {
    return json({ isValid: false, invalidReason: unsupported(deps, parsed.requirements.network) })
  }
  const outcome = await verifyPayment(
    rail.publicClient,
    rail.domain,
    rail.cfg,
    parsed.payment,
    parsed.requirements,
  )
  // Counted once the signature holds, or anyone could use up a payer's limit.
  if (outcome.payer && deps.limits && !(await deps.limits.verifyPayer(outcome.payer.toLowerCase()))) {
    return verifyLimited()
  }
  return json({
    isValid: outcome.isValid,
    ...(outcome.payer ? { payer: outcome.payer } : {}),
    ...(outcome.invalidReason ? { invalidReason: outcome.invalidReason } : {}),
  })
}

async function settle(deps: AppDeps, request: Request): Promise<Response> {
  if (deps.limits && !(await deps.limits.settleCaller(callerKey(request)))) {
    return settleLimited(deps.networks[0]!.cfg.network)
  }
  const parsed = parseRequest(await readJson(request))
  if (!parsed) {
    return json(
      {
        success: false,
        transaction: '',
        network: deps.networks[0]!.cfg.network,
        errorReason: 'malformed request body',
      },
      400,
    )
  }
  const requested = parsed.requirements.network
  const rail = railFor(deps, requested)
  if (!rail) {
    // Echo the network that was asked for, not one of ours: the caller needs
    // to recognise the payment it sent.
    return json({
      success: false,
      transaction: '',
      network: requested,
      errorReason: unsupported(deps, requested),
    })
  }
  const { publicClient, broadcast, domain, cfg } = rail
  const verified = await verifyPayment(publicClient, domain, cfg, parsed.payment, parsed.requirements)
  if (!verified.isValid) {
    return json({
      success: false,
      transaction: '',
      network: cfg.network,
      errorReason: verified.invalidReason,
    })
  }
  if (verified.payer && deps.limits && !(await deps.limits.settlePayer(verified.payer.toLowerCase()))) {
    return settleLimited(cfg.network)
  }
  const outcome = await settlePayment(publicClient, broadcast, parsed.payment)
  return json({
    success: outcome.success,
    // Required by the v2 SettleResponse: a string, empty when nothing reached
    // the chain, never null.
    transaction: outcome.transaction ?? '',
    network: cfg.network,
    ...(verified.payer ? { payer: verified.payer } : {}),
    ...(outcome.errorReason ? { errorReason: outcome.errorReason } : {}),
  })
}

/**
 * Who signs settlements, as a v2 SupportedResponse wants it.
 *
 * One relayer key serving every rail is the normal case, and `eip155:*` says
 * exactly that in one entry. When a chain has its own signer — or none, in
 * verify-only — the map names each network instead, because the wildcard
 * would then claim a signer for a rail that has a different one.
 */
function signers(deps: AppDeps): Record<string, string[]> {
  const addresses = deps.networks.map((n) => n.relayerAddress)
  const [first] = addresses
  if (first && addresses.every((a) => a === first)) return { 'eip155:*': [first] }
  const map: Record<string, string[]> = {}
  for (const rail of deps.networks) {
    if (rail.relayerAddress) map[rail.cfg.network] = [rail.relayerAddress]
  }
  return map
}

/**
 * The whole facilitator surface as one runtime-agnostic handler: Workers call
 * it from fetch(), tests call it with a plain Request. Nothing here touches
 * the filesystem or a Node global.
 */
export async function handle(request: Request, deps: AppDeps): Promise<Response> {
  const { pathname } = new URL(request.url)
  const primary = deps.networks[0]!

  if (request.method === 'GET') {
    const asset = deps.assets?.[pathname]
    if (asset) {
      return new Response(asset.body, {
        headers: { 'content-type': asset.type, 'cache-control': 'public, max-age=3600' },
      })
    }
    if (pathname === '/') {
      return new Response(deps.pageHtml, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }
    if (pathname === '/healthz') {
      return json({
        ok: true,
        settlement: primary.broadcast ? 'enabled' : 'verify-only',
        relayer: primary.relayerAddress,
        networks: deps.networks.map((n) => ({
          network: n.cfg.network,
          settlement: n.broadcast ? 'enabled' : 'verify-only',
        })),
      })
    }
    if (pathname === '/supported') {
      return json({
        kinds: deps.networks.map((n) => ({
          x402Version: 2,
          scheme: 'exact',
          network: n.cfg.network,
        })),
        extensions: [],
        // Verify-only has nobody to name here; an empty map is the honest answer.
        signers: signers(deps),
      })
    }
    if (pathname === '/status') return status(deps)
  }

  if (request.method === 'POST') {
    if (pathname === '/verify') return verify(deps, request)
    if (pathname === '/settle') return settle(deps, request)
  }

  return json({ error: 'not found' }, 404)
}
