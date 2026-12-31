import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeAbiParameters, type Address, type Hex } from 'viem'
import { TOKEN_ABI } from '../src/abi.js'
import { createClients } from '../src/chain.js'
import { loadConfig } from '../src/config.js'

const cfg = loadConfig({})
const PAYER = '0x5e7f02e52bc5e18c426fe3abf3e3f3e6c8e5c74b' as Address
const NONCE = `0x${'11'.repeat(32)}` as Hex

/** Answers every eth_call as Multicall3 would for two successful reads. */
const answer = encodeAbiParameters(
  [{ type: 'tuple[]', components: [{ type: 'bool', name: 'success' }, { type: 'bytes', name: 'returnData' }] }],
  [[
    { success: true, returnData: `0x${'0'.repeat(64)}` },
    { success: true, returnData: `0x${'0'.repeat(63)}5` },
  ]],
)

function mockRpc() {
  const bodies: { method: string }[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    return Response.json({ jsonrpc: '2.0', id: body.id, result: answer })
  })
  return bodies
}

/** The two reads a verify makes. */
const reads = () => {
  const { publicClient } = createClients(cfg)
  const token = { address: cfg.ASSET_ADDRESS as Address, abi: TOKEN_ABI } as const
  return Promise.all([
    publicClient.readContract({ ...token, functionName: 'authorizationState', args: [PAYER, NONCE] }),
    publicClient.readContract({ ...token, functionName: 'balanceOf', args: [PAYER] }),
  ])
}

describe('chain clients on Workers', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('folds the reads of one verify into one call', async () => {
    const bodies = mockRpc()
    expect(await reads()).toEqual([false, 5n])
    expect(bodies).toHaveLength(1)
  })

  it('never merges the calls of two requests, which the runtime would cancel', async () => {
    const bodies = mockRpc()
    await Promise.all([reads(), reads()])
    expect(bodies).toHaveLength(2)
    expect(bodies.every((body) => !Array.isArray(body))).toBe(true)
  })
})
