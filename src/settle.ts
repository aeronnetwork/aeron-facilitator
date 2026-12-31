import type { Hex, PublicClient } from 'viem'
import type { PaymentPayload } from './payments.js'
import { publicReason } from './reason.js'
import type { Broadcaster } from './relayer.js'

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
  broadcast: Broadcaster | null,
  payment: PaymentPayload,
): Promise<SettleOutcome> {
  if (!broadcast) {
    return { success: false, transaction: null, errorReason: 'settlement disabled: no relayer key configured' }
  }
  /*
   * Broadcasting and waiting are two failures, not one.
   *
   * A refusal from the queue proves the payer kept their money: nothing was
   * submitted and the authorization's nonce is untouched. An error after the
   * broadcast proves nothing at all — transferWithAuthorization is already on
   * the wire, and a receipt wait that times out says only that we stopped
   * watching, not that it failed to land.
   *
   * Reporting the second as `transaction: null` collapses them, and a caller
   * reading that tells its payer they were not charged while the transfer
   * settles seconds later. So the hash goes back either way: a caller holding
   * one can resolve it against the chain, and the nonce is the tiebreaker.
   *
   * A broadcast that throws is neither. The queue never answered, so nothing
   * is known, and the error goes up to become a 503 rather than a verdict.
   */
  const sent = await broadcast(payment)
  if (!sent.ok) return { success: false, transaction: null, errorReason: sent.reason }

  const { hash } = sent
  try {
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 })
    if (receipt.status !== 'success') {
      return { success: false, transaction: hash, errorReason: 'transaction reverted' }
    }
    return { success: true, transaction: hash }
  } catch (err) {
    const reason = publicReason(err, 'receipt unavailable')
    return {
      success: false,
      transaction: hash,
      errorReason: `${reason}; transaction ${hash} was broadcast and its outcome is unresolved`,
    }
  }
}
