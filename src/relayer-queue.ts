import type { Hex } from 'viem'
import type { Authorization } from './eip3009.js'
import { publicReason } from './reason.js'

/**
 * One queue in front of the relayer's nonce.
 *
 * Two settlements that ask the chain for a nonce at the same moment get the
 * same answer, and the chain keeps one of them. So the last hop - take a
 * nonce, sign, send - happens one payment at a time. Everything slower, such
 * as estimating gas and waiting for the receipt, stays outside the queue.
 */

export type Broadcast =
  | { readonly ok: true; readonly hash: Hex }
  /** Proof that nothing left the relayer, so the payer kept their money. */
  | { readonly ok: false; readonly reason: string }

/** The part of Durable Object storage used here. */
export type QueueStore = {
  get<T>(key: string): Promise<T | undefined>
  put(entries: Record<string, unknown>): Promise<void>
  delete(keys: string[]): Promise<unknown>
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
}

/**
 * - `rejected`: the node refused it. Nothing was sent.
 * - `nonce-taken`: another transaction holds this nonce.
 * - `unknown`: no answer. It may have been received.
 */
export type SendFailure = {
  readonly kind: 'rejected' | 'nonce-taken' | 'unknown'
  readonly reason: string
}

export type RelayerChain<Tx> = {
  /** Price the transfer. Throws when the chain would revert it. */
  prepare(): Promise<Tx>
  transactionCount(): Promise<number>
  sign(tx: Tx, nonce: number): Promise<{ readonly raw: Hex; readonly hash: Hex }>
  send(raw: Hex): Promise<SendFailure | null>
  isKnown(hash: Hex): Promise<boolean>
}

export type RelayerQueue = {
  submit<Tx>(auth: Authorization, chain: RelayerChain<Tx>): Promise<Broadcast>
}

/** Callers allow 90s for a settle, and the receipt may take 60s of it. */
export const MAX_QUEUE_WAIT_MS = 15_000
/** How long the chain's count may stand still before our own is given up. */
export const STALL_MS = 30_000
/** How long a sent authorization is remembered. */
export const AUTH_TTL_MS = 10 * 60_000

const PRUNE_EVERY_MS = 60_000
const MAX_ATTEMPTS = 3
const NONCE_KEY = 'nonce'
const AUTH_PREFIX = 'auth:'

export type NonceState = {
  /** The nonce the next transaction takes. */
  readonly next: number
  /** The count the chain last reported, and when it last moved. */
  readonly seen: number
  readonly movedAt: number
}

type SentAuthorization = { readonly hash: Hex; readonly at: number }

/**
 * The chain's count lags behind what we just sent, so ours leads. But a
 * transaction the network dropped leaves a gap that nothing after it can
 * cross, and then the chain's count stops: that is when to start from it again.
 */
export function chooseNonce(state: NonceState | undefined, count: number, now: number): NonceState {
  if (!state || state.next <= count) return { next: count, seen: count, movedAt: now }
  if (count > state.seen) return { next: state.next, seen: count, movedAt: now }
  if (now - state.movedAt > STALL_MS) return { next: count, seen: count, movedAt: now }
  return state
}

/**
 * Every signed field is in the key. A payer can sign two transfers with one
 * nonce, and answering the second with the hash of the first would tell its
 * merchant they were paid.
 */
const authKey = (a: Authorization): string =>
  `${AUTH_PREFIX}${[a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce].join(':').toLowerCase()}`

const messageOf = (err: unknown): string => publicReason(err, 'settlement failed')

export function createRelayerQueue(store: QueueStore, now: () => number = Date.now): RelayerQueue {
  let tail: Promise<unknown> = Promise.resolve()
  let prunedAt = now()

  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const run = tail.then(job)
    tail = run.catch(() => undefined)
    return run
  }

  async function alreadySent(key: string): Promise<Broadcast | null> {
    const sent = await store.get<SentAuthorization>(key)
    return sent && now() - sent.at <= AUTH_TTL_MS ? { ok: true, hash: sent.hash } : null
  }

  async function prune(): Promise<void> {
    if (now() - prunedAt < PRUNE_EVERY_MS) return
    prunedAt = now()
    const all = await store.list<SentAuthorization>({ prefix: AUTH_PREFIX })
    const old = [...all].filter(([, sent]) => now() - sent.at > AUTH_TTL_MS).map(([key]) => key)
    // Durable Object storage deletes at most 128 keys at once.
    for (let i = 0; i < old.length; i += 128) await store.delete(old.slice(i, i + 128))
  }

  async function sendNext<Tx>(key: string, tx: Tx, chain: RelayerChain<Tx>): Promise<Broadcast> {
    let floor = 0
    let reason = 'settlement failed'
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const count = Math.max(await chain.transactionCount(), floor)
      const state = chooseNonce(await store.get<NonceState>(NONCE_KEY), count, now())
      const { raw, hash } = await chain.sign(tx, state.next)

      // Written before sending: if this object dies in between, a retry finds
      // the hash instead of sending the transfer a second time.
      await store.put({
        [NONCE_KEY]: { ...state, next: state.next + 1 },
        [key]: { hash, at: now() } satisfies SentAuthorization,
      })
      const failure = await chain.send(raw)
      if (!failure || failure.kind === 'unknown') return { ok: true, hash }
      if (failure.kind === 'nonce-taken' && (await chain.isKnown(hash))) return { ok: true, hash }

      await store.delete([key])
      await store.put({ [NONCE_KEY]: state })
      reason = failure.reason
      if (failure.kind === 'rejected') break
      floor = state.next + 1
    }
    return { ok: false, reason }
  }

  return {
    async submit(auth, chain) {
      const key = authKey(auth)
      const queuedAt = now()
      const sent = await alreadySent(key)
      if (sent) return sent

      let tx
      try {
        tx = await chain.prepare()
      } catch (err) {
        // A copy of this payment may have landed meanwhile, which reverts ours.
        return (await alreadySent(key)) ?? { ok: false, reason: messageOf(err) }
      }

      return inTurn(async () => {
        const copy = await alreadySent(key)
        if (copy) return copy
        if (now() - queuedAt > MAX_QUEUE_WAIT_MS) {
          return { ok: false, reason: 'the relayer is busy; nothing was sent, try again' }
        }
        await prune()
        try {
          return await sendNext(key, tx, chain)
        } catch (err) {
          // sendNext reports a failed send itself. A throw came from reading
          // the count or signing, or from isKnown after a send.
          const maybeSent = await alreadySent(key)
          return maybeSent ?? { ok: false, reason: messageOf(err) }
        }
      })
    },
  }
}
