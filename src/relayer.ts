import { BaseError, encodeFunctionData, HttpRequestError, keccak256, type Address, type Hex, type PublicClient, type WalletClient } from 'viem'
import { TOKEN_ABI } from './abi.js'
import { createClients } from './chain.js'
import { loadConfigs, type AppConfig } from './config.js'
import { splitSignature } from './eip3009.js'
import { feeOverrides } from './fees.js'
import { toAuthorization, type PaymentPayload } from './payments.js'
import { publicReason } from './reason.js'
import {
  createRelayerQueue,
  type Broadcast,
  type QueueStore,
  type RelayerChain,
  type SendFailure,
} from './relayer-queue.js'

/** Hands one verified payment to the relayer. Throws when there is no answer. */
export type Broadcaster = (payment: PaymentPayload) => Promise<Broadcast>

/** Read what a failed eth_sendRawTransaction proves. Null: the node has it. */
export function readSendError(err: unknown): SendFailure | null {
  const parts = err instanceof BaseError ? [err.message, err.details] : [String(err)]
  const text = parts.join(' ')
  const reason = publicReason(err, text)
  if (/already known|already imported|known transaction/i.test(text)) return null
  if (/nonce (is )?too low|replacement transaction|could not replace/i.test(text)) {
    return { kind: 'nonce-taken', reason }
  }
  if (!(err instanceof BaseError)) return { kind: 'unknown', reason }
  const http = err.walk((e) => e instanceof HttpRequestError) as HttpRequestError | null
  if (http) {
    const refused = http.status !== undefined && http.status >= 400 && http.status < 500
    return { kind: refused ? 'rejected' : 'unknown', reason }
  }
  const answered = err.walk((e) => (e as Error).name === 'RpcRequestError')
  return { kind: answered ? 'rejected' : 'unknown', reason }
}

/** The chain as the queue needs it, for one payment. */
export function relayerChain(
  publicClient: PublicClient,
  walletClient: WalletClient,
  cfg: AppConfig,
  payment: PaymentPayload,
) {
  const account = walletClient.account
  if (!account?.signTransaction) throw new Error('the relayer cannot sign transactions')
  const { signTransaction } = account
  const auth = toAuthorization(payment)

  return {
    async prepare() {
      const { v, r, s } = splitSignature(payment.payload.signature as Hex)
      // A fee under the chain's floor leaves the transfer pending for good.
      const fees = await feeOverrides(publicClient, cfg)
      return walletClient.prepareTransactionRequest({
        ...fees,
        account,
        chain: walletClient.chain,
        to: cfg.ASSET_ADDRESS as Address,
        data: encodeFunctionData({
          abi: TOKEN_ABI,
          functionName: 'transferWithAuthorization',
          args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, v, r, s],
        }),
        parameters: ['type', 'fees', 'gas'],
      })
    },
    transactionCount: () => publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    async sign(tx, nonce) {
      // Signed here rather than through the wallet client, which would ask the
      // RPC for its chain id while the queue waits. The id is in the signature.
      const raw = await signTransaction({ ...tx, chainId: cfg.CHAIN_ID, nonce } as Parameters<typeof signTransaction>[0])
      return { raw, hash: keccak256(raw) }
    },
    async send(raw) {
      try {
        await publicClient.sendRawTransaction({ serializedTransaction: raw })
        return null
      } catch (err) {
        return readSendError(err)
      }
    },
    async isKnown(hash) {
      try {
        return Boolean(await publicClient.getTransaction({ hash }))
      } catch (err) {
        if (err instanceof BaseError && err.name === 'TransactionNotFoundError') return false
        throw err
      }
    },
  } satisfies RelayerChain<Awaited<ReturnType<WalletClient['prepareTransactionRequest']>>>
}

/**
 * The Durable Object that holds the queue. There is one per relayer address
 * and chain, however many isolates the Worker runs in. It has no public route:
 * only this Worker reaches it, with a payment it has already verified.
 */
export class RelayerQueueObject {
  private readonly queue

  constructor(
    state: { readonly storage: QueueStore },
    private readonly env: unknown,
  ) {
    this.queue = createRelayerQueue(state.storage)
  }

  async fetch(request: Request): Promise<Response> {
    const { networkKey, payment } = (await request.json()) as { networkKey: string; payment: PaymentPayload }
    const cfg = loadConfigs(this.env as NodeJS.ProcessEnv).find((c) => c.networkKey === networkKey)
    if (!cfg) throw new Error(`no such network: ${networkKey}`)
    const { publicClient, walletClient } = createClients(cfg)
    if (!walletClient) throw new Error('no relayer key configured')
    const chain = relayerChain(publicClient, walletClient, cfg, payment)
    return Response.json(await this.queue.submit(toAuthorization(payment), chain))
  }
}

export type RelayerNamespace = {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> }
}

export function createBroadcaster(queue: RelayerNamespace, cfg: AppConfig, relayer: string): Broadcaster {
  return async (payment) => {
    const stub = queue.get(queue.idFromName(`${cfg.CHAIN_ID}:${relayer.toLowerCase()}`))
    const res = await stub.fetch('https://relayer/submit', {
      method: 'POST',
      body: JSON.stringify({ networkKey: cfg.networkKey, payment }),
    })
    if (!res.ok) throw new Error(`relayer queue HTTP ${res.status}`)
    return (await res.json()) as Broadcast
  }
}
