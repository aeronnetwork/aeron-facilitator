/**
 * One origin, several chains.
 *
 * x402.aeron.network serves USDG on X Layer and USDC on Arc from the same
 * Worker, and a payment says which rail it belongs to. These tests hold two
 * things: that a chain's configuration never leaks onto another chain, and
 * that a request is answered by the rail its requirements name.
 */
import { describe, expect, it } from 'vitest'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex, PublicClient } from 'viem'
import { loadConfigs, networkKeys, scopePrefix } from '../src/config.js'
import { TRANSFER_WITH_AUTHORIZATION_TYPES, type Authorization, type Eip712Domain } from '../src/eip3009.js'
import { paymentPayloadSchema, requirementsSchema } from '../src/payments.js'
import { bringUpRails } from '../src/rails.js'
import { handle, type AppDeps, type NetworkDeps } from '../src/routes.js'
import type { Limits } from '../src/limits.js'

const USDG = '0x4ae46a509f6b1d9056937ba4500cb143933d2dc8'
const ARC_USDC = '0x3600000000000000000000000000000000000000'
const BOTH = 'xlayer,arc-mainnet'

describe('network selection', () => {
  it('no NETWORKS is the deployment we already have: one rail, USDG', () => {
    const configs = loadConfigs({})
    expect(configs).toHaveLength(1)
    expect(configs[0]!.network).toBe('eip155:196')
  })

  it('NETWORKS serves each named preset with its own chain and pinned domain', () => {
    const [usdg, arc] = loadConfigs({ NETWORKS: BOTH })
    expect(usdg!.network).toBe('eip155:196')
    expect(usdg!.ASSET_ADDRESS.toLowerCase()).toBe(USDG)
    expect([usdg!.TOKEN_NAME, usdg!.TOKEN_VERSION]).toEqual(['Global Dollar', '1'])
    expect(arc!.network).toBe('eip155:5042')
    expect(arc!.ASSET_ADDRESS.toLowerCase()).toBe(ARC_USDC)
    expect([arc!.TOKEN_NAME, arc!.TOKEN_VERSION]).toEqual(['USDC', '2'])
  })

  it('keeps the order it was given, and ignores a repeat', () => {
    expect(networkKeys({ NETWORKS: ' arc-mainnet , xlayer , arc-mainnet ' })).toEqual([
      'arc-mainnet',
      'xlayer',
    ])
  })

  /*
   * The failure this prevents: a TOKEN_NAME pinned for USDG, inherited by the
   * Arc rail, makes every Arc signature recover to the wrong address and every
   * payment on that chain look forged. Silently wrong is the one outcome a
   * facilitator cannot have, so an unscoped chain var is refused outright.
   */
  it('refuses a chain-scoped var that names no chain, and says how to fix it', () => {
    expect(() => loadConfigs({ NETWORKS: BOTH, TOKEN_NAME: 'Global Dollar' })).toThrow(
      /TOKEN_NAME.*XLAYER_ or ARC_MAINNET_/s,
    )
    expect(() => loadConfigs({ NETWORKS: BOTH, ASSET_ADDRESS: USDG })).toThrow(/ASSET_ADDRESS/)
  })

  it('a scoped var reaches its own rail and no other', () => {
    const [usdg, arc] = loadConfigs({
      NETWORKS: BOTH,
      ARC_MAINNET_RPC_URL_PRIMARY: 'https://arc.example/key',
      XLAYER_RPC_URL_PRIMARY: 'https://rh.example/key',
    })
    expect(usdg!.RPC_URL_PRIMARY).toBe('https://rh.example/key')
    expect(arc!.RPC_URL_PRIMARY).toBe('https://arc.example/key')
  })

  it('one relayer key serves every rail unless a rail is given its own', () => {
    const shared = generatePrivateKey()
    const arcOwn = generatePrivateKey()
    const [usdg, arc] = loadConfigs({
      NETWORKS: BOTH,
      RELAYER_PRIVATE_KEY: shared,
      ARC_MAINNET_RELAYER_PRIVATE_KEY: arcOwn,
    })
    expect(usdg!.RELAYER_PRIVATE_KEY).toBe(shared)
    expect(arc!.RELAYER_PRIVATE_KEY).toBe(arcOwn)

    const [only] = loadConfigs({ NETWORKS: BOTH, RELAYER_PRIVATE_KEY: shared })
    expect(only!.RELAYER_PRIVATE_KEY).toBe(shared)
  })

  /*
   * RPC_URL_PRIMARY is a secret: once set it can be replaced but never read
   * back. Refusing an unscoped one would turn adding a rail into a 503 for
   * everything until someone finds the key again, so it stays with the rail
   * that already had it and never follows the new one.
   */
  it('an unscoped endpoint stays with the default rail, and reaches no other', () => {
    const [usdg, arc] = loadConfigs({ NETWORKS: BOTH, RPC_URL_PRIMARY: 'https://legacy.example/key' })
    expect(usdg!.RPC_URL_PRIMARY).toBe('https://legacy.example/key')
    expect(arc!.RPC_URL_PRIMARY).toBeUndefined()
    expect(arc!.RPC_URL).toBe('https://rpc.drpc.mainnet.arc.io')
  })

  it('a single named network keeps the old var behaviour, scoping and all', () => {
    const [cfg] = loadConfigs({ NETWORKS: 'arc-mainnet', CHAIN_NAME: 'Arc, renamed' })
    expect(cfg!.CHAIN_NAME).toBe('Arc, renamed')
    expect(scopePrefix('arc-mainnet')).toBe('ARC_MAINNET_')
  })
})

describe('routing a payment to its rail', () => {
  const payer = privateKeyToAccount(generatePrivateKey())
  const PAY_TO = `0x${'22'.repeat(20)}` as Address
  const RELAYER = `0x${'44'.repeat(20)}`

  const domains: Record<string, Eip712Domain> = {
    'eip155:196': { name: 'Global Dollar', version: '1', chainId: 196, verifyingContract: USDG as Address },
    'eip155:5042': { name: 'USDC', version: '2', chainId: 5042, verifyingContract: ARC_USDC as Address },
  }

  const auth = (): Authorization => {
    const now = Math.floor(Date.now() / 1000)
    return {
      from: payer.address,
      to: PAY_TO,
      value: 2000n,
      validAfter: BigInt(now - 60),
      validBefore: BigInt(now + 600),
      nonce: `0x${'55'.repeat(32)}` as Hex,
    }
  }

  async function body(network: string, asset: string, a: Authorization = auth()) {
    const signature = await payer.signTypedData({
      domain: domains[network]!,
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: a,
    })
    const accepted = {
      scheme: 'exact',
      network,
      amount: String(a.value),
      payTo: a.to,
      asset,
    }
    return {
      x402Version: 2,
      paymentPayload: paymentPayloadSchema.parse({
        x402Version: 2,
        accepted,
        payload: {
          signature,
          authorization: {
            from: a.from,
            to: a.to,
            value: String(a.value),
            validAfter: String(a.validAfter),
            validBefore: String(a.validBefore),
            nonce: a.nonce,
          },
        },
      }),
      paymentRequirements: requirementsSchema.parse(accepted),
    }
  }

  const client = (balance: bigint) =>
    ({
      async readContract({ functionName }: { functionName: string }) {
        if (functionName === 'authorizationState') return false
        if (functionName === 'balanceOf') return balance
        throw new Error(`unexpected read: ${functionName}`)
      },
      async getBalance() {
        return 10n ** 18n
      },
    }) as unknown as PublicClient

  function rails(relayers: Record<string, string | null> = {}): AppDeps {
    const [usdgCfg, arcCfg] = loadConfigs({ NETWORKS: BOTH })
    const build = (cfg: (typeof usdgCfg)): NetworkDeps => ({
      cfg: cfg!,
      publicClient: client(10_000n),
      broadcast: null,
      domain: domains[cfg!.network]!,
      relayerAddress: relayers[cfg!.network] ?? null,
    })
    return { networks: [build(usdgCfg), build(arcCfg)], pageHtml: '<!doctype html>' }
  }

  const post = (path: string, payload: unknown, deps: AppDeps = rails()) =>
    handle(
      new Request(`https://x402.aeron.network${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      deps,
    )

  const get = (path: string, deps: AppDeps = rails()) =>
    handle(new Request(`https://x402.aeron.network${path}`), deps)

  it('verifies a USDG payment on the rail it names', async () => {
    const res = await post('/verify', await body('eip155:196', USDG))
    expect(await res.json()).toMatchObject({ isValid: true, payer: payer.address })
  })

  /*
   * The same origin, a different chain, a different EIP-712 domain. This is
   * the whole point: the signature only recovers if the Arc rail checked it
   * against USDC's domain rather than USDG's.
   */
  it('verifies an Arc payment on the same origin, against the USDC domain', async () => {
    const res = await post('/verify', await body('eip155:5042', ARC_USDC))
    expect(await res.json()).toMatchObject({ isValid: true, payer: payer.address })
  })

  it('a network we do not settle is refused by name, not by silence', async () => {
    const res = await post('/verify', await body('eip155:5042', ARC_USDC).then((b) => ({
      ...b,
      paymentRequirements: { ...b.paymentRequirements, network: 'eip155:8453' },
    })))
    const out = (await res.json()) as { isValid: boolean; invalidReason: string }
    expect(out.isValid).toBe(false)
    expect(out.invalidReason).toContain('eip155:8453')
    expect(out.invalidReason).toContain('eip155:196, eip155:5042')
  })

  it('/settle on an unknown network echoes the network that was asked for', async () => {
    const asked = await body('eip155:5042', ARC_USDC)
    const res = await post('/settle', {
      ...asked,
      paymentRequirements: { ...asked.paymentRequirements, network: 'eip155:8453' },
    })
    expect(await res.json()).toMatchObject({ success: false, transaction: '', network: 'eip155:8453' })
  })

  it('/settle answers on the rail that was named', async () => {
    const res = await post('/settle', await body('eip155:5042', ARC_USDC))
    const out = (await res.json()) as { network: string; errorReason: string }
    expect(out.network).toBe('eip155:5042')
    expect(out.errorReason).toContain('no relayer key')
  })

  const limitsWith = (over: Partial<Limits>): Limits => {
    const open = async () => true
    return { verifyCaller: open, settleCaller: open, ...over }
  }

  it('a caller over its limit gets a 429 that says nothing was sent', async () => {
    const limits = limitsWith({ verifyCaller: async () => false, settleCaller: async () => false })
    const payload = await body('eip155:196', USDG)
    const verified = await post('/verify', payload, { ...rails(), limits })
    expect(verified.status).toBe(429)
    expect(verified.headers.get('retry-after')).toBe('60')
    expect(await verified.json()).toMatchObject({ isValid: false })
    const settled = await post('/settle', payload, { ...rails(), limits })
    expect(settled.status).toBe(429)
    expect(await settled.json()).toMatchObject({ success: false, transaction: '' })
  })

  const railsAsking = (admits: (payer: string) => Promise<boolean>): AppDeps => {
    const base = rails()
    return { ...base, networks: base.networks.map((n) => ({ ...n, admits })) }
  }

  it('/verify refuses a payer near its cap, before the seller does the work', async () => {
    const res = await post('/verify', await body('eip155:196', USDG), railsAsking(async () => false))
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ isValid: false })
  })

  it('/settle passes on a refusal by the queue as a definite one', async () => {
    const base = rails()
    const broadcast = async () => ({ ok: false as const, reason: 'over its settlement limit' })
    const networks = base.networks.map((n) => ({ ...n, broadcast }))
    const res = await post('/settle', await body('eip155:196', USDG), { ...base, networks })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: false, transaction: '', errorReason: 'over its settlement limit' })
  })

  it('an invalid payment never reaches the queue', async () => {
    const asked: string[] = []
    const real = await body('eip155:196', USDG)
    const forged = { ...real, paymentPayload: { ...real.paymentPayload,
      payload: { ...real.paymentPayload.payload, signature: `0x${'11'.repeat(64)}1b` } } }
    const res = await post('/verify', forged, railsAsking(async (p) => { asked.push(p); return true }))
    expect(await res.json()).toMatchObject({ isValid: false, invalidReason: 'invalid signature' })
    expect(asked).toEqual([])
  })

  it('/supported advertises both kinds', async () => {
    const res = await get('/supported')
    const out = (await res.json()) as { kinds: unknown[]; signers: unknown }
    expect(out.kinds).toEqual([
      { x402Version: 2, scheme: 'exact', network: 'eip155:196' },
      { x402Version: 2, scheme: 'exact', network: 'eip155:5042' },
    ])
    expect(out.signers).toEqual({})
  })

  it('one relayer across both rails is one wildcard entry; two are named apart', async () => {
    const shared = await get('/supported', rails({ 'eip155:196': RELAYER, 'eip155:5042': RELAYER }))
    expect(((await shared.json()) as { signers: unknown }).signers).toEqual({ 'eip155:*': [RELAYER] })

    const arcOnly = `0x${'66'.repeat(20)}`
    const split = await get('/supported', rails({ 'eip155:196': RELAYER, 'eip155:5042': arcOnly }))
    expect(((await split.json()) as { signers: unknown }).signers).toEqual({
      'eip155:196': [RELAYER],
      'eip155:5042': [arcOnly],
    })
  })

  /*
   * The flat fields are the USDG rail's, unchanged: monitors read `relayerEth`
   * and the status page reads `network`, and a rail was added, not swapped.
   */
  it('/status keeps its old shape for the first rail and lists them all', async () => {
    const res = await get('/status', rails({ 'eip155:196': RELAYER }))
    const out = (await res.json()) as {
      network: string
      relayerEth: string
      networks: { network: string; assetSymbol: string; settlement: string; gasSymbol: string }[]
    }
    expect(out.network).toBe('eip155:196')
    expect(out.relayerEth).toBe('1')
    expect(out.networks.map((n) => n.network)).toEqual(['eip155:196', 'eip155:5042'])
    expect(out.networks.map((n) => n.assetSymbol)).toEqual(['USDG', 'USDC'])
    expect(out.networks.map((n) => n.gasSymbol)).toEqual(['OKB', 'USDC'])
    expect(out.networks.every((n) => n.settlement === 'verify-only')).toBe(true)
  })

  it('/healthz reports settlement per rail', async () => {
    const res = await get('/healthz')
    expect(await res.json()).toMatchObject({
      ok: true,
      networks: [
        { network: 'eip155:196', settlement: 'verify-only' },
        { network: 'eip155:5042', settlement: 'verify-only' },
      ],
    })
  })
})

describe('bringing the rails up', () => {
  const configs = loadConfigs({ NETWORKS: BOTH })
  const railOf = (cfg: (typeof configs)[number]): NetworkDeps =>
    ({ cfg, publicClient: {}, broadcast: null, domain: {}, relayerAddress: null }) as unknown as NetworkDeps

  it('builds the rails again for every request, because a client must not outlive one', async () => {
    let built = 0
    const build = async (cfg: (typeof configs)[number]) => {
      built += 1
      return railOf(cfg)
    }
    await bringUpRails(build, configs)
    await bringUpRails(build, configs)
    expect(built).toBe(4)
  })

  /*
   * An Arc RPC refusing connections is not a reason to stop settling USDG.
   * The rail that answered serves; the one that did not is named, and is
   * tried again on the next request.
   */
  it('serves the rails that answered, names the ones that did not, and retries them', async () => {
    let arcAttempts = 0
    const build = async (cfg: (typeof configs)[number]) => {
      if (cfg.networkKey !== 'arc-mainnet') return railOf(cfg)
      arcAttempts += 1
      if (arcAttempts === 1) throw new Error('fetch failed')
      return railOf(cfg)
    }

    const first = await bringUpRails(build, configs)
    expect(first.networks.map((n) => n.cfg.network)).toEqual(['eip155:196'])
    expect(first.failures).toEqual([{ networkKey: 'arc-mainnet', reason: 'fetch failed' }])

    const second = await bringUpRails(build, configs)
    expect(second.networks.map((n) => n.cfg.network)).toEqual(['eip155:196', 'eip155:5042'])
    expect(arcAttempts).toBe(2)
  })

  it('every rail failing is an outage, and the caller can see it is', async () => {
    const out = await bringUpRails(async () => {
      throw new Error('no RPC answered')
    }, configs)
    expect(out.networks).toEqual([])
    expect(out.failures.map((f) => f.networkKey)).toEqual(['xlayer', 'arc-mainnet'])
  })
})

describe('a refusal names the rail it came from', () => {
  it('an asset that belongs to the other chain is refused by network, not by "this facilitator"', async () => {
    const { verifyPayment } = await import('../src/payments.js')
    const { requirementsSchema, paymentPayloadSchema } = await import('../src/payments.js')
    const [, arc] = loadConfigs({ NETWORKS: BOTH })
    const accepted = {
      scheme: 'exact',
      network: 'eip155:5042',
      amount: '1000',
      payTo: `0x${'22'.repeat(20)}`,
      // USDG, on the Arc rail: a real mistake, and the reason has to say which
      // chain refused it now that one origin serves two.
      asset: USDG,
    }
    const outcome = await verifyPayment(
      {} as never,
      { name: 'USDC', version: '2', chainId: 5042, verifyingContract: ARC_USDC as `0x${string}` },
      arc!,
      paymentPayloadSchema.parse({
        x402Version: 2,
        accepted,
        payload: {
          signature: `0x${'11'.repeat(65)}`,
          authorization: {
            from: `0x${'33'.repeat(20)}`, to: accepted.payTo, value: '1000',
            validAfter: '0', validBefore: '9999999999', nonce: `0x${'44'.repeat(32)}`,
          },
        },
      }),
      requirementsSchema.parse(accepted),
    )
    expect(outcome.invalidReason).toBe('unsupported asset; eip155:5042 settles USDC only')
  })
})
