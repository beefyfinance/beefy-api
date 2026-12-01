import type { Address, Hex } from 'viem';

/**
 * ERC2612: `permit(owner, spender, value, deadline, v, r, s)`
 * ERC7597: `permit(owner, spender, value, deadline, bytes signature)`
 * DAI: `permit(holder, spender, nonce, expiry, allowed, v, r, s)`
 */
export type PermitKind = 'ERC2612' | 'ERC7597' | 'DAI';

/** EIP-712 domain to sign with, only includes the fields which are part of the domain's type */
export type PermitDomain = {
  name?: string;
  version?: string;
  chainId?: number;
  verifyingContract?: Address;
  salt?: Hex;
};

export type TokenPermit = {
  kind: PermitKind;
  domain: PermitDomain;
  /** function to read the nonce of an address with, if it is not `nonces` */
  nonceFunction?: 'nonce' | 'getNonce' | '_nonces';
};

export type PermitDetection =
  | { status: 'supported'; permit: TokenPermit }
  | { status: 'unsupported' }
  | { status: 'unsure'; reason: string };

export type PermitEntry = {
  /** detection version of the last check */
  version: number;
  /** last completed detection, undefined until there is one */
  detection?: PermitDetection;
  /** consecutive checks that did not find a working permit */
  misses: number;
  /** consecutive checks that did not complete */
  failures: number;
  lastCheckAt: number;
};
