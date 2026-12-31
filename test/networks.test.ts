import { describe, expect, it } from 'vitest'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex, PublicClient, WalletClient } from 'viem'
import { loadConfig } from '../src/config.js'
import { NETWORKS } from '../src/networks.js'
import { feeOverrides } from '../src/fees.js'
import { assertAsset } from '../src/boot.js'
import { TRANSFER_WITH_AUTHORIZATION_TYPES, type Authorization, type Eip712Domain } from '../src/eip3009.js'
import { paymentPayloadSchema, requirementsSchema, verifyPayment } from '../src/payments.js'
import { settlePayment } from '../src/settle.js'

const GWEI = 1_000_000_000n
const ARC_USDC = '0x3600000000000000000000000000000000000000'
const USDG = '0x4ae46a509f6b1d9056937ba4500cb143933d2dc8'

describe('network presets', () => {
  it('arc-testnet carries everything the facilitator needs to settle there', () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    expect(cfg.CHAIN_ID).toBe(5042002)
    expect(cfg.network).toBe('eip155:5042002')
    expect(cfg.RPC_URL).toBe('https://rpc.testnet.arc.io')
    expect(cfg.ASSET_ADDRESS.toLowerCase()).toBe(ARC_USDC)
    expect(cfg.ASSET_SYMBOL).toBe('USDC')
    expect(cfg.ASSET_DECIMALS).toBe(6)
    // Pinned so no cold isolate rediscovers it: docs.arc.io gives name USDC,
    // version 2 for the token at 0x3600…0000.
    expect(cfg.TOKEN_NAME).toBe('USDC')
    expect(cfg.TOKEN_VERSION).toBe('2')
  })

  /*
   * Gas on Arc is USDC, not ether, and the mempool drops anything priced under
   * 20 Gwei. Both facts are network data, not code branches.
   */
  it('arc-testnet prices gas in USDC and carries the 20 Gwei floor', () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    expect(cfg.NATIVE).toEqual({ name: 'USD Coin', symbol: 'USDC', decimals: 18 })
    expect(cfg.MIN_MAX_FEE_WEI).toBe(20n * GWEI)
    expect(cfg.PRIORITY_FEE_WEI).toBe(0n)
  })

  it('arc-mainnet is the same rail on the live chain', () => {
    const cfg = loadConfig({ NETWORK: 'arc-mainnet' })
    expect(cfg.CHAIN_ID).toBe(5042)
    expect(cfg.network).toBe('eip155:5042')
    // Not rpc.mainnet.arc.io: that endpoint answers a laptop in 200ms and
    // times out from Cloudflare's egress, which is where this runs.
    expect(cfg.RPC_URL).toBe('https://rpc.drpc.mainnet.arc.io')
    expect(cfg.RPC_URL_BACKUPS).toContain('https://rpc.blockdaemon.mainnet.arc.io')
    expect(cfg.ASSET_ADDRESS.toLowerCase()).toBe(ARC_USDC)
    expect(cfg.ASSET_SYMBOL).toBe('USDC')
    // Proven against the live contract on 16 Sep 2026 with check:token.
    expect(cfg.TOKEN_NAME).toBe('USDC')
    expect(cfg.TOKEN_VERSION).toBe('2')
    expect(cfg.MIN_MAX_FEE_WEI).toBe(20n * GWEI)
  })

  /*
   * Testnet has nothing competing for a block, so a zero tip is right there.
   * Mainnet does: the tip decides inclusion, and the node prices it from real
   * load. Pinning zero on a full chain is how a settlement sits unconfirmed.
   */
  it('leaves the mainnet tip to the node and pins it to zero on testnet', () => {
    expect(loadConfig({ NETWORK: 'arc-mainnet' }).PRIORITY_FEE_WEI).toBeNull()
    expect(loadConfig({ NETWORK: 'arc-testnet' }).PRIORITY_FEE_WEI).toBe(0n)
  })

  it('the default network is unchanged: USDG on X Layer, no fee floor', () => {
    const cfg = loadConfig({})
    expect(cfg.networkKey).toBe('xlayer')
    expect(cfg.network).toBe('eip155:196')
    expect(cfg.ASSET_SYMBOL).toBe('USDG')
    expect(cfg.NATIVE.symbol).toBe('OKB')
    // Nothing to floor: the node's own estimate has always priced these.
    expect(cfg.MIN_MAX_FEE_WEI).toBe(0n)
    expect(cfg.PRIORITY_FEE_WEI).toBeNull()
  })

  it('an explicit var beats the preset, so a preset is a default and not a cage', () => {
    const cfg = loadConfig({
      NETWORK: 'arc-testnet',
      RPC_URL: 'https://rpc.blockdaemon.testnet.arc.io',
      MIN_MAX_FEE_GWEI: '25',
    })
    expect(cfg.RPC_URL).toBe('https://rpc.blockdaemon.testnet.arc.io')
    expect(cfg.MIN_MAX_FEE_WEI).toBe(25n * GWEI)
    expect(cfg.CHAIN_ID).toBe(5042002)
  })

  /* The deployed Worker still sets USDG_ADDRESS. Renaming it must not unfund it. */
  it('USDG_ADDRESS still configures the asset', () => {
    const cfg = loadConfig({ USDG_ADDRESS: USDG })
    expect(cfg.ASSET_ADDRESS).toBe(USDG)
  })

  it('an unknown network is refused rather than silently defaulted', () => {
    expect(() => loadConfig({ NETWORK: 'arc-mainnet-someday' })).toThrow(/unknown network/i)
  })

  it('every preset names a chain, an asset and a native currency', () => {
    for (const [key, preset] of Object.entries(NETWORKS)) {
      expect(preset.chainId).toBeGreaterThan(0)
      expect(preset.asset.address).toMatch(/^0x[0-9a-fA-F]{40}$/)
      expect(preset.asset.decimals).toBeGreaterThan(0)
      expect(preset.nativeCurrency.symbol.length, key).toBeGreaterThan(0)
    }
  })
})

describe('assertAsset', () => {
  const client = (symbol: string, decimals: number) =>
    ({
      async readContract({ functionName }: { functionName: string }) {
        if (functionName === 'symbol') return symbol
        if (functionName === 'decimals') return decimals
        throw new Error(`unexpected read: ${functionName}`)
      },
    }) as unknown as PublicClient

  it('accepts the asset the configured network expects', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    await expect(assertAsset(client('USDC', 6), cfg)).resolves.toBeUndefined()
  })

  it('refuses a token that is not the configured one, and says what it found', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    await expect(assertAsset(client('USDG', 6), cfg)).rejects.toThrow(/USDC/)
  })
})

describe('resolveTokenDomain', () => {
  it('uses the preset domain without asking the chain', async () => {
    const { resolveTokenDomain } = await import('../src/boot.js')
    const unreachable = {
      async readContract() {
        throw new Error('the chain must not be consulted when the domain is pinned')
      },
    } as unknown as PublicClient
    expect(await resolveTokenDomain(unreachable, loadConfig({ NETWORK: 'arc-testnet' }))).toEqual({
      name: 'USDC',
      version: '2',
      chainId: 5042002,
      verifyingContract: ARC_USDC,
    })
  })

  /*
   * An address given without a domain is a different token, and inheriting the
   * preset's pinned name would reject every signature it checks. Discovery has
   * to run instead.
   */
  it('falls back to discovery when the asset is overridden without a domain', async () => {
    const { resolveTokenDomain } = await import('../src/boot.js')
    const cfg = loadConfig({ NETWORK: 'arc-testnet', ASSET_ADDRESS: USDG })
    expect(cfg.TOKEN_NAME).toBeUndefined()
    let asked = false
    const client = {
      async readContract({ functionName }: { functionName: string }) {
        asked = true
        if (functionName === 'symbol') return 'USDC'
        if (functionName === 'decimals') return 6
        throw new Error('discovery reached the chain')
      },
    } as unknown as PublicClient
    await expect(resolveTokenDomain(client, cfg)).rejects.toThrow()
    expect(asked).toBe(true)
  })
})

describe('fee overrides', () => {
  const client = (maxFeePerGas: bigint) =>
    ({
      async estimateFeesPerGas() {
        return { maxFeePerGas, maxPriorityFeePerGas: 1n }
      },
    }) as unknown as PublicClient

  it('a network without a floor is left to the node, as before', async () => {
    const cfg = loadConfig({})
    expect(await feeOverrides(client(7n * GWEI), cfg)).toEqual({})
  })

  it('raises an estimate that sits under the floor', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    expect(await feeOverrides(client(1n * GWEI), cfg)).toEqual({
      maxFeePerGas: 20n * GWEI,
      maxPriorityFeePerGas: 0n,
    })
  })

  it('keeps an estimate above the floor: the floor is a minimum, not a price', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    expect(await feeOverrides(client(40n * GWEI), cfg)).toEqual({
      maxFeePerGas: 40n * GWEI,
      maxPriorityFeePerGas: 0n,
    })
  })

  it('on mainnet the floor still applies and the tip is left out', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-mainnet' })
    expect(await feeOverrides(client(1n * GWEI), cfg)).toEqual({ maxFeePerGas: 20n * GWEI })
  })

  /*
   * An unreachable estimate must not cancel the floor. Submitting at the
   * node's default would leave the transaction pending forever on Arc, which
   * is the failure this floor exists to prevent.
   */
  it('falls back to the floor when the estimate is unavailable', async () => {
    const cfg = loadConfig({ NETWORK: 'arc-testnet' })
    const broken = {
      async estimateFeesPerGas() {
        throw new Error('rpc down')
      },
    } as unknown as PublicClient
    expect(await feeOverrides(broken, cfg)).toEqual({
      maxFeePerGas: 20n * GWEI,
      maxPriorityFeePerGas: 0n,
    })
  })
})

describe('settling on Arc', () => {
  const cfg = loadConfig({ NETWORK: 'arc-testnet' })
  const domain: Eip712Domain = {
    name: 'USDC',
    version: '2',
    chainId: 5042002,
    verifyingContract: ARC_USDC as Address,
  }
  const payer = privateKeyToAccount(generatePrivateKey())

  const auth = (): Authorization => {
    const now = Math.floor(Date.now() / 1000)
    return {
      from: payer.address,
      to: `0x${'22'.repeat(20)}` as Address,
      value: 2000n,
      validAfter: BigInt(now - 60),
      validBefore: BigInt(now + 600),
      nonce: `0x${'33'.repeat(32)}` as Hex,
    }
  }

  const sign = (a: Authorization) =>
    payer.signTypedData({
      domain,
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: a,
    })

  const payment = async (a: Authorization) =>
    paymentPayloadSchema.parse({
      x402Version: 2,
      accepted: {
        scheme: 'exact',
        network: 'eip155:5042002',
        amount: String(a.value),
        payTo: a.to,
        asset: ARC_USDC,
      },
      payload: {
        signature: await sign(a),
        authorization: {
          from: a.from,
          to: a.to,
          value: String(a.value),
          validAfter: String(a.validAfter),
          validBefore: String(a.validBefore),
          nonce: a.nonce,
        },
      },
    })

  const requirements = (a: Authorization) =>
    requirementsSchema.parse({
      scheme: 'exact',
      network: 'eip155:5042002',
      amount: String(a.value),
      payTo: a.to,
      asset: ARC_USDC,
    })

  const publicClient = (balance = 10_000n) =>
    ({
      async readContract({ functionName }: { functionName: string }) {
        if (functionName === 'authorizationState') return false
        if (functionName === 'balanceOf') return balance
        throw new Error(`unexpected read: ${functionName}`)
      },
      async estimateFeesPerGas() {
        return { maxFeePerGas: 1n * GWEI, maxPriorityFeePerGas: 1n }
      },
      async waitForTransactionReceipt() {
        return { status: 'success' }
      },
    }) as unknown as PublicClient

  it('verifies an Arc payment against the USDC domain', async () => {
    const a = auth()
    const out = await verifyPayment(publicClient(), domain, cfg, await payment(a), requirements(a))
    expect(out).toEqual({ isValid: true, payer: payer.address })
  })

  it('names USDC, not USDG, when the payer cannot cover it', async () => {
    const a = auth()
    const out = await verifyPayment(publicClient(1n), domain, cfg, await payment(a), requirements(a))
    expect(out.invalidReason).toBe('insufficient USDC balance')
  })

  it('submits with the Arc fee floor applied', async () => {
    const a = auth()
    let seen: Record<string, unknown> | null = null
    const wallet = {
      account: { address: `0x${'44'.repeat(20)}` },
      chain: undefined,
      async writeContract(args: Record<string, unknown>) {
        seen = args
        return `0x${'ab'.repeat(32)}`
      },
    } as unknown as WalletClient

    const out = await settlePayment(publicClient(), wallet, cfg, await payment(a))
    expect(out.success).toBe(true)
    expect(seen).toMatchObject({ maxFeePerGas: 20n * GWEI, maxPriorityFeePerGas: 0n })
    expect(seen).toMatchObject({ address: ARC_USDC })
  })
})
