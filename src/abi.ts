/** Minimal ABI for an EIP-3009 stablecoin (USDG). */
export const TOKEN_ABI = [
  {
    type: 'function', name: 'name', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'string' }],
  },
  {
    type: 'function', name: 'symbol', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'string' }],
  },
  {
    type: 'function', name: 'decimals', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'uint8' }],
  },
  {
    type: 'function', name: 'balanceOf', stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function', name: 'DOMAIN_SEPARATOR', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'bytes32' }],
  },
  {
    type: 'function', name: 'authorizationState', stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function', name: 'transferWithAuthorization', stateMutability: 'nonpayable',
    inputs: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
      { name: 'v', type: 'uint8' },
      { name: 'r', type: 'bytes32' },
      { name: 's', type: 'bytes32' },
    ],
    outputs: [],
  },
] as const
