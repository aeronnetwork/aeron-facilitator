import type { PublicClient } from 'viem'
import type { AppConfig } from './config.js'

export type FeeOverrides = {
  readonly maxFeePerGas?: bigint
  readonly maxPriorityFeePerGas?: bigint
}

/**
 * Price a settlement for a chain that enforces a floor.
 *
 * Arc's mempool holds anything priced under 20 Gwei instead of rejecting it:
 * the transaction neither lands nor fails, and the payer is left with an
 * authorization that looks pending forever. viem's estimate does not know
 * about the floor, so we raise it here. On a chain with no floor configured
 * this returns nothing and the node keeps pricing, exactly as before.
 */
export async function feeOverrides(
  publicClient: PublicClient,
  cfg: AppConfig,
): Promise<FeeOverrides> {
  const floor = cfg.MIN_MAX_FEE_WEI
  const tip = cfg.PRIORITY_FEE_WEI
  if (floor === 0n && tip === null) return {}

  const estimated = await estimateMaxFee(publicClient)
  const maxFeePerGas = estimated !== null && estimated > floor ? estimated : floor
  return {
    ...(maxFeePerGas > 0n ? { maxFeePerGas } : {}),
    ...(tip === null ? {} : { maxPriorityFeePerGas: tip }),
  }
}

/**
 * A failed estimate must not cancel the floor: submitting at the node's
 * default is the pending-forever case this exists to prevent.
 */
async function estimateMaxFee(publicClient: PublicClient): Promise<bigint | null> {
  try {
    const fees = await publicClient.estimateFeesPerGas()
    return fees.maxFeePerGas ?? null
  } catch {
    return null
  }
}
