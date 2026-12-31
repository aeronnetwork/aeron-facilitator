import { describe, expect, it } from 'vitest'
import type { Hex } from 'viem'
import {
  AUTH_TTL_MS, chooseNonce, createRelayerQueue, MAX_QUEUE_WAIT_MS, STALL_MS,
  type QueueStore, type RelayerChain, type SendFailure,
} from '../src/relayer-queue.js'
import type { Authorization } from '../src/eip3009.js'

const auth = (n: number, over: Partial<Authorization> = {}): Authorization => ({
  from: `0x${'11'.repeat(20)}`,
  to: `0x${'22'.repeat(20)}`,
  value: 1000n,
  validAfter: 0n,
  validBefore: 9_999_999_999n,
  nonce: `0x${n.toString(16).padStart(64, '0')}`,
  ...over,
})

function memoryStore(): QueueStore & { size(): number } {
  const map = new Map<string, unknown>()
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (entries) => void Object.entries(entries).forEach(([k, v]) => map.set(k, v)),
    delete: async (keys) => void keys.forEach((k) => map.delete(k)),
    list: async <T>({ prefix }: { prefix: string }) =>
      new Map([...map].filter(([k]) => k.startsWith(prefix))) as Map<string, T>,
    size: () => map.size,
  }
}

const tick = () => new Promise((r) => setTimeout(r, 1))

/** A node whose transaction count lags behind what it was sent. */
function fakeChain(opts: { count?: number; failures?: (SendFailure | null)[]; known?: boolean } = {}) {
  const sent: number[] = []
  const failures = [...(opts.failures ?? [])]
  let inFlight = 0
  let widest = 0
  const state = { count: opts.count ?? 5 }
  const chain: RelayerChain<string> = {
    prepare: async () => 'tx',
    transactionCount: async () => { await tick(); return state.count },
    sign: async (_tx, nonce) => ({ raw: `0x${nonce.toString(16)}` as Hex, hash: `0xhash${nonce}` as Hex }),
    send: async (raw) => {
      widest = Math.max(widest, ++inFlight)
      await tick()
      inFlight--
      const failure = failures.shift()
      if (failure) return failure
      sent.push(Number(raw))
      return null
    },
    isKnown: async () => opts.known ?? false,
  }
  return { chain, sent, state, widest: () => widest }
}

describe('relayer queue', () => {
  it('gives fifty settlements at once fifty different nonces, one at a time', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore())
    const out = await Promise.all(Array.from({ length: 50 }, (_, i) => queue.submit(auth(i), node.chain)))
    expect(out.every((o) => o.ok)).toBe(true)
    expect(node.sent).toEqual(Array.from({ length: 50 }, (_, i) => 5 + i))
    expect(node.widest()).toBe(1)
  })

  it('remembers the nonce when the object is restarted before the node catches up', async () => {
    const node = fakeChain()
    const store = memoryStore()
    await createRelayerQueue(store).submit(auth(1), node.chain)
    await createRelayerQueue(store).submit(auth(2), node.chain)
    expect(node.sent).toEqual([5, 6])
  })

  it('sends one authorization once, and answers a copy with the same hash', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore())
    const [a, b] = await Promise.all([queue.submit(auth(1), node.chain), queue.submit(auth(1), node.chain)])
    expect(a).toEqual(b)
    expect(node.sent).toEqual([5])
  })

  it('never answers a payment with the hash of a different one that shares its nonce', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore())
    const cheap = await queue.submit(auth(1, { value: 1n }), node.chain)
    const dear = await queue.submit(auth(1, { value: 1_000_000n }), node.chain)
    expect(cheap).not.toEqual(dear)
  })

  it('a rejected send frees its nonce and can be retried', async () => {
    const node = fakeChain({ failures: [{ kind: 'rejected', reason: 'insufficient funds' }] })
    const queue = createRelayerQueue(memoryStore())
    expect(await queue.submit(auth(1), node.chain)).toEqual({ ok: false, reason: 'insufficient funds' })
    expect((await queue.submit(auth(1), node.chain)).ok).toBe(true)
    expect(node.sent).toEqual([5])
  })

  it('a send that got no answer keeps its hash, because it may have been received', async () => {
    const node = fakeChain({ failures: [{ kind: 'unknown', reason: 'timeout' }] })
    const queue = createRelayerQueue(memoryStore())
    expect(await queue.submit(auth(1), node.chain)).toEqual({ ok: true, hash: '0xhash5' })
    await queue.submit(auth(2), node.chain)
    expect(node.sent).toEqual([6])
  })

  it('moves past a nonce the node says is taken', async () => {
    const node = fakeChain({ failures: [{ kind: 'nonce-taken', reason: 'nonce too low' }] })
    const out = await createRelayerQueue(memoryStore()).submit(auth(1), node.chain)
    expect(out).toEqual({ ok: true, hash: '0xhash6' })
  })

  it('a taken nonce that was taken by this very transaction is a success', async () => {
    const node = fakeChain({ failures: [{ kind: 'nonce-taken', reason: 'nonce too low' }], known: true })
    const out = await createRelayerQueue(memoryStore()).submit(auth(1), node.chain)
    expect(out).toEqual({ ok: true, hash: '0xhash5' })
    expect(node.sent).toEqual([])
  })

  it('a transfer that cannot be prepared is refused, and the next one still goes', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore())
    const broken = { ...node.chain, prepare: async () => { throw new Error('execution reverted') } }
    expect(await queue.submit(auth(1), broken)).toEqual({ ok: false, reason: 'execution reverted' })
    const noCount = { ...node.chain, transactionCount: async () => { throw new Error('rpc down') } }
    expect(await queue.submit(auth(2), noCount)).toEqual({ ok: false, reason: 'rpc down' })
    expect((await queue.submit(auth(3), node.chain)).ok).toBe(true)
  })

  it('refuses a payment that waited too long, rather than sending it to nobody', async () => {
    let now = 0
    const node = fakeChain()
    const slow = { ...node.chain, transactionCount: async () => { now += MAX_QUEUE_WAIT_MS + 1; return 5 } }
    const queue = createRelayerQueue(memoryStore(), () => now)
    const [first, second] = await Promise.all([queue.submit(auth(1), slow), queue.submit(auth(2), slow)])
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, reason: expect.stringContaining('busy') })
  })

  it('forgets old authorizations', async () => {
    let now = 0
    const node = fakeChain()
    const store = memoryStore()
    const queue = createRelayerQueue(store, () => now)
    for (let i = 0; i < 10; i++) await queue.submit(auth(i), node.chain)
    now += AUTH_TTL_MS + 1
    await queue.submit(auth(99), node.chain)
    // The nonce, the hourly count, and one authorization with its payer.
    expect(store.size()).toBe(4)
  })
})

describe('settlement caps', () => {
  const caps = { payerPerMinute: 4, totalPerHour: 6 }
  const payer = (n: number): Authorization['from'] => `0x${n.toString(16).padStart(40, '0')}`

  it('holds a payer to its cap exactly, however parallel the requests are', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore(), () => 0, caps)
    const out = await Promise.all(Array.from({ length: 30 }, (_, i) => queue.submit(auth(i), node.chain)))
    expect(out.filter((o) => o.ok)).toHaveLength(4)
    expect(node.sent).toHaveLength(4)
    expect(out.find((o) => !o.ok)).toMatchObject({ reason: expect.stringContaining('limit') })
  })

  it('holds everyone together to the hourly cap, and across a restart', async () => {
    let now = 0
    const node = fakeChain()
    const store = memoryStore()
    const all = (from: number) => Promise.all(Array.from({ length: 5 }, (_, i) =>
      createRelayerQueue(store, () => now, caps).submit(auth(from + i, { from: payer(from + i) }), node.chain)))
    for (let i = 0; i < 10; i++) {
      await createRelayerQueue(store, () => now, caps).submit(auth(i, { from: payer(i) }), node.chain)
    }
    expect(node.sent).toHaveLength(6)
    now = 3_600_000
    expect((await all(100)).some((o) => o.ok)).toBe(true)
  })

  it('opens again for the payer in the next minute', async () => {
    let now = 0
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore(), () => now, caps)
    for (let i = 0; i < 5; i++) await queue.submit(auth(i), node.chain)
    expect(node.sent).toHaveLength(4)
    now = 60_000
    expect((await queue.submit(auth(9), node.chain)).ok).toBe(true)
  })

  it('counts only what was sent: not a copy, not a refusal', async () => {
    const node = fakeChain({ failures: [{ kind: 'rejected', reason: 'no gas' }] })
    const queue = createRelayerQueue(memoryStore(), () => 0, caps)
    await queue.submit(auth(0), node.chain)
    for (let i = 0; i < 10; i++) await queue.submit(auth(1), node.chain)
    for (let i = 2; i < 5; i++) expect((await queue.submit(auth(i), node.chain)).ok).toBe(true)
    // At the cap, a payment already sent still gets its hash.
    expect((await queue.submit(auth(1), node.chain)).ok).toBe(true)
  })

  it('stops admitting new work at half the payer cap, so work under way can settle', async () => {
    const node = fakeChain()
    const queue = createRelayerQueue(memoryStore(), () => 0, caps)
    const from = auth(0).from
    expect(await queue.admits(from)).toBe(true)
    await queue.submit(auth(0), node.chain)
    await queue.submit(auth(1), node.chain)
    expect(await queue.admits(from)).toBe(false)
    expect(await queue.admits(payer(7))).toBe(true)
    expect((await queue.submit(auth(2), node.chain)).ok).toBe(true)
  })
})

describe('chooseNonce', () => {
  it('follows the chain when it is level or ahead', () => {
    expect(chooseNonce(undefined, 7, 0).next).toBe(7)
    expect(chooseNonce({ next: 5, seen: 5, movedAt: 0 }, 7, 0).next).toBe(7)
  })

  it('stays ahead of a node that lags', () => {
    expect(chooseNonce({ next: 9, seen: 7, movedAt: 0 }, 7, STALL_MS).next).toBe(9)
  })

  it('goes back to the chain when the count stops, even under steady traffic', () => {
    expect(chooseNonce({ next: 9, seen: 7, movedAt: 0 }, 7, STALL_MS + 1).next).toBe(7)
  })

  it('counts progress as progress', () => {
    expect(chooseNonce({ next: 9, seen: 7, movedAt: 0 }, 8, STALL_MS + 1)).toEqual({
      next: 9, seen: 8, movedAt: STALL_MS + 1,
    })
  })
})
