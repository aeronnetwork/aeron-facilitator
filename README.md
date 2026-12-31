# aeron-facilitator

An [x402](https://x402.org) facilitator for stablecoin payments: USDG on
X Layer and USDC on Arc. It verifies a buyer's signed payment and
settles it on chain, so a seller can charge for an HTTP request without
holding a wallet, and a buyer can pay without holding gas.

This edition is configured for X Layer and has not been deployed yet. Its planned
address is `x402.aeron.network`. One Worker can serve several chains: a payment
names the network it belongs to and is answered on that rail.

## What it does

A buyer signs an EIP-3009 `TransferWithAuthorization` for the exact amount the
seller asked for. The seller sends that signature here.

| Endpoint | Purpose |
|---|---|
| `POST /verify` | Is this authorization real, unspent, and funded? No state changes. |
| `POST /settle` | Verify, then submit the transfer on chain and return the hash. |
| `GET /supported` | The scheme and every network this facilitator settles. |
| `GET /status` | Every rail: network, asset, relayer address, and relayer gas balance. |
| `GET /healthz` | Liveness, and whether settlement is enabled. |

Verification checks the network, the asset, that `authorization.to` matches
the seller's `payTo`, that the value matches exactly, that the time window is
open, that the signature recovers to `authorization.from`, that the nonce is
unused, and that the payer holds the funds. Every one of those is a refusal,
not a warning.

Settlement is relayed: the relayer submits the transfer and pays the gas, so
the buyer needs the stablecoin and nothing else. The relayer never holds buyer funds —
EIP-3009 moves value straight from payer to seller, and the relayer only
carries the transaction.

Without `RELAYER_PRIVATE_KEY` the service still runs, in verify-only mode.

## A failed settle and an unresolved one are different answers

`POST /settle` does two things, and they fail differently:

1. **Broadcast.** An error here proves the payer kept their money — nothing was
   submitted and the authorization's nonce is untouched. `transaction` comes
   back `null`, and this is the only failure a caller may report as definite.
2. **Wait for the receipt.** An error here proves nothing. The transfer is
   already on the wire; a wait that times out says only that we stopped
   watching. `transaction` comes back **with the hash**, and `success` is
   `false`.

The two used to be one `catch`, and both answered `transaction: null`. A caller
reading that told its payer they were not charged while the transfer settled
seconds later — which is exactly what happened on Robinhood Chain on 2 Sep 2026: 0.004 USDG moved,
the caller got a 402, and nothing was recorded anywhere.

So: **a settle that names a transaction is unresolved, not failed.** Callers
should treat `success: false` with a hash as unknown and resolve it against the
chain — `POST /verify` reads `authorizationState`, and a spent nonce means the
transfer landed. `aeron-web/*/src/payment/settlement.ts` is the reference for
that probe.

## Many settlements at once

Every relayer has one queue per chain, a Durable Object that takes a nonce,
signs and sends one transfer at a time (`src/relayer-queue.ts`). Gas estimates
and receipt waits stay outside it. The same payment sent twice is broadcast
once and both callers get the same hash. If the network drops a transaction,
the queue starts again from the chain's own count after 30 seconds. A payment
that waits more than 15 seconds for its turn is refused, with nothing sent.

## Limits

What bounds the relayer's gas is two caps kept by its queue, which are exact
because every settlement passes through it:

| Var | Default | Counts |
|---|---|---|
| `MAX_SETTLES_PER_PAYER_MINUTE` | 120 | transfers sent for one payer |
| `MAX_SETTLES_PER_HOUR` | 3000 | transfers sent for everyone |

At 0.02 gwei the hourly cap is about 0.006 OKB. It is shared: someone with
enough funded wallets can use it up and make others wait, which is the price of
not letting them empty the relayer.

Sellers do the work between `/verify` and `/settle`, so `/verify` answers `429`
earlier than that, at half the payer cap or nine tenths of the hourly one. A
settlement over a cap is refused with an empty `transaction`: nothing was sent.

In front of that, `wrangler.jsonc` limits each caller (IP, IPv6 /64, or Worker
zone) to about 300 `/verify` and 600 `/settle` a minute. Cloudflare counts these
approximately, and parallel requests can go well past them.

## Configuration

Non-secret values live in `wrangler.jsonc` under `vars`. Secrets are set with
`wrangler secret put` and never appear in the repo.

| Name | Kind | Meaning |
|---|---|---|
| `RPC_URL` | var | Public RPC, used as the fallback. |
| `RPC_URL_PRIMARY` | secret | Keyed RPC, tried first. Secret because the key is in the URL. |
| `NETWORKS` | var | The presets this Worker serves at once, comma-separated and in advertised order: `xlayer,arc-mainnet`. |
| `NETWORK` | var | A single preset, when one is all you want. `NETWORKS` wins if both are set. |
| `CHAIN_ID` | var | `196` for X Layer mainnet, `5042002` for Arc Testnet. |
| `ASSET_ADDRESS` | var | The token this facilitator settles. `USDG_ADDRESS` still works. |
| `ASSET_SYMBOL` / `ASSET_DECIMALS` | var | What that token must report, checked at boot. |
| `TOKEN_NAME` / `TOKEN_VERSION` | var | The token's pinned EIP-712 domain. |
| `MIN_MAX_FEE_GWEI` | var | Floor for `maxFeePerGas`. `0` leaves the price to the node. |
| `PRIORITY_FEE_GWEI` | var | Tip to attach. Unset leaves it to the node. |
| `RELAYER_PRIVATE_KEY` | secret | Signs settlement and pays gas. Omit for verify-only. |

Every one of those has a default in the network preset, so a deployment
normally sets `NETWORKS` and a relayer key and nothing else.

Two of those deserve an explanation, because both were learned the hard way in
production.

**Pin the token domain.** The EIP-712 domain version is issuer-specific and
discovering it costs RPC calls. A Worker pays them again on every cold
isolate, which is enough, across an edge, to trip a public RPC's rate limit
and take the service down. `npm run check:token` proves a `TOKEN_NAME` and
`TOKEN_VERSION` pair against the contract's own `DOMAIN_SEPARATOR`; pin the
values it prints.

**Use a keyed RPC.** Public endpoints meter by IP, and a Worker leaves through
Cloudflare's shared egress. When this ran on Robinhood Chain, only three of eight
calls got through, and `/verify` answered 503 more often than it succeeded —
while the same calls from a laptop were fine. With a keyed endpoint as primary
and the public one behind it, that went to eight of eight. Quota should follow
your key, not an IP you share with the internet.

## Networks

The chain is configuration, not code. `src/networks.ts` holds one entry per
chain — the token, its pinned EIP-712 domain, what gas is denominated in, and
what the mempool demands — and `NETWORKS` picks the ones this deployment
serves.

| Preset | Chain | Asset | Gas paid in | Fee floor | Tip |
|---|---|---|---|---|---|
| `xlayer` | X Layer (196) | USDG | OKB | none | node |
| `arc-testnet` | Arc Testnet (5042002) | USDC at `0x3600…0000` | USDC | 20 Gwei | 0 |
| `arc-mainnet` | Arc (5042) | USDC at `0x3600…0000` | USDC | 20 Gwei | node |

Arc is Circle's stablecoin-native L1: USDC *is* the native asset, so the
relayer's USDC balance is its gas budget and there is no second token to keep
topped up. Two Arc-specific facts are encoded in the preset rather than in a
branch:

- **The 20 Gwei floor.** Arc's mempool holds a transaction priced under it
  instead of rejecting it — it neither lands nor fails, and the payer is left
  with an authorization that looks pending forever. `src/fees.ts` raises the
  node's estimate to the floor, and keeps the floor when the estimate is
  unavailable.
- **Gas is dollars.** `/status` reports `relayerNative` with a `gasSymbol`
  beside it. `relayerEth` is still there, carrying the same number, because
  monitors already read that field.
- **The tip is not the floor.** On testnet nothing competes for a block, so the
  preset pins a zero tip as Arc's own relayer guide does. Mainnet opened with
  blocks at 28.5M of 30M gas; on a chain that full a pinned zero tip is how a
  settlement sits unconfirmed, so that preset leaves the tip to
  `eth_maxPriorityFeePerGas` instead.

### One Worker, several rails

`NETWORKS="xlayer,arc-mainnet"` serves both chains from one origin. There is
no hostname routing and no guessing: `/verify` and `/settle` read the CAIP-2
id in `paymentRequirements.network` and answer on that rail, `/supported`
lists one kind per rail, and `/status` keeps its old flat fields for the first
rail — monitors already read `relayerEth` — with the full set under `networks`.

Three rules make that safe:

- **A chain-identifying var must name its chain.** `TOKEN_NAME`, `ASSET_ADDRESS`,
  `CHAIN_ID` and their neighbours are right for exactly one rail, and a domain
  pinned from USDG makes every Arc signature look forged. Under several
  networks an unscoped one is refused at boot; prefix it instead —
  `XLAYER_TOKEN_NAME`, `ARC_MAINNET_ASSET_ADDRESS`.
- **An endpoint stays with the rail that had it.** `RPC_URL_PRIMARY` is a
  secret: once set it can be replaced but never read back, so refusing an
  unscoped one would turn adding a rail into a 503 for everything until
  somebody finds the key again. An unscoped endpoint therefore belongs to the
  default network (`xlayer`) and reaches no other; scope it to move it.
- **One rail down is not an outage.** The rails are brought up independently
  and the Worker serves whichever answered, logging the rest. `/supported`
  then lists only the live ones, which is the honest answer. All of them
  failing is an outage, and says so.

The relayer key is shared across rails unless a rail is given its own with
`ARC_MAINNET_RELAYER_PRIVATE_KEY`. Sharing means one address with a separate
gas budget on each chain: OKB on X Layer, USDC on Arc. Settlement on
a rail whose key is missing is refused with a reason, not a 500, and `/status`
shows that rail as `verify-only` while the others settle.

To serve Arc as well, add its preset to `NETWORKS`.

For Arc Testnet, fund the relayer from [faucet.circle.com](https://faucet.circle.com/). Its USDC
balance pays gas; a `transferWithAuthorization` costs about 65,000 gas.

### Arc mainnet

Live since 16 September 2026, chain `5042`, and the `arc-mainnet` preset was
written from the chain rather than from the announcement:

```bash
NETWORK=arc-testnet CHAIN_ID=5042 RPC_URL=https://rpc.mainnet.arc.io npm run check:token
```

That proves the token at `0x3600…0000` reports USDC with 6 decimals and that
its `DOMAIN_SEPARATOR` matches name `USDC`, version `2` at chain 5042 — the
pair the preset pins. Run the same command before trusting any new chain here;
a preset written from a blog post is a preset that settles somewhere.

**Arc's own RPC does not answer Cloudflare.** `rpc.mainnet.arc.io` serves a
laptop in 200ms and times out from the edge: `/verify` spent 20 seconds
retrying and returned 503, while the identical calls ran instantly locally. The
mainnet preset therefore leads with `rpc.drpc.mainnet.arc.io` and keeps
Blockdaemon and Arc's own endpoint behind it as mirrors; from the edge that is
a ~1s `/verify`. Test a new endpoint with `wrangler dev --remote`, never from
your machine alone — the machine is not where this runs.

## Run it

```bash
npm install
cp .dev.vars.example .dev.vars   # a relayer key, to settle; the rest has defaults
npm run dev                      # http://localhost:4175
npm test
```

Deploy to your own Cloudflare account after editing the `name` and `routes` in
`wrangler.jsonc`:

```bash
npx wrangler secret put RELAYER_PRIVATE_KEY
npx wrangler secret put RPC_URL_PRIMARY
npm run deploy
```

## Watch the relayer

Settlement stops when the relayer runs out of gas, and each rail runs out
separately. `/status` reports `relayerNative` per rail under `networks` (and
`relayerEth` at the top level, the first rail's number under its old name);
alert on every one of them. A USDG settlement on X Layer
costs about 99,500 gas (read off mainnet receipts, 31 Dec 2026). At the
0.02 gwei the chain was charging that day it is 0.000002 OKB, so one OKB
covers roughly 500,000 settlements. The gas is fixed; the price of it is not.
Running dry looks like a payment failure to every buyer.

Note that `/status` reports `settlement: enabled` whenever a relayer key is
configured, whether or not that relayer can still pay. Alert on the balance.

## Proof

No settlement has gone through this facilitator on X Layer yet. The same code
settled first on Robinhood Chain:
[`0xca33d226…d84dce`](https://robinhoodchain.blockscout.com/tx/0xca33d2264843720330a8ace2d93a98fd3f7ef52d4711e9e48f3f3bab48d84dce).

The buyer side is [aeron-wallet](https://github.com/aeronnetwork/aeron-wallet).

## A caution

This has not been audited. It moves real money on mainnet. Read it before you
point anything valuable at it, and keep the relayer's balance small.

MIT licensed.
