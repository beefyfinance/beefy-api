import { createPublicClient, custom, encodeFunctionResult, type Hex, multicall3Abi, parseAbi } from 'viem';
import { base } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { throwIfMulticallFailed } from './errors.ts';

const abi = parseAbi(['function version() view returns (string)']);
const contract = { address: base.contracts.multicall3.address, abi, functionName: 'version' } as const;

type Result = { success: boolean; returnData: Hex };

const SUCCESS: Result = {
  success: true,
  returnData: encodeFunctionResult({ abi, functionName: 'version', result: '1' }),
};

function rpcError(code: number, message: string, data?: Hex): Error {
  return Object.assign(new Error(message), { code, data });
}

function multicall(batching: boolean, respond: () => Hex) {
  const client = createPublicClient({
    chain: base,
    batch: batching ? { multicall: { wait: 0 } } : undefined,
    transport: custom({ request: async () => respond() }, { retryCount: 0 }),
  });
  return client.multicall({ batchSize: 0, contracts: [contract, contract] });
}

describe.each([
  ['a batching client', true],
  ['a client that does not batch', false],
])('throwIfMulticallFailed with %s', (_, batching) => {
  it.each<[string, Result]>([
    ['reverts', { success: false, returnData: '0x' }],
    ['reverts with data', { success: false, returnData: '0x08c379a0' }],
    ['returns nothing', { success: true, returnData: '0x' }],
    ['returns data that can not be decoded', { success: true, returnData: '0x1234' }],
  ])('does not throw when a call %s', async (_name, result) => {
    const results = await multicall(batching, () =>
      encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: [result, SUCCESS] })
    );
    expect(results.map(({ status }) => status)).toEqual(['failure', 'success']);
    expect(() => throwIfMulticallFailed(results)).not.toThrow();
  });

  it.each<[string, () => Hex]>([
    [
      'is not answered',
      () => {
        throw new Error('fetch failed');
      },
    ],
    [
      'is reported as reverted',
      () => {
        throw rpcError(3, 'execution reverted', '0x');
      },
    ],
    [
      'is reported as reverted, without its error code',
      () => {
        throw rpcError(-32000, 'execution reverted');
      },
    ],
    [
      'runs out of gas',
      () => {
        throw rpcError(-32000, 'out of gas');
      },
    ],
    [
      'is rate limited',
      () => {
        throw rpcError(-32005, 'limit exceeded');
      },
    ],
    ['returns nothing', () => '0x'],
  ])('throws when the whole multicall %s', async (_name, respond) => {
    const results = await multicall(batching, respond);
    expect(() => throwIfMulticallFailed(results)).toThrow();
  });
});
