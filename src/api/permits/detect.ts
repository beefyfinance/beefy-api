import { chunk, compact, uniq } from 'lodash-es';
import {
  type Address,
  type ContractFunctionParameters,
  domainSeparator,
  encodeAbiParameters,
  getAddress,
  type Hex,
  hexToNumber,
  isAddressEqual,
  keccak256,
  type PublicClient,
  pad,
  parseAbi,
  parseSignature,
  slice,
  toBytes,
  toHex,
  zeroHash,
} from 'viem';
import { generatePrivateKey, type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { isDefined } from '../../utils/array.ts';
import { throwIfMulticallFailed } from '../rpc/errors.ts';
import type { PermitDetection, PermitDomain, PermitKind } from './types.ts';

/** Increase when detection changes, so that tokens are checked again without waiting out their backoff */
export const DETECTION_VERSION = 1;

const tokenAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function version() view returns (string)',
  'function apiVersion() view returns (string)',
  'function EIP712_VERSION() view returns (string)',
  'function salt() view returns (bytes32)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function domainSeparator() view returns (bytes32)',
  'function getDomainSeperator() view returns (bytes32)',
  'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function DELEGATION_TYPEHASH() view returns (bytes32)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function nonces(address owner) view returns (uint256)',
  'function nonce(address owner) view returns (uint256)',
  'function getNonce(address owner) view returns (uint256)',
  'function _nonces(address owner) view returns (uint256)',
]);

const erc2612Abi = parseAbi([
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
]);
const erc7597Abi = parseAbi([
  'function permit(address owner, address spender, uint256 value, uint256 deadline, bytes signature)',
]);
const daiAbi = parseAbi([
  'function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)',
]);

const permitTypes = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
const daiPermitTypes = {
  Permit: [
    { name: 'holder', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'expiry', type: 'uint256' },
    { name: 'allowed', type: 'bool' },
  ],
} as const;

/** In order of preference: an ERC7597 token supports ERC2612 too */
const PERMIT_KINDS = ['ERC7597', 'ERC2612', 'DAI'] as const satisfies PermitKind[];
const NONCE_FUNCTIONS = ['nonces', 'nonce', 'getNonce', '_nonces'] as const;
const COMMON_VERSIONS = ['1', '2', '3', '4', '1.0', '1.0.0', '2.0.0', '2.1.0', '3.0.0', 'v1.0.0', 'v2.0.0', 'v5.0.0'];
/** Domains which can not be guessed from what the token returns, by name() */
const KNOWN_DOMAINS = new Map<string, PermitDomain>([
  ['EURA (previously agEUR)', { name: 'agEUR', version: '1' }],
  ['USDA', { name: 'Angle USD', version: '1' }],
  ['Wrapped eETH', { name: 'EtherFi wrapped ETH', version: '1' }],
  ['Silo Governance Token', { name: 'SiloGovernanceToken', version: '1' }],
  ['Colony Avalanche Index', { name: 'PhutureIndex', version: '1' }],
  ['Balancer/Tokemak balETH', { name: 'Tokemak', version: '1' }],
  // hashes its version as a byte rather than as a string
  ['Hypha Staked AVAX', { name: 'Hypha Staked AVAX', version: '\u0002' }],
  [
    'Graph Token',
    {
      name: 'Graph Token',
      version: '0',
      salt: '0xe33842a7acd1d5a1d28f25a931703e5605152dc48d64dc4716efdae1f5659591',
    },
  ],
]);
/** Separators which no domain we could sign with hashes to */
const UNUSABLE_SEPARATORS = new Set<Hex>([
  // never set
  zeroHash,
  // shared by many tokens: Verse LPs, and static aTokens on Ethereum and Avalanche
  '0x8d38bff3de880885f7638027341cf8dbbdbf33f05204f0f79849a330f262a9e0',
  '0x69843702ecbfb47a7f877a1154bb890424c011a0e94234cff9a82e6fefb2f9a9',
  '0xe33b007c279fedc90915c8147f57dd494ce1dfd3732032d74c84c8b7d244a705',
  // MUST on Polygon, has the fields of its domain type in the wrong order
  '0x53303e1f6dfc156272e1d7772d5f88b875dab0161cb71760edb26daef67e179c',
]);
/** attempted at once, which the client combines in to one multicall */
const DOMAINS_PER_BATCH = 10;
const PROBE_VALUE = 1_234_567n;
const PROBE_SPENDER = slice(generatePrivateKey(), 12);
const probeOwners: PrivateKeyAccount[] = [];

/** Permits in the same multicall need different owners; otherwise they can be reused as nothing is sent on-chain */
function getProbeOwner(index: number): PrivateKeyAccount {
  return (probeOwners[index] ??= privateKeyToAccount(generatePrivateKey()));
}

function nonceCalls(token: Address, owner: Address) {
  const call = { address: token, abi: tokenAbi, args: [owner] } as const;
  // same order as NONCE_FUNCTIONS
  return [
    { ...call, functionName: 'nonces' },
    { ...call, functionName: 'nonce' },
    { ...call, functionName: 'getNonce' },
    { ...call, functionName: '_nonces' },
  ] as const;
}

type TokenReads = Awaited<ReturnType<typeof readToken>>;

async function readToken(client: PublicClient, token: Address) {
  const contract = { address: token, abi: tokenAbi } as const;
  const results = await client.multicall({
    batchSize: 0,
    contracts: [
      { ...contract, functionName: 'name' },
      { ...contract, functionName: 'symbol' },
      { ...contract, functionName: 'eip712Domain' },
      { ...contract, functionName: 'salt' },
      { ...contract, functionName: 'version' },
      { ...contract, functionName: 'EIP712_VERSION' },
      { ...contract, functionName: 'apiVersion' },
      { ...contract, functionName: 'DOMAIN_SEPARATOR' },
      { ...contract, functionName: 'domainSeparator' },
      { ...contract, functionName: 'getDomainSeperator' },
      { ...contract, functionName: 'PERMIT_TYPEHASH' },
      { ...contract, functionName: 'DELEGATION_TYPEHASH' },
      ...nonceCalls(token, token),
    ],
  });
  throwIfMulticallFailed(results);
  const [name, symbol, eip712Domain, salt, version, eip712Version, apiVersion, ...rest] = results;
  const [separator, camelCaseSeparator, polygonSeparator, permitTypehash, delegationTypehash, ...nonces] = rest;
  return {
    name: name.result,
    symbol: symbol.result,
    eip712Domain: eip712Domain.result,
    salt: salt.result,
    version: version.result,
    eip712Version: eip712Version.result,
    apiVersion: apiVersion.result,
    separator: separator.result ?? camelCaseSeparator.result ?? polygonSeparator.result,
    isDelegationOnly: delegationTypehash.result !== undefined && permitTypehash.result === undefined,
    hasNonce: nonces.some(({ result }) => result !== undefined),
  };
}

function getEip5267Domain({ eip712Domain }: TokenReads): PermitDomain | undefined {
  if (!eip712Domain) return undefined;
  const [fieldsHex, name, version, chainId, verifyingContract, salt] = eip712Domain;
  const fields = hexToNumber(fieldsHex);
  if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return {
    ...(fields & 1 && { name }),
    ...(fields & 2 && { version }),
    ...(fields & 4 && { chainId: Number(chainId) }),
    ...(fields & 8 && { verifyingContract: getAddress(verifyingContract) }),
    ...(fields & 16 && { salt }),
  };
}

function guessDomains(reads: TokenReads, token: Address, chainId: number): PermitDomain[] {
  const { name, symbol, version, eip712Version, apiVersion, salt } = reads;
  // Kyber pools add the symbols of their tokens to the name in the domain, e.g. KyberDMM LP USDC-jCHF
  const nameWithoutLastWord = name?.slice(0, Math.max(name.lastIndexOf(' '), 0));
  // pools on Fraxtal were named before FRAX was renamed to frxUSD
  const namesWithFrax = ['FRAX', 'Frax'].map(frax => name?.replace('frxUSD', frax));
  const names = uniq(compact([name, symbol, nameWithoutLastWord, ...namesWithFrax, apiVersion && 'Yearn Vault']));
  // a constructor can use the name for the domain before it is set
  names.push('');
  const versions = uniq(compact([version, eip712Version, apiVersion, ...COMMON_VERSIONS]));
  const verifyingContract = getAddress(token);

  const guesses: PermitDomain[] = names.flatMap(name =>
    [...versions, undefined].flatMap(version => {
      const base = { name, ...(version !== undefined && { version }) };
      return [
        { ...base, chainId, verifyingContract },
        // Polygon PoS bridged tokens use the chain id as salt
        { ...base, verifyingContract, salt: pad(toHex(chainId), { size: 32 }) },
        ...(salt ? [{ ...base, chainId, verifyingContract, salt }] : []),
        { ...base, verifyingContract },
      ];
    })
  );
  const known = name === undefined ? undefined : KNOWN_DOMAINS.get(name);
  return [...(known ? [{ ...known, chainId, verifyingContract }] : []), ...guesses, { chainId, verifyingContract }];
}

async function signPermit(kind: PermitKind, token: Address, domain: PermitDomain, account: PrivateKeyAccount) {
  const spender = PROBE_SPENDER;
  const owner = account.address;
  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 86_400n;
  if (kind === 'DAI') {
    const signature = await account.signTypedData({
      domain,
      types: daiPermitTypes,
      primaryType: 'Permit',
      message: { holder: owner, spender, nonce: 0n, expiry: deadline, allowed: true },
    });
    const { r, s, yParity } = parseSignature(signature);
    return {
      address: token,
      abi: daiAbi,
      functionName: 'permit',
      args: [owner, spender, 0n, deadline, true, 27 + yParity, r, s],
    } as const satisfies ContractFunctionParameters<typeof daiAbi>;
  }

  const signature = await account.signTypedData({
    domain,
    types: permitTypes,
    primaryType: 'Permit',
    message: { owner, spender, value: PROBE_VALUE, nonce: 0n, deadline },
  });
  if (kind === 'ERC7597') {
    return {
      address: token,
      abi: erc7597Abi,
      functionName: 'permit',
      args: [owner, spender, PROBE_VALUE, deadline, signature],
    } as const satisfies ContractFunctionParameters<typeof erc7597Abi>;
  }
  const { r, s, yParity } = parseSignature(signature);
  return {
    address: token,
    abi: erc2612Abi,
    functionName: 'permit',
    args: [owner, spender, PROBE_VALUE, deadline, 27 + yParity, r, s],
  } as const satisfies ContractFunctionParameters<typeof erc2612Abi>;
}

/** Simulates a permit, then checks that it set the allowance and finds which function has the nonce */
async function attemptPermit(
  client: PublicClient,
  token: Address,
  kind: PermitKind,
  domain: PermitDomain,
  account: PrivateKeyAccount
) {
  const results = await client.multicall({
    // never split, as the reads must see the state after the permit
    batchSize: 0,
    contracts: [
      await signPermit(kind, token, domain, account),
      { address: token, abi: tokenAbi, functionName: 'allowance', args: [account.address, PROBE_SPENDER] },
      ...nonceCalls(token, account.address),
    ],
  });
  throwIfMulticallFailed(results);
  const [, { result: allowance }, ...nonces] = results;
  return {
    applied: kind === 'DAI' ? !!allowance : allowance === PROBE_VALUE,
    nonceFunction: NONCE_FUNCTIONS.find((_, i) => nonces[i].result === 1n),
  };
}

async function detectWithDomain(
  client: PublicClient,
  token: Address,
  domain: PermitDomain,
  /** of the domain, in those attempted at once */
  batchIndex: number
): Promise<PermitDetection | undefined> {
  const attempts = await Promise.all(
    PERMIT_KINDS.map((kind, i) =>
      attemptPermit(client, token, kind, domain, getProbeOwner(batchIndex * PERMIT_KINDS.length + i))
    )
  );
  const index = attempts.findIndex(({ applied }) => applied);
  if (index === -1) return undefined;
  const kind = PERMIT_KINDS[index];
  const { nonceFunction } = attempts[index];
  if (!nonceFunction) {
    return { status: 'unsure', reason: `${kind} permit works, but could not find the function to read the nonce with` };
  }
  return {
    status: 'supported',
    permit: { kind, domain, ...(nonceFunction !== 'nonces' && { nonceFunction }) },
  };
}

/** Separator of OpenZeppelin's EIP712Upgradeable when the hashes of its name and version were never initialized */
function getUninitializedSeparator(token: Address, chainId: number): Hex {
  const typeHash = keccak256(
    toBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')
  );
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [typeHash, zeroHash, zeroHash, BigInt(chainId), token]
    )
  );
}

/** A domain not bound to the token could be used to sign a permit for a different token */
function isBoundToToken(domain: PermitDomain, token: Address, chainId: number): boolean {
  return (
    !!domain.verifyingContract
    && isAddressEqual(domain.verifyingContract, token)
    && (domain.chainId === undefined || domain.chainId === chainId)
  );
}

/**
 * @param knownDomain tried before reading or guessing the domain
 */
export async function detectPermit(
  client: PublicClient,
  token: Address,
  chainId: number,
  knownDomain?: PermitDomain
): Promise<PermitDetection> {
  const detectWithDomains = async (domains: PermitDomain[]): Promise<PermitDetection | undefined> => {
    for (const batch of chunk(domains, DOMAINS_PER_BATCH)) {
      const detections = await Promise.all(batch.map((domain, i) => detectWithDomain(client, token, domain, i)));
      const detection = detections.find(isDefined);
      if (detection) return detection;
    }
  };
  const boundToToken = (domains: (PermitDomain | undefined)[]) =>
    compact(domains).filter(domain => isBoundToToken(domain, token, chainId));

  const knownDetection = await detectWithDomains(boundToToken([knownDomain]));
  if (knownDetection) return knownDetection;

  const reads = await readToken(client, token);
  const { separator, hasNonce, isDelegationOnly } = reads;
  // a permit can not be signed without its nonce
  if (!hasNonce) return { status: 'unsupported' };
  if (separator && (UNUSABLE_SEPARATORS.has(separator) || separator === getUninitializedSeparator(token, chainId))) {
    return { status: 'unsupported' };
  }

  const guesses = guessDomains(reads, token, chainId);
  const matchingGuess = separator ? guesses.find(domain => domainSeparator({ domain }) === separator) : undefined;
  const domains = boundToToken([getEip5267Domain(reads), matchingGuess]);
  const detection = await detectWithDomains(domains);
  if (detection) return detection;
  if (domains.length > 0) return { status: 'unsupported' };

  if (separator) {
    return { status: 'unsure', reason: `domain separator ${separator} does not match any guessed domain` };
  }
  // governance tokens which only use nonces for delegateBySig
  if (isDelegationOnly) return { status: 'unsupported' };

  const guessedDetection = await detectWithDomains(guesses);
  return guessedDetection ?? { status: 'unsure', reason: 'no domain separator, and no guessed domain works' };
}
