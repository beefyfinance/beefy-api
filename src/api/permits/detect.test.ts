import {
  type Address,
  type Chain,
  concat,
  createPublicClient,
  custom,
  decodeFunctionData,
  domainSeparator,
  encodeAbiParameters,
  encodeFunctionResult,
  type Hex,
  keccak256,
  maxUint256,
  multicall3Abi,
  type PublicClient,
  pad,
  parseAbi,
  recoverTypedDataAddress,
  serializeSignature,
  toFunctionSelector,
  toHex,
  zeroHash,
} from 'viem';
import { base } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { detectPermit } from './detect.ts';
import type { PermitDomain, PermitKind } from './types.ts';

const TOKEN: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OTHER: Address = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
const CHAIN_ID = base.id;
const DOMAIN: PermitDomain = { name: 'Token', version: '1', chainId: CHAIN_ID, verifyingContract: TOKEN };

const abi = parseAbi([
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, bytes signature)',
  'function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function nonces(address owner) view returns (uint256)',
  'function nonce(address owner) view returns (uint256)',
  'function getNonce(address owner) view returns (uint256)',
  'function _nonces(address owner) view returns (uint256)',
]);
const gettersAbi = parseAbi([
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function apiVersion() view returns (string)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function domainSeparator() view returns (bytes32)',
  'function getDomainSeperator() view returns (bytes32)',
  'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function DELEGATION_TYPEHASH() view returns (bytes32)',
]);

type Getter = (typeof gettersAbi)[number]['name'];

type FakeToken = {
  kinds?: PermitKind[];
  /** domain permits are verified with */
  domain?: PermitDomain;
  getters?: Partial<Record<Getter, string>>;
  eip712Domain?: Hex;
  nonceFunction?: string | null;
  /** like WETH9, calls to unknown functions succeed */
  hasFallback?: boolean;
  rpcDown?: boolean;
};

function encodeEip5267(fields: Hex, { name = '', version = '', chainId = 0, verifyingContract }: PermitDomain): Hex {
  return encodeAbiParameters(
    [
      { type: 'bytes1' },
      { type: 'string' },
      { type: 'string' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint256[]' },
    ],
    [fields, name, version, BigInt(chainId), verifyingContract ?? TOKEN, pad('0x'), []]
  );
}

const owner2612 = [
  { name: 'owner', type: 'address' },
  { name: 'spender', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'nonce', type: 'uint256' },
  { name: 'deadline', type: 'uint256' },
] as const;
const ownerDai = [
  { name: 'holder', type: 'address' },
  { name: 'spender', type: 'address' },
  { name: 'nonce', type: 'uint256' },
  { name: 'expiry', type: 'uint256' },
  { name: 'allowed', type: 'bool' },
] as const;

type Permitted = { owner: Address; allowance: bigint };

/** Executes the calls of a multicall in order, on state that is discarded after */
function createClient(token: FakeToken) {
  const { kinds = [], domain = DOMAIN, nonceFunction = 'nonces' } = token;

  async function verify(data: Hex): Promise<Permitted | undefined> {
    const { args } = decodeFunctionData({ abi, data });
    if (args.length === 8) {
      const [holder, spender, nonce, expiry, allowed, v, r, s] = args;
      const signer = await recoverTypedDataAddress({
        domain,
        types: { Permit: ownerDai },
        primaryType: 'Permit',
        message: { holder, spender, nonce, expiry, allowed },
        signature: serializeSignature({ r, s, v: BigInt(v) }),
      });
      return kinds.includes('DAI') && signer === holder ? { owner: holder, allowance: maxUint256 } : undefined;
    }
    if (args.length !== 7 && args.length !== 5) return undefined;
    const [owner, spender, value, deadline] = args;
    const signature = args.length === 5 ? args[4] : serializeSignature({ r: args[5], s: args[6], v: BigInt(args[4]) });
    const signer = await recoverTypedDataAddress({
      domain,
      types: { Permit: owner2612 },
      primaryType: 'Permit',
      message: { owner, spender, value, nonce: 0n, deadline },
      signature,
    });
    const supported = kinds.includes(args.length === 5 ? 'ERC7597' : 'ERC2612');
    return supported && signer === owner ? { owner, allowance: value } : undefined;
  }

  const requests: string[] = [];
  const permitOwners: Address[] = [];
  const failure = { success: !!token.hasFallback, returnData: '0x' as Hex };
  const success = (returnData: Hex) => ({ success: true, returnData });

  async function execute(target: Address, callData: Hex, allowances: Map<Address, bigint>) {
    const selector = callData.slice(0, 10);
    const getter = gettersAbi.find(item => toFunctionSelector(item) === selector);
    if (getter) {
      const value = target === TOKEN ? token.getters?.[getter.name] : undefined;
      return value === undefined
        ? failure
        : success(encodeFunctionResult({ abi: gettersAbi, functionName: getter.name, result: value } as never));
    }
    if (selector === toFunctionSelector('eip712Domain()')) {
      return token.eip712Domain ? success(token.eip712Domain) : failure;
    }
    if (callData.length === 10) {
      return failure;
    }
    const { functionName, args } = decodeFunctionData({ abi, data: callData });
    const allowance = allowances.get(args[0]) ?? 0n;
    if (functionName === 'allowance') {
      return success(toHex(allowance, { size: 32 }));
    }
    if (functionName !== 'permit') {
      return functionName === nonceFunction ? success(toHex(allowance > 0n ? 1n : 0n, { size: 32 })) : failure;
    }
    permitOwners.push(args[0]);
    const permitted = await verify(callData);
    if (!permitted) return failure;
    allowances.set(permitted.owner, permitted.allowance);
    return success('0x');
  }

  async function multicall(data: Hex): Promise<Hex> {
    const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
    if (functionName !== 'aggregate3') throw new Error(`unexpected ${functionName}`);
    const allowances = new Map<Address, bigint>();
    const results: { success: boolean; returnData: Hex }[] = [];
    for (const { target, callData } of args[0]) {
      results.push(await execute(target, callData, allowances));
    }
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
  }

  const client: PublicClient = createPublicClient({
    chain: base as Chain,
    batch: { multicall: { batchSize: 1024, wait: 0 } },
    transport: custom(
      {
        async request({ method, params }) {
          requests.push(method);
          if (token.rpcDown) throw new Error('rpc down');
          if (method === 'eth_call') return multicall(params[0].data);
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  });
  return { client, requests, permitOwners };
}

function detect(token: FakeToken, knownDomain?: PermitDomain) {
  return detectPermit(createClient(token).client, TOKEN, CHAIN_ID, knownDomain);
}

const supports = (kind: PermitKind, domain: PermitDomain) => ({ status: 'supported', permit: { kind, domain } });
const separator = (domain: PermitDomain) => ({ name: 'Token', DOMAIN_SEPARATOR: domainSeparator({ domain }) });

describe('detectPermit', () => {
  it.each(['ERC2612', 'ERC7597', 'DAI'] as const)('finds a %s permit', async kind => {
    expect(await detect({ kinds: [kind], getters: separator(DOMAIN) })).toEqual(supports(kind, DOMAIN));
  });

  it('prefers ERC7597 over ERC2612', async () => {
    const result = await detect({ kinds: ['ERC2612', 'ERC7597'], getters: separator(DOMAIN) });
    expect(result).toEqual(supports('ERC7597', DOMAIN));
  });

  it.each<[string, PermitDomain, FakeToken['getters']]>([
    ['no version', { name: 'Token', chainId: CHAIN_ID, verifyingContract: TOKEN }, {}],
    ['version from getter', { ...DOMAIN, version: '7.1' }, { version: '7.1' }],
    ['yearn name', { ...DOMAIN, name: 'Yearn Vault', version: '0.4.3' }, { apiVersion: '0.4.3' }],
    [
      'chain id as salt',
      { name: 'Token', version: '1', verifyingContract: TOKEN, salt: pad(toHex(CHAIN_ID), { size: 32 }) },
      {},
    ],
  ])('guesses a domain with %s', async (_, domain, getters) => {
    const result = await detect({ kinds: ['ERC2612'], domain, getters: { ...separator(domain), ...getters } });
    expect(result).toEqual(supports('ERC2612', domain));
  });

  it.each<[string, PermitDomain]>([
    ['EURA (previously agEUR)', { ...DOMAIN, name: 'agEUR' }],
    ['Wrapped eETH', { ...DOMAIN, name: 'EtherFi wrapped ETH' }],
    ['frxUSD/USDC', { ...DOMAIN, name: 'FRAX/USDC' }],
    ['crvUSD/frxUSD', { ...DOMAIN, name: 'crvUSD/Frax' }],
    ['Hypha Staked AVAX', { ...DOMAIN, name: 'Hypha Staked AVAX', version: '\u0002' }],
    ['DEUS', { ...DOMAIN, name: '' }],
    ['ETHPlus', { ...DOMAIN, name: 'ETHPlus', version: '2.1.0' }],
  ])('matches the domain of %s, which differs from its getters', async (name, domain) => {
    const getters = { name, version: '9', DOMAIN_SEPARATOR: domainSeparator({ domain }) };
    expect(await detect({ kinds: ['ERC2612'], domain, getters })).toEqual(supports('ERC2612', domain));
  });

  it('knows the domain of Graph Token, which has no getters for it', async () => {
    const salt = '0xe33842a7acd1d5a1d28f25a931703e5605152dc48d64dc4716efdae1f5659591';
    const domain = { ...DOMAIN, name: 'Graph Token', version: '0', salt } as const;
    const result = await detect({ kinds: ['ERC2612'], domain, getters: { name: 'Graph Token' } });
    expect(result).toEqual(supports('ERC2612', domain));
  });

  it('matches the separator of domainSeparator()', async () => {
    const domain = { ...DOMAIN, name: 'KyberDMM LP' };
    const getters = { name: 'KyberDMM LP USDC-jCHF', domainSeparator: domainSeparator({ domain }) };
    expect(await detect({ kinds: ['ERC2612'], domain, getters })).toEqual(supports('ERC2612', domain));
  });

  it('matches the separator of getDomainSeperator()', async () => {
    const getters = { name: 'Token', getDomainSeperator: domainSeparator({ domain: DOMAIN }) };
    expect(await detect({ kinds: ['DAI'], getters })).toEqual(supports('DAI', DOMAIN));
  });

  it('guesses the domain when there is no separator to match', async () => {
    const result = await detect({ kinds: ['ERC2612'], getters: { name: 'Token' } });
    expect(result).toEqual(supports('ERC2612', DOMAIN));
  });

  it('reads only the fields in use from eip712Domain()', async () => {
    const domain = { name: 'Unguessable', chainId: CHAIN_ID, verifyingContract: TOKEN };
    const result = await detect({ kinds: ['ERC2612'], domain, eip712Domain: encodeEip5267('0x0d', domain) });
    expect(result).toEqual(supports('ERC2612', domain));
  });

  it('ignores an eip712Domain() of another shape', async () => {
    const eip712Domain = encodeAbiParameters([{ type: 'string' }, { type: 'string' }], ['Token', '1']);
    const result = await detect({ kinds: ['ERC2612'], eip712Domain, getters: separator(DOMAIN) });
    expect(result).toEqual(supports('ERC2612', DOMAIN));
  });

  it.each<[string, PermitDomain]>([
    ['token', { ...DOMAIN, verifyingContract: OTHER }],
    ['chain', { ...DOMAIN, chainId: 1 }],
  ])('does not use the domain of another %s', async (_, domain) => {
    const token = { kinds: ['ERC2612' as const], domain, eip712Domain: encodeEip5267('0x0f', domain) };
    expect(await detect(token, domain)).toMatchObject({ status: 'unsure' });
  });

  it('uses a known domain without reading the token', async () => {
    const domain = { ...DOMAIN, name: 'Old Name' };
    const { client, requests } = createClient({ kinds: ['ERC2612'], domain });
    expect(await detectPermit(client, TOKEN, CHAIN_ID, domain)).toEqual(supports('ERC2612', domain));
    expect(requests).toEqual(['eth_call']);
  });

  it('finds the new domain when the known domain no longer works', async () => {
    const result = await detect({ kinds: ['ERC2612'], getters: separator(DOMAIN) }, { ...DOMAIN, version: '9' });
    expect(result).toEqual(supports('ERC2612', DOMAIN));
  });

  it.each(['nonce', 'getNonce', '_nonces'])('finds the nonce with %s()', async nonceFunction => {
    const result = await detect({ kinds: ['ERC2612'], getters: separator(DOMAIN), nonceFunction });
    expect(result).toEqual({ status: 'supported', permit: { kind: 'ERC2612', domain: DOMAIN, nonceFunction } });
  });

  it('is unsupported when it has no nonces, without trying a permit', async () => {
    const { client, requests } = createClient({ nonceFunction: null, getters: separator(DOMAIN) });
    expect(await detectPermit(client, TOKEN, CHAIN_ID)).toEqual({ status: 'unsupported' });
    expect(requests).toEqual(['eth_call']);
  });

  it('is unsupported when a fallback accepts every call', async () => {
    expect(await detect({ nonceFunction: null, hasFallback: true })).toEqual({ status: 'unsupported' });
  });

  it('is unsupported when a fallback accepts the permit without setting an allowance', async () => {
    const result = await detect({ hasFallback: true, getters: separator(DOMAIN) });
    expect(result).toEqual({ status: 'unsupported' });
  });

  it.each([
    ['was never set', zeroHash],
    ['is known to be unusable', '0x8d38bff3de880885f7638027341cf8dbbdbf33f05204f0f79849a330f262a9e0'],
  ])('is unsupported when the domain separator %s', async (_, DOMAIN_SEPARATOR) => {
    const getters = { name: 'Token', DOMAIN_SEPARATOR };
    expect(await detect({ getters })).toEqual({ status: 'unsupported' });
  });

  it('is unsupported when the hashes in the domain separator were never initialized', async () => {
    const getters = {
      name: 'Token',
      // EIP712Domain type hash, name hash of zero, version hash of zero, chain id, token
      DOMAIN_SEPARATOR: keccak256(
        concat([
          '0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f',
          zeroHash,
          zeroHash,
          toHex(CHAIN_ID, { size: 32 }),
          pad(TOKEN),
        ])
      ),
    };
    expect(await detect({ getters })).toEqual({ status: 'unsupported' });
  });

  it('is unsupported when the permit does not work with the domain of the separator', async () => {
    expect(await detect({ getters: separator(DOMAIN) })).toEqual({ status: 'unsupported' });
  });

  it('is unsupported when the permit does not work with the domain of eip712Domain()', async () => {
    const eip712Domain = encodeEip5267('0x0f', DOMAIN);
    expect(await detect({ eip712Domain })).toEqual({ status: 'unsupported' });
  });

  it('is unsure when the separator does not match a guess', async () => {
    const domain = { ...DOMAIN, name: 'Old Name' };
    const result = await detect({ kinds: ['ERC2612'], domain, getters: { ...separator(domain) } });
    expect(result).toMatchObject({ status: 'unsure' });
  });

  it('is unsupported when nonces are only for delegation, without trying a permit', async () => {
    const getters = { name: 'Token', DELEGATION_TYPEHASH: zeroHash };
    const { client, requests } = createClient({ kinds: ['ERC2612'], getters });
    expect(await detectPermit(client, TOKEN, CHAIN_ID)).toEqual({ status: 'unsupported' });
    expect(requests).toEqual(['eth_call']);
  });

  it('uses a different owner for each permit in a multicall, and the same ones for each token', async () => {
    const ownersOf = async () => {
      const { client, permitOwners } = createClient({
        getters: separator(DOMAIN),
        eip712Domain: encodeEip5267('0x0f', DOMAIN),
      });
      await detectPermit(client, TOKEN, CHAIN_ID);
      return permitOwners;
    };
    const owners = await ownersOf();
    expect(owners).toHaveLength(6);
    expect(new Set(owners).size).toBe(6);
    expect(await ownersOf()).toEqual(owners);
  });

  it('tries a permit when nonces are for delegation and permit', async () => {
    const getters = { name: 'Token', DELEGATION_TYPEHASH: zeroHash, PERMIT_TYPEHASH: zeroHash };
    expect(await detect({ kinds: ['ERC2612'], getters })).toEqual(supports('ERC2612', DOMAIN));
  });

  it('is unsure when there is no separator and no guess works', async () => {
    expect(await detect({ getters: { name: 'Token' } })).toMatchObject({ status: 'unsure' });
  });

  it('is unsure when the nonce can not be read', async () => {
    const { client } = createClient({ kinds: ['ERC2612'], nonceFunction: null });
    expect(await detectPermit(client, TOKEN, CHAIN_ID, DOMAIN)).toMatchObject({ status: 'unsure' });
  });

  it('throws when the RPC fails', async () => {
    await expect(detect({ rpcDown: true })).rejects.toThrow('rpc down');
  });
});
