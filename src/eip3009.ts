import { hashTypedData, recoverAddress, type Address, type Hex } from 'viem'

/**
 * EIP-3009 TransferWithAuthorization typed data. The token's EIP-712 domain
 * version differs per issuer, so callers resolve it once against the on-chain
 * DOMAIN_SEPARATOR (see resolveDomainVersion) instead of assuming it.
 */

export type Authorization = {
  readonly from: Address
  readonly to: Address
  readonly value: bigint
  readonly validAfter: bigint
  readonly validBefore: bigint
  readonly nonce: Hex
}

export type Eip712Domain = {
  readonly name: string
  readonly version: string
  readonly chainId: number
  readonly verifyingContract: Address
}

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

export function authorizationDigest(domain: Eip712Domain, auth: Authorization): Hex {
  return hashTypedData({
    domain,
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: auth,
  })
}

/** Recover the signer of a TransferWithAuthorization signature. */
export async function recoverAuthorizationSigner(
  domain: Eip712Domain,
  auth: Authorization,
  signature: Hex,
): Promise<Address> {
  return recoverAddress({ hash: authorizationDigest(domain, auth), signature })
}

/** Split a 65-byte signature into v, r, s for the (v,r,s) contract overload. */
export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  const raw = signature.slice(2)
  if (raw.length !== 130) throw new Error('signature must be 65 bytes')
  const r = `0x${raw.slice(0, 64)}` as Hex
  const s = `0x${raw.slice(64, 128)}` as Hex
  let v = Number.parseInt(raw.slice(128, 130), 16)
  if (v < 27) v += 27
  return { v, r, s }
}
