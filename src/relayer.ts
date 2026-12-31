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
  type RelayerQueue,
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

/** Asks the queue whether a seller should start work for this payer. */
export type Admission = (payer: Address) => Promise<boolean>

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
  private readonly queues = new Map<string, RelayerQueue>()

  constructor(
    private readonly state: { readonly storage: QueueStore },
    private readonly env: unknown,
  ) {}

  /** One for the life of the object: the queue is what puts payments in line. */
  private queueFor(cfg: AppConfig): RelayerQueue {
    const queue = this.queues.get(cfg.networkKey) ?? createRelayerQueue(this.state.storage, Date.now, cfg.CAPS)
    this.queues.set(cfg.networkKey, queue)
    return queue
  }

  async fetch(request: Request): Promise<Response> {
    const { networkKey, payment, payer } = (await request.json()) as {
      networkKey: string
      payment?: PaymentPayload
      payer?: Address
    }
    const cfg = loadConfigs(this.env as NodeJS.ProcessEnv).find((c) => c.networkKey === networkKey)
    if (!cfg) throw new Error(`no such network: ${networkKey}`)
    if (payer) return Response.json({ admits: await this.queueFor(cfg).admits(payer) })
    if (!payment) throw new Error('neither a payment nor a payer')
    const { publicClient, walletClient } = createClients(cfg)
    if (!walletClient) throw new Error('no relayer key configured')
    const chain = relayerChain(publicClient, walletClient, cfg, payment)
    return Response.json(await this.queueFor(cfg).submit(toAuthorization(payment), chain))
  }
}

export type RelayerNamespace = {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(url: string, init: RequestInit): Promise<Response> }
}

async function askQueue(queue: RelayerNamespace, cfg: AppConfig, relayer: string, body: object): Promise<unknown> {
  const stub = queue.get(queue.idFromName(`${cfg.CHAIN_ID}:${relayer.toLowerCase()}`))
  const res = await stub.fetch('https://relayer/', {
    method: 'POST',
    body: JSON.stringify({ networkKey: cfg.networkKey, ...body }),
  })
  if (!res.ok) throw new Error(`relayer queue HTTP ${res.status}`)
  return res.json()
}

export const createBroadcaster =
  (queue: RelayerNamespace, cfg: AppConfig, relayer: string): Broadcaster =>
  async (payment) => (await askQueue(queue, cfg, relayer, { payment })) as Broadcast

export const createAdmission =
  (queue: RelayerNamespace, cfg: AppConfig, relayer: string): Admission =>
  async (payer) => ((await askQueue(queue, cfg, relayer, { payer })) as { admits: boolean }).admits
