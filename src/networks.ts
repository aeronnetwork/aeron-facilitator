/**
 * The chains this facilitator can settle on, as data.
 *
 * Everything that differs between them — the token, its EIP-712 domain, what
 * gas is denominated in, what the mempool demands — lives here rather than in
 * a branch. Adding a chain is adding an entry; moving to one is setting
 * NETWORK. Any field can still be overridden by an explicit var, so a preset
 * is a default and not a cage.
 */

const GWEI = 1_000_000_000n

export type AssetPreset = {
  readonly address: string
  readonly symbol: string
  readonly decimals: number
  /**
   * The token's EIP-712 domain, pinned. Discovery costs four RPC calls on
   * every cold isolate; a pinned pair costs none. `npm run check:token`
   * proves a pair against the contract before it is written down here.
   */
  readonly tokenName: string
  readonly tokenVersion: string
}

export type NativeCurrency = {
  readonly name: string
  readonly symbol: string
  readonly decimals: number
}

export type NetworkPreset = {
  readonly chainId: number
  readonly chainName: string
  readonly rpcUrl: string
  /** Tried in turn when rpcUrl fails, so one provider outage is not an outage. */
  readonly backupRpcUrls: readonly string[]
  readonly explorer: string
  /** Multicall3, where its presence on the chain has been checked. */
  readonly multicall3?: string
  readonly asset: AssetPreset
  /** What gas is paid in. On Arc this is the same dollar as the asset. */
  readonly nativeCurrency: NativeCurrency
  /** Lowest maxFeePerGas the mempool accepts; 0n means the node decides. */
  readonly minMaxFeePerGasWei: bigint
  /** Tip to attach, or null to leave it to the node. */
  readonly priorityFeePerGasWei: bigint | null
}

export const NETWORKS: Readonly<Record<string, NetworkPreset>> = {
  /*
   * X Layer (OKX), an EVM L2 with one-second blocks. Gas is OKB. The USDG
   * address is the one OKX lists in its payments docs; `check:token` proved
   * the pinned domain against the contract's DOMAIN_SEPARATOR on 31 Dec 2026.
   * https://web3.okx.com/onchainos/dev-docs/payments/supported-networks
   */
  xlayer: {
    chainId: 196,
    chainName: 'X Layer',
    rpcUrl: 'https://rpc.xlayer.tech',
    backupRpcUrls: ['https://xlayerrpc.okx.com'],
    explorer: 'https://www.oklink.com/x-layer',
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    asset: {
      address: '0x4ae46a509f6b1d9056937ba4500cb143933d2dc8',
      symbol: 'USDG',
      decimals: 6,
      tokenName: 'Global Dollar',
      tokenVersion: '1',
    },
    nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
    minMaxFeePerGasWei: 0n,
    priorityFeePerGasWei: null,
  },

  /*
   * Arc (Circle). USDC is the native asset and the gas supply both, exposed to
   * contracts through an ERC-20 interface at a protocol address. Two
   * consequences the rest of the code has to respect: the relayer's gas budget
   * is a USDC balance, and the mempool silently holds anything priced under
   * 20 Gwei — a transaction that never lands and never fails.
   * https://docs.arc.io/integrate/relayers-and-paymasters/eip-3009-relayer
   */
  'arc-testnet': {
    chainId: 5042002,
    chainName: 'Arc Testnet',
    rpcUrl: 'https://rpc.testnet.arc.io',
    backupRpcUrls: ['https://rpc.drpc.testnet.arc.io', 'https://rpc.blockdaemon.testnet.arc.io'],
    explorer: 'https://testnet.arcscan.app',
    asset: {
      address: '0x3600000000000000000000000000000000000000',
      symbol: 'USDC',
      decimals: 6,
      tokenName: 'USDC',
      tokenVersion: '2',
    },
    nativeCurrency: { name: 'USD Coin', symbol: 'USDC', decimals: 18 },
    minMaxFeePerGasWei: 20n * GWEI,
    priorityFeePerGasWei: 0n,
  },

  /*
   * Arc mainnet, live since 16 Sep 2026. Every value below was read from the
   * chain that day rather than from the announcement: `check:token` proved the
   * token at 0x3600…0000 reports USDC with 6 decimals and that its
   * DOMAIN_SEPARATOR matches name "USDC", version "2" at chain 5042.
   */
  'arc-mainnet': {
    chainId: 5042,
    chainName: 'Arc',
    /*
     * Not Arc's own rpc.mainnet.arc.io. That endpoint answers a laptop in
     * 200ms and times out from Cloudflare's shared egress — /verify took 20s
     * and returned 503 from the edge while the same calls were instant
     * locally. Both mirrors below answered from the edge in about a second.
     */
    rpcUrl: 'https://rpc.drpc.mainnet.arc.io',
    backupRpcUrls: ['https://rpc.blockdaemon.mainnet.arc.io', 'https://rpc.mainnet.arc.io'],
    explorer: 'https://explorer.arc.io',
    asset: {
      address: '0x3600000000000000000000000000000000000000',
      symbol: 'USDC',
      decimals: 6,
      tokenName: 'USDC',
      tokenVersion: '2',
    },
    nativeCurrency: { name: 'USD Coin', symbol: 'USDC', decimals: 18 },
    minMaxFeePerGasWei: 20n * GWEI,
    /*
     * Unlike testnet, the tip is left to the node. Blocks at launch were
     * running 28.5M of 30M gas, and on a chain that full a pinned zero tip is
     * how a settlement sits unconfirmed; eth_maxPriorityFeePerGas prices it
     * against real load instead.
     */
    priorityFeePerGasWei: null,
  },
}

export const DEFAULT_NETWORK = 'xlayer'

export function resolveNetwork(key: string): NetworkPreset {
  const preset = NETWORKS[key]
  if (!preset) {
    throw new Error(`unknown network "${key}"; known: ${Object.keys(NETWORKS).join(', ')}`)
  }
  return preset
}
