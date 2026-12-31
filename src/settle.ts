import type { Address, Hex, PublicClient, WalletClient } from 'viem'
import { TOKEN_ABI } from './abi.js'
import { splitSignature } from './eip3009.js'
import { toAuthorization, type PaymentPayload } from './payments.js'
import { feeOverrides } from './fees.js'
import type { AppConfig } from './config.js'

export type SettleOutcome = {
  readonly success: boolean
  readonly transaction: Hex | null
  readonly errorReason?: string
}

/**
 * Submit transferWithAuthorization with the relayer paying gas. Funds move
 * payer -> payTo directly; the relayer never holds them.
 */
export async function settlePayment(
  publicClient: PublicClient,
  walletClient: WalletClient | null,
  cfg: AppConfig,
  payment: PaymentPayload,
): Promise<SettleOutcome> {
  if (!walletClient || !walletClient.account) {
    return { success: false, transaction: null, errorReason: 'settlement disabled: no relayer key configured' }
  }
  /*
   * Broadcasting and waiting are two failures, not one.
   *
   * An error before the transfer is broadcast proves the payer kept their
   * money: nothing was submitted and the authorization's nonce is untouched.
   * An error after it proves nothing at all — the relayer has already put
   * transferWithAuthorization on the wire, and a receipt wait that times out
   * says only that we stopped watching, not that it failed to land.
   *
   * Reporting the second as `transaction: null` collapses them, and a caller
   * reading that tells its payer they were not charged while the transfer
   * settles seconds later. So the hash goes back either way: a caller holding
   * one can resolve it against the chain, and the nonce is the tiebreaker.
   */
  let hash: Hex
  try {
    const auth = toAuthorization(payment)
    const { v, r, s } = splitSignature(payment.payload.signature as Hex)
    // Pricing is part of broadcasting: a fee under the chain's floor leaves
    // the transfer pending rather than failing, so it belongs inside the
    // "nothing left the relayer" guard below.
    const fees = await feeOverrides(publicClient, cfg)
    hash = await walletClient.writeContract({
      ...fees,
      address: cfg.ASSET_ADDRESS as Address,
      abi: TOKEN_ABI,
      functionName: 'transferWithAuthorization',
      args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, v, r, s],
      chain: walletClient.chain,
      account: walletClient.account,
    })
  } catch (err) {
    // Nothing left the relayer. This is the one failure we may call definite.
    return {
      success: false,
      transaction: null,
      errorReason: err instanceof Error ? err.message : 'settlement failed',
    }
  }

  try {
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 })
    if (receipt.status !== 'success') {
      return { success: false, transaction: hash, errorReason: 'transaction reverted' }
    }
    return { success: true, transaction: hash }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'receipt unavailable'
    return {
      success: false,
      transaction: hash,
      errorReason: `${reason}; transaction ${hash} was broadcast and its outcome is unresolved`,
    }
  }
}
