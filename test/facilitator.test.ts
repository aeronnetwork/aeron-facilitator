import { describe, expect, it } from 'vitest'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import type { Address, Hex, PublicClient, WalletClient } from 'viem'
import { loadConfig } from '../src/config.js'
import {
  authorizationDigest,
  recoverAuthorizationSigner,
  splitSignature,
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  type Authorization,
  type Eip712Domain,
} from '../src/eip3009.js'
import {
  computeDomainSeparator,
  paymentPayloadSchema,
  requirementsSchema,
  verifyPayment,
  type PaymentPayload,
  type Requirements,
} from '../src/payments.js'
import { settlePayment } from '../src/settle.js'
import { handle } from '../src/routes.js'

const USDG = '0x4ae46a509f6b1d9056937ba4500cb143933d2dc8'
const PAY_TO = '0x1b8eBeb3f15Bd38c58D23a6ea0Ef26f2D7D480bd'

const cfg = loadConfig({ USDG_ADDRESS: USDG })

const domain: Eip712Domain = {
  name: 'Global Dollar',
  version: '1',
  chainId: 196,
  verifyingContract: USDG as Address,
}

const payerKey = generatePrivateKey()
const payer = privateKeyToAccount(payerKey)

function makeAuth(overrides: Partial<Authorization> = {}): Authorization {
  const now = Math.floor(Date.now() / 1000)
  return {
    from: payer.address,
    to: PAY_TO as Address,
    value: 2000n,
    validAfter: BigInt(now - 60),
    validBefore: BigInt(now + 600),
    nonce: `0x${'11'.repeat(32)}` as Hex,
    ...overrides,
  }
}

async function signAuth(auth: Authorization): Promise<Hex> {
  return payer.signTypedData({
    domain,
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: auth,
  })
}

function makePayment(auth: Authorization, signature: Hex): PaymentPayload {
  return paymentPayloadSchema.parse({
    x402Version: 1,
    scheme: 'exact',
    network: 'eip155:196',
    payload: {
      signature,
      authorization: {
        from: auth.from,
        to: auth.to,
        value: String(auth.value),
        validAfter: String(auth.validAfter),
        validBefore: String(auth.validBefore),
        nonce: auth.nonce,
      },
    },
  })
}

function makeRequirements(overrides: Record<string, unknown> = {}): Requirements {
  return requirementsSchema.parse({
    scheme: 'exact',
    network: 'eip155:196',
    maxAmountRequired: '2000',
    payTo: PAY_TO,
    asset: USDG,
    ...overrides,
  })
}

const requirements = makeRequirements()

function mockPublicClient(overrides: { used?: boolean; balance?: bigint } = {}): PublicClient {
  return {
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === 'authorizationState') return overrides.used ?? false
      if (functionName === 'balanceOf') return overrides.balance ?? 10_000n
      if (functionName === 'name') return 'Global Dollar'
      if (functionName === 'DOMAIN_SEPARATOR') return computeDomainSeparator(domain)
      throw new Error(`unexpected read: ${functionName}`)
    },
  } as unknown as PublicClient
}

describe('eip3009', () => {
  it('recover returns the correct signer', async () => {
    const auth = makeAuth()
    const sig = await signAuth(auth)
    expect((await recoverAuthorizationSigner(domain, auth, sig)).toLowerCase()).toBe(
      payer.address.toLowerCase(),
    )
  })

  it('the digest changes when the authorization changes', () => {
    const a = authorizationDigest(domain, makeAuth())
    const b = authorizationDigest(domain, makeAuth({ value: 2001n }))
    expect(a).not.toBe(b)
  })

  it('splitSignature splits 65 bytes and normalises v', async () => {
    const sig = await signAuth(makeAuth())
    const { v, r, s } = splitSignature(sig)
    expect([27, 28]).toContain(v)
    expect(r).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(s).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(() => splitSignature('0x1234' as Hex)).toThrow()
  })
})

describe('verifyPayment', () => {
  it('a sound payment -> valid + payer', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const out = await verifyPayment(mockPublicClient(), domain, cfg, payment, requirements)
    expect(out).toEqual({ isValid: true, payer: payer.address })
  })

  it('a signature from another key -> invalid signature', async () => {
    const auth = makeAuth()
    const other = privateKeyToAccount(generatePrivateKey())
    const sig = await other.signTypedData({
      domain, types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization', message: auth,
    })
    const out = await verifyPayment(mockPublicClient(), domain, cfg, makePayment(auth, sig), requirements)
    expect(out.isValid).toBe(false)
    expect(out.invalidReason).toContain('invalid signature')
  })

  /*
   * A 65-byte signature that no key could have produced: the right shape, so
   * it passes the schema, but an (r, s, v) triple recovery cannot resolve to a
   * point. Recovery throws on those, and unguarded the throw reached
   * worker.ts's catch and answered 503 "facilitator unavailable" — a refusal
   * dressed as an outage, which tells a seller to retry a payment that can
   * never verify. These must come back as a plain refusal instead.
   */
  it('an unrecoverable signature -> invalid signature, not a thrown 503', async () => {
    const auth = makeAuth()
    const unrecoverable: Hex[] = [
      `0x${'11'.repeat(32)}${'22'.repeat(32)}1b`,
      `0x${'00'.repeat(32)}${'00'.repeat(32)}1b`,
      `0x${'ff'.repeat(32)}${'ff'.repeat(32)}1c`,
    ]
    for (const sig of unrecoverable) {
      const out = await verifyPayment(mockPublicClient(), domain, cfg, makePayment(auth, sig), requirements)
      expect(out.isValid).toBe(false)
      expect(out.invalidReason).toContain('invalid signature')
      expect(out.payer).toBeNull()
    }
  })

  it('wrong amount / wrong payTo / expired / nonce used / insufficient balance', async () => {
    const auth = makeAuth()
    const sig = await signAuth(auth)
    const base = makePayment(auth, sig)

    const wrongValue = await verifyPayment(mockPublicClient(), domain, cfg, base, {
      ...requirements, amount: '9999',
    })
    expect(wrongValue.invalidReason).toContain('amount')

    const wrongTo = await verifyPayment(mockPublicClient(), domain, cfg, base, {
      ...requirements, payTo: `0x${'22'.repeat(20)}`,
    })
    expect(wrongTo.invalidReason).toContain('payTo')

    const expiredAuth = makeAuth({ validBefore: BigInt(Math.floor(Date.now() / 1000) - 10) })
    const expired = await verifyPayment(
      mockPublicClient(), domain, cfg, makePayment(expiredAuth, await signAuth(expiredAuth)), requirements,
    )
    expect(expired.invalidReason).toContain('expired')

    const usedNonce = await verifyPayment(mockPublicClient({ used: true }), domain, cfg, base, requirements)
    expect(usedNonce.invalidReason).toContain('nonce')

    const poor = await verifyPayment(mockPublicClient({ balance: 1n }), domain, cfg, base, requirements)
    expect(poor.invalidReason).toContain('balance')
  })

  it('a payment of nothing is refused, because the relayer would still pay its gas', async () => {
    const auth = makeAuth({ value: 0n })
    const free = makeRequirements({ maxAmountRequired: '0' })
    const out = await verifyPayment(mockPublicClient(), domain, cfg, makePayment(auth, await signAuth(auth)), free)
    expect(out.isValid).toBe(false)
    expect(out.invalidReason).toMatch(/more than zero/)
  })

  it('a wrong network or asset is rejected', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const wrongNet = await verifyPayment(mockPublicClient(), domain, cfg, payment, {
      ...requirements, network: 'eip155:1',
    })
    expect(wrongNet.invalidReason).toContain('network')
    const wrongAsset = await verifyPayment(mockPublicClient(), domain, cfg, payment, {
      ...requirements, asset: `0x${'33'.repeat(20)}`,
    })
    expect(wrongAsset.invalidReason).toContain('asset')
  })
})

describe('protocol versions', () => {
  const v2Accepted = {
    scheme: 'exact',
    network: 'eip155:196',
    amount: '2000',
    payTo: PAY_TO,
    asset: USDG,
    maxTimeoutSeconds: 60,
    extra: { name: 'Global Dollar', version: '1' },
  }

  it('requirements take the amount under either name', () => {
    expect(makeRequirements().amount).toBe('2000')
    expect(makeRequirements({ maxAmountRequired: undefined, amount: '2000' }).amount).toBe('2000')
  })

  it('requirements with no amount at all are refused', () => {
    expect(() => makeRequirements({ maxAmountRequired: undefined })).toThrow()
  })

  it('an amount that contradicts maxAmountRequired is refused, not reconciled', () => {
    expect(() => makeRequirements({ amount: '3000' })).toThrow()
  })

  it('a v2 payload carries scheme and network inside accepted, and verifies', async () => {
    const auth = makeAuth()
    const payment = paymentPayloadSchema.parse({
      x402Version: 2,
      resource: { url: 'https://inference.aeron.network/v1/chat/completions' },
      accepted: v2Accepted,
      payload: {
        signature: await signAuth(auth),
        authorization: {
          from: auth.from,
          to: auth.to,
          value: String(auth.value),
          validAfter: String(auth.validAfter),
          validBefore: String(auth.validBefore),
          nonce: auth.nonce,
        },
      },
      extensions: {},
    })
    expect(payment.scheme).toBe('exact')
    expect(payment.network).toBe('eip155:196')

    const out = await verifyPayment(
      mockPublicClient(), domain, cfg, payment,
      makeRequirements({ maxAmountRequired: undefined, amount: '2000' }),
    )
    expect(out).toEqual({ isValid: true, payer: payer.address })
  })

  it('a payload with neither shape is refused', () => {
    expect(() => paymentPayloadSchema.parse({ x402Version: 2, payload: {} })).toThrow()
  })
})

describe('settlePayment', () => {
  it('without a relayer -> settlement disabled', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const out = await settlePayment(mockPublicClient(), null, cfg, payment)
    expect(out.success).toBe(false)
    expect(out.errorReason).toContain('no relayer key')
  })

  it('with a mock relayer -> submit + receipt succeed', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const wallet = {
      account: { address: `0x${'44'.repeat(20)}` },
      chain: undefined,
      async writeContract() { return `0x${'ab'.repeat(32)}` },
    } as unknown as WalletClient
    const pub = {
      ...mockPublicClient(),
      async waitForTransactionReceipt() { return { status: 'success' } },
    } as unknown as PublicClient
    const out = await settlePayment(pub, wallet, cfg, payment)
    expect(out).toEqual({ success: true, transaction: `0x${'ab'.repeat(32)}` })
  })

  /**
   * The distinction that matters: an error before the transfer is broadcast
   * proves the payer kept their money; an error after it does not. Collapsing
   * the two charges a payer and then tells them they were not charged.
   */
  const HASH = `0x${'ab'.repeat(32)}`

  const relayer = () =>
    ({
      account: { address: `0x${'44'.repeat(20)}` },
      chain: undefined,
      async writeContract() { return HASH },
    }) as unknown as WalletClient

  const publicWith = (waitForTransactionReceipt: () => Promise<unknown>) =>
    ({ ...mockPublicClient(), waitForTransactionReceipt }) as unknown as PublicClient

  it('keeps the hash when waiting for the receipt fails, because the transfer is already out', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const pub = publicWith(async () => {
      throw new Error('timed out while waiting for transaction receipt')
    })

    const out = await settlePayment(pub, relayer(), cfg, payment)
    expect(out.success).toBe(false)
    // Null here would be a claim that nothing moved. It is not one we can make.
    expect(out.transaction).toBe(HASH)
    expect(out.errorReason).toContain(HASH)
  })

  it('reports no transaction only when nothing was broadcast', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const wallet = {
      account: { address: `0x${'44'.repeat(20)}` },
      chain: undefined,
      async writeContract() { throw new Error('execution reverted') },
    } as unknown as WalletClient

    const out = await settlePayment(mockPublicClient(), wallet, cfg, payment)
    expect(out.success).toBe(false)
    expect(out.transaction).toBeNull()
  })

  it('keeps the hash of a transaction that landed and reverted', async () => {
    const auth = makeAuth()
    const payment = makePayment(auth, await signAuth(auth))
    const pub = publicWith(async () => ({ status: 'reverted' }))

    const out = await settlePayment(pub, relayer(), cfg, payment)
    expect(out).toEqual({ success: false, transaction: HASH, errorReason: 'transaction reverted' })
  })
})

describe('routes', () => {
  const PAGE = '<!doctype html><title>Aeron Facilitator</title>'

  function testDeps(overrides: { relayerAddress?: string } = {}) {
    return {
      networks: [
        {
          cfg, publicClient: mockPublicClient(), walletClient: null, domain,
          relayerAddress: null,
          ...overrides,
        },
      ],
      pageHtml: PAGE,
    }
  }

  const get = (path: string, overrides: { relayerAddress?: string } = {}) =>
    handle(new Request(`https://x402.aeron.network${path}`), testDeps(overrides))

  const post = (path: string, body: unknown) =>
    handle(
      new Request(`https://x402.aeron.network${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      testDeps(),
    )

  it('GET / serves the product page', async () => {
    const res = await get('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('Aeron Facilitator')
  })

  it('GET /status carries network, settlement mode, and relayer', async () => {
    const res = await get('/status')
    expect(await res.json()).toMatchObject({
      network: 'eip155:196',
      settlement: 'verify-only',
      relayer: null,
      asset: USDG,
    })
  })

  it('/supported names the exact scheme on our network, as v2', async () => {
    const res = await get('/supported')
    const body = (await res.json()) as { kinds: unknown[]; extensions: unknown[]; signers: unknown }
    expect(body.kinds).toEqual([{ x402Version: 2, scheme: 'exact', network: 'eip155:196' }])
    // extensions and signers are required fields of a v2 SupportedResponse.
    expect(body.extensions).toEqual([])
    expect(body.signers).toEqual({})
  })

  it('/supported publishes the relayer as the signer once one is configured', async () => {
    const relayer = `0x${'44'.repeat(20)}`
    const res = await get('/supported', { relayerAddress: relayer })
    const body = (await res.json()) as { signers: Record<string, string[]> }
    expect(body.signers).toEqual({ 'eip155:*': [relayer] })
  })

  it('an unknown route -> 404', async () => {
    expect((await get('/nope')).status).toBe(404)
  })

  it('/verify: a malformed body -> 400; a sound payment -> isValid', async () => {
    expect((await post('/verify', { nope: 1 })).status).toBe(400)

    const auth = makeAuth()
    const good = await post('/verify', {
      x402Version: 1,
      paymentPayload: makePayment(auth, await signAuth(auth)),
      paymentRequirements: requirements,
    })
    expect(await good.json()).toMatchObject({ isValid: true, payer: payer.address })
  })

  it('/settle without a relayer -> success false with a reason', async () => {
    const auth = makeAuth()
    const res = await post('/settle', {
      x402Version: 1,
      paymentPayload: makePayment(auth, await signAuth(auth)),
      paymentRequirements: requirements,
    })
    const body = (await res.json()) as { success: boolean; errorReason: string; transaction: string }
    expect(body.success).toBe(false)
    expect(body.errorReason).toContain('no relayer key')
    // v2 requires a string here: empty when nothing was broadcast, never null.
    expect(body.transaction).toBe('')
  })
})

describe('resolveDomain', () => {
  it('finds the domain version matching the onchain DOMAIN_SEPARATOR', async () => {
    const { resolveDomain } = await import('../src/payments.js')
    const found = await resolveDomain(mockPublicClient(), cfg)
    expect(found).toEqual(domain)
  })

  it('a mismatched separator -> error', async () => {
    const { resolveDomain } = await import('../src/payments.js')
    const badClient = {
      async readContract({ functionName }: { functionName: string }) {
        if (functionName === 'name') return 'Global Dollar'
        if (functionName === 'DOMAIN_SEPARATOR') return `0x${'ff'.repeat(32)}`
        throw new Error('unexpected')
      },
    } as unknown as PublicClient
    await expect(resolveDomain(badClient, cfg)).rejects.toThrow('domain version')
  })
})

describe('chain clients', () => {
  it('without a relayer key -> verify-only; with a key -> wallet active', async () => {
    const { createClients } = await import('../src/chain.js')
    const verifyOnly = createClients(cfg)
    expect(verifyOnly.walletClient).toBeNull()
    expect(verifyOnly.relayer).toBeNull()

    const withKey = createClients(loadConfig({ USDG_ADDRESS: USDG, RELAYER_PRIVATE_KEY: generatePrivateKey() }))
    expect(withKey.walletClient).not.toBeNull()
    expect(withKey.relayer?.address).toMatch(/^0x/)
  })
})

describe('config', () => {
  /*
   * The asset used to be a required var. It now comes from the network preset
   * — the address is a property of the chain, not of this deployment — and
   * boot still proves it against the contract before anything is settled.
   */
  it('defaults to the configured network, and the relayer key stays optional', () => {
    const c = loadConfig({ USDG_ADDRESS: USDG, RELAYER_PRIVATE_KEY: '' })
    expect(c.RELAYER_PRIVATE_KEY).toBeUndefined()
    expect(c.network).toBe('eip155:196')
    expect(loadConfig({}).ASSET_ADDRESS).toBe(USDG)
  })
})
