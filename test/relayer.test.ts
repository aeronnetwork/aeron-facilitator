import { afterEach, describe, expect, it, vi } from 'vitest'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { HttpRequestError, parseTransaction, RpcRequestError, TimeoutError, type Hex } from 'viem'
import { loadConfig } from '../src/config.js'
import { createAdmission, createBroadcaster, readSendError, RelayerQueueObject, type RelayerNamespace } from '../src/relayer.js'
import type { PaymentPayload } from '../src/payments.js'
import type { QueueStore } from '../src/relayer-queue.js'

const url = 'https://rpc.example'
const rpcError = (message: string) =>
  new RpcRequestError({ body: {}, url, error: { code: -32000, message } })

describe('readSendError', () => {
  it('reads what the node said', () => {
    expect(readSendError(rpcError('already known'))).toBeNull()
    expect(readSendError(rpcError('nonce too low: next nonce 8'))).toMatchObject({ kind: 'nonce-taken' })
    expect(readSendError(rpcError('replacement transaction underpriced'))).toMatchObject({ kind: 'nonce-taken' })
    expect(readSendError(rpcError('insufficient funds for gas'))).toMatchObject({ kind: 'rejected' })
  })

  it('keeps the RPC URL, and the key in it, out of the reason', () => {
    const keyed = new HttpRequestError({ url: 'https://rpc.example/v2/SECRET', status: 429 })
    expect(keyed.message).toContain('SECRET')
    expect(readSendError(keyed)?.reason).not.toContain('SECRET')
  })

  it('claims a refusal only when there was an answer', () => {
    expect(readSendError(new TimeoutError({ body: {}, url }))).toMatchObject({ kind: 'unknown' })
    expect(readSendError(new HttpRequestError({ url, status: 502 }))).toMatchObject({ kind: 'unknown' })
    expect(readSendError(new HttpRequestError({ url, status: 429 }))).toMatchObject({ kind: 'rejected' })
    expect(readSendError(new Error('socket closed'))).toMatchObject({ kind: 'unknown' })
  })
})

describe('the relayer object', () => {
  afterEach(() => vi.unstubAllGlobals())

  const key = generatePrivateKey()
  const relayer = privateKeyToAccount(key).address
  const env = { NETWORK: 'xlayer', RPC_URL: url, RELAYER_PRIVATE_KEY: key, MAX_SETTLES_PER_PAYER_MINUTE: '16' }
  const cfg = loadConfig(env)

  const payment = (n: number): PaymentPayload => ({
    x402Version: 1, scheme: 'exact', network: 'eip155:196',
    payload: {
      signature: `0x${'11'.repeat(64)}1b`,
      authorization: {
        from: `0x${'11'.repeat(20)}`, to: `0x${'22'.repeat(20)}`, value: '1000',
        validAfter: '0', validBefore: '9999999999', nonce: `0x${n.toString(16).padStart(64, '0')}`,
      },
    },
  })

  function namespace(): RelayerNamespace {
    const objects = new Map<unknown, RelayerQueueObject>()
    const storage = (): QueueStore => {
      const map = new Map<string, unknown>()
      return {
        get: async <T>(k: string) => map.get(k) as T | undefined,
        put: async (e) => void Object.entries(e).forEach(([k, v]) => map.set(k, v)),
        delete: async (ks) => void ks.forEach((k) => map.delete(k)),
        list: async <T>() => new Map(map) as Map<string, T>,
      }
    }
    return {
      idFromName: (name) => name,
      get(id) {
        const object = objects.get(id) ?? new RelayerQueueObject({ storage: storage() }, env)
        objects.set(id, object)
        return { fetch: (u, init) => object.fetch(new Request(u, init)) }
      },
    }
  }

  it('signs real transactions with consecutive nonces, from many requests at once', async () => {
    const nonces: number[] = []
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init.body))
      const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'eth_getTransactionCount') return answer('0x3')
      if (method === 'eth_estimateGas') return answer('0x18500')
      if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return answer('0x1312d00')
      if (method === 'eth_getBlockByNumber') return answer({ number: '0x1', baseFeePerGas: '0x1312d00', transactions: [] })
      if (method === 'eth_sendRawTransaction') {
        nonces.push(parseTransaction(params[0] as Hex).nonce!)
        return answer(`0x${'ab'.repeat(32)}`)
      }
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
    })
    const queue = namespace()
    // A broadcaster each, as separate requests would have.
    const out = await Promise.all(
      Array.from({ length: 8 }, (_, i) => createBroadcaster(queue, cfg, relayer)(payment(i))),
    )
    expect(out.filter((o) => !o.ok)).toEqual([])
    expect(nonces).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
    expect(await createAdmission(queue, cfg, relayer)(payment(0).payload.authorization.from as Hex)).toBe(false)
    expect(await createAdmission(queue, cfg, relayer)(relayer)).toBe(true)
  })

  it('an object that fails is an error, not a verdict', async () => {
    const broken: RelayerNamespace = {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => new Response('', { status: 500 }) }),
    }
    await expect(createBroadcaster(broken, cfg, relayer)(payment(1))).rejects.toThrow('HTTP 500')
  })
})
