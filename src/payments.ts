import { z } from 'zod'
import { hashDomain, type Address, type Hex, type PublicClient } from 'viem'
import { TOKEN_ABI } from './abi.js'
import {
  recoverAuthorizationSigner,
  type Authorization,
  type Eip712Domain,
} from './eip3009.js'
import type { AppConfig } from './config.js'

const hex = (len: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${len}}$`))

const atomic = z.string().regex(/^\d+$/)

const signedAuthorization = z.object({
  signature: hex(130),
  authorization: z.object({
    from: hex(40),
    to: hex(40),
    value: atomic,
    validAfter: atomic,
    validBefore: atomic,
    nonce: hex(64),
  }),
})

/**
 * v1 calls the price `maxAmountRequired`, v2 calls it `amount`. Accept either
 * name, refuse a pair that disagrees rather than picking a winner, and hand the
 * rest of the service a single field.
 */
export const requirementsSchema = z
  .looseObject({
    scheme: z.literal('exact'),
    network: z.string(),
    amount: atomic.optional(),
    maxAmountRequired: atomic.optional(),
    payTo: hex(40),
    asset: hex(40),
  })
  .refine((r) => r.amount !== undefined || r.maxAmountRequired !== undefined, {
    message: 'requirements carry neither amount (v2) nor maxAmountRequired (v1)',
  })
  .refine(
    (r) => r.amount === undefined || r.maxAmountRequired === undefined || r.amount === r.maxAmountRequired,
    { message: 'amount and maxAmountRequired disagree' },
  )
  .transform((r) => ({
    scheme: r.scheme,
    network: r.network,
    amount: (r.amount ?? r.maxAmountRequired) as string,
    payTo: r.payTo,
    asset: r.asset,
  }))

/** v1 puts the scheme and network at the top level. */
const paymentPayloadV1 = z.object({
  x402Version: z.number(),
  scheme: z.literal('exact'),
  network: z.string(),
  payload: signedAuthorization,
})

/** v2 moves them inside `accepted`, the requirements the buyer chose. */
const paymentPayloadV2 = z
  .object({
    x402Version: z.number(),
    accepted: requirementsSchema,
    payload: signedAuthorization,
  })
  .transform((p) => ({
    x402Version: p.x402Version,
    scheme: p.accepted.scheme,
    network: p.accepted.network,
    payload: p.payload,
  }))

export const paymentPayloadSchema = z.union([paymentPayloadV1, paymentPayloadV2])

export type PaymentPayload = z.infer<typeof paymentPayloadSchema>
export type Requirements = z.infer<typeof requirementsSchema>

export function toAuthorization(p: PaymentPayload): Authorization {
  const a = p.payload.authorization
  return {
    from: a.from as Address,
    to: a.to as Address,
    value: BigInt(a.value),
    validAfter: BigInt(a.validAfter),
    validBefore: BigInt(a.validBefore),
    nonce: a.nonce as Hex,
  }
}

/**
 * The token's EIP-712 domain version is issuer-specific. Try candidates and
 * match the computed separator against the on-chain DOMAIN_SEPARATOR.
 */
export async function resolveDomain(
  publicClient: PublicClient,
  cfg: AppConfig,
): Promise<Eip712Domain> {
  const address = cfg.ASSET_ADDRESS as Address
  const [name, onchainSeparator] = await Promise.all([
    publicClient.readContract({ address, abi: TOKEN_ABI, functionName: 'name' }),
    publicClient.readContract({ address, abi: TOKEN_ABI, functionName: 'DOMAIN_SEPARATOR' }),
  ])
  for (const version of ['1', '2', '3']) {
    const domain: Eip712Domain = { name, version, chainId: cfg.CHAIN_ID, verifyingContract: address }
    const computed = computeDomainSeparator(domain)
    if (computed.toLowerCase() === (onchainSeparator as string).toLowerCase()) return domain
  }
  throw new Error('Could not match the token EIP-712 domain version (tried 1, 2, 3)')
}

export function computeDomainSeparator(domain: Eip712Domain): Hex {
  return hashDomain({
    domain: { ...domain, chainId: BigInt(domain.chainId) },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
    },
  })
}

export type VerifyOutcome = { readonly isValid: boolean; readonly payer: Address | null; readonly invalidReason?: string }

/** Full verification: shape, target, amount, window, signature, nonce, balance. */
export async function verifyPayment(
  publicClient: PublicClient,
  domain: Eip712Domain,
  cfg: AppConfig,
  payment: PaymentPayload,
  requirements: Requirements,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<VerifyOutcome> {
  const fail = (reason: string): VerifyOutcome => ({ isValid: false, payer: null, invalidReason: reason })
  if (payment.network !== cfg.network || requirements.network !== cfg.network) {
    return fail(`wrong network; expected ${cfg.network}`)
  }
  if (requirements.asset.toLowerCase() !== cfg.ASSET_ADDRESS.toLowerCase()) {
    // Named by rail, not by facilitator: the same origin settles USDG on one
    // chain and USDC on another, so "this facilitator settles USDG only" would
    // be false the moment a second rail exists.
    return fail(`unsupported asset; ${cfg.network} settles ${cfg.ASSET_SYMBOL} only`)
  }
  const auth = toAuthorization(payment)
  if (auth.to.toLowerCase() !== requirements.payTo.toLowerCase()) {
    return fail('authorization.to does not match payTo')
  }
  if (auth.value !== BigInt(requirements.amount)) {
    return fail('authorization.value does not match the required amount')
  }
  // Signed by anyone with a fresh key and no balance, it would verify, settle,
  // and leave the relayer paying gas to move nothing.
  if (auth.value <= 0n) return fail('the amount must be more than zero')
  const t = BigInt(now())
  if (t <= auth.validAfter) return fail('authorization not valid yet')
  if (t >= auth.validBefore) return fail('authorization expired')

  /*
   * Recovery throws on a signature that is well-formed but not recoverable —
   * an (r, s, v) triple no point on the curve produces. That is a bad payment,
   * not a broken facilitator, but unguarded it reached worker.ts's catch and
   * answered 503 "facilitator unavailable". A seller reading that retries a
   * payment which can never verify, and a monitor reads the whole rail as down.
   */
  let signer: Address
  try {
    signer = await recoverAuthorizationSigner(domain, auth, payment.payload.signature as Hex)
  } catch {
    return fail('invalid signature')
  }
  if (signer.toLowerCase() !== auth.from.toLowerCase()) return fail('invalid signature')

  const address = cfg.ASSET_ADDRESS as Address
  const [used, balance] = await Promise.all([
    publicClient.readContract({
      address, abi: TOKEN_ABI, functionName: 'authorizationState', args: [auth.from, auth.nonce],
    }),
    publicClient.readContract({
      address, abi: TOKEN_ABI, functionName: 'balanceOf', args: [auth.from],
    }),
  ])
  if (used) return fail('authorization nonce already used')
  if ((balance as bigint) < auth.value) return fail(`insufficient ${cfg.ASSET_SYMBOL} balance`)

  return { isValid: true, payer: auth.from }
}
