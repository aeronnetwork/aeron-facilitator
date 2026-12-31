import { BaseError } from 'viem'

/**
 * An error in words that may leave this service. viem's full message carries
 * the RPC URL, and a keyed endpoint has its key in the URL.
 */
export function publicReason(err: unknown, otherwise: string): string {
  if (err instanceof BaseError) return err.shortMessage
  return err instanceof Error ? err.message : otherwise
}
