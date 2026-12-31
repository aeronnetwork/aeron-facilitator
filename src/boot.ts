import type { Address, PublicClient } from 'viem'
import { TOKEN_ABI } from './abi.js'
import type { AppConfig } from './config.js'
import type { Eip712Domain } from './eip3009.js'
import { resolveDomain } from './payments.js'

/**
 * Establish the token's EIP-712 domain.
 *
 * Discovering it costs four RPC calls, and a Worker pays them again on every
 * cold isolate - enough, across Cloudflare's edge, to trip the public RPC's
 * rate limit and take the service down. So a pinned TOKEN_NAME/TOKEN_VERSION
 * pair short-circuits the whole thing. Without them we fall back to
 * discovery, which is what local development and `check:token` use.
 */
export async function resolveTokenDomain(
  publicClient: PublicClient,
  cfg: AppConfig,
): Promise<Eip712Domain> {
  const verifyingContract = cfg.ASSET_ADDRESS as Address
  if (cfg.TOKEN_NAME && cfg.TOKEN_VERSION) {
    return {
      name: cfg.TOKEN_NAME,
      version: cfg.TOKEN_VERSION,
      chainId: cfg.CHAIN_ID,
      verifyingContract,
    }
  }
  await assertAsset(publicClient, cfg)
  return resolveDomain(publicClient, cfg)
}

/** Prove the configured address really is the asset this network expects. */
export async function assertAsset(publicClient: PublicClient, cfg: AppConfig): Promise<void> {
  const address = cfg.ASSET_ADDRESS as Address
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address, abi: TOKEN_ABI, functionName: 'symbol' }),
    publicClient.readContract({ address, abi: TOKEN_ABI, functionName: 'decimals' }),
  ])
  if (symbol !== cfg.ASSET_SYMBOL || decimals !== cfg.ASSET_DECIMALS) {
    throw new Error(
      `token sanity check failed on ${cfg.CHAIN_NAME}: expected ${cfg.ASSET_SYMBOL} ` +
        `with ${cfg.ASSET_DECIMALS} decimals at ${address}, got symbol=${symbol} decimals=${decimals}`,
    )
  }
}
