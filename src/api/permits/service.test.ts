import type { Address } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { detectPermit } from './detect.ts';
import { DETECTION_VERSION } from './detect.ts';
import type { PermitDetection, PermitEntry } from './types.ts';

const A: Address = '0x000000000000000000000000000000000000000A';
const B: Address = '0x000000000000000000000000000000000000000b';
const C: Address = '0x000000000000000000000000000000000000000C';
const NOW = 1_800_000_000_000;
const SUPPORTED: PermitDetection = { status: 'supported', permit: { kind: 'ERC2612', domain: { name: 'Token' } } };
const UNSUPPORTED: PermitDetection = { status: 'unsupported' };

const mocks = vi.hoisted(() => ({
  detectPermit: vi.fn<typeof detectPermit>(),
  getTokensForChain: vi.fn<(chain: string) => Record<string, { type: string; address: string }>>(),
  getKey: vi.fn<(key: string) => Promise<unknown>>(),
  setKey: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  deleteKey: vi.fn<(key: string) => Promise<void>>(),
}));
vi.mock('./detect.ts', async importOriginal => ({
  ...(await importOriginal<object>()),
  detectPermit: mocks.detectPermit,
}));
vi.mock('../rpc/client.ts', () => ({ getRPCClient: () => ({}) }));
vi.mock('../tokens/tokens.ts', () => ({
  getTokensForChain: mocks.getTokensForChain,
  isTokenErc20: (token: { type: string }) => token.type === 'erc20',
}));
vi.mock('../../utils/cache/index.ts', () => ({
  getKey: mocks.getKey,
  setKey: mocks.setKey,
  deleteKey: mocks.deleteKey,
}));
vi.mock('../../utils/ServiceEventBus.ts', () => ({
  serviceEventBus: { waitForFirstEvent: () => Promise.resolve(true) },
}));
vi.mock('../../utils/chain.ts', async importOriginal => ({
  ...(await importOriginal<object>()),
  SupportedChains: ['base', 'arbitrum'],
}));
vi.mock('../../utils/logger/index.ts', () => ({
  getLoggerFor: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const checked = () => mocks.detectPermit.mock.calls.map(([, address]) => address);

function setTokens(chain: string, addresses: Address[]) {
  mocks.getTokensForChain.mockImplementation(requested =>
    requested === chain
      ? {
          native: { type: 'native', address: 'native' },
          ...Object.fromEntries(addresses.map(address => [address.toLowerCase(), { type: 'erc20', address }])),
        }
      : {}
  );
}

async function startService() {
  vi.resetModules();
  const service = await import('./service.ts');
  await service.initPermitService();
  return service;
}

describe('permit service', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    mocks.getKey.mockResolvedValue(undefined);
    mocks.setKey.mockResolvedValue();
    mocks.deleteKey.mockResolvedValue();
    mocks.detectPermit.mockResolvedValue(SUPPORTED);
    setTokens('base', [A, B, C]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('checks the tokens of a chain one at a time', async () => {
    const { INIT_DELAY, TOKEN_DELAY } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY);
    expect(checked()).toEqual([A]);
    await vi.advanceTimersByTimeAsync(TOKEN_DELAY);
    expect(checked()).toEqual([A, B]);
    await vi.advanceTimersByTimeAsync(TOKEN_DELAY);
    expect(checked()).toEqual([A, B, C]);
  });

  it('staggers the chains', async () => {
    setTokens('arbitrum', [A]);
    const { INIT_DELAY, CHAIN_STAGGER } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY + CHAIN_STAGGER - 1);
    expect(checked()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checked()).toEqual([A]);
  });

  it('serves the tokens that support permit and what is known of each token', async () => {
    mocks.detectPermit.mockImplementation(async (_, address) => (address === A ? SUPPORTED : UNSUPPORTED));
    const service = await startService();
    await vi.advanceTimersByTimeAsync(service.INIT_DELAY + service.TOKEN_DELAY);
    expect(service.getPermitsForChain('base')).toEqual({ [A]: SUPPORTED.permit });
    expect(service.getPermitDetection('base', B)).toEqual(UNSUPPORTED);
    expect(service.getPermitDetection('base', C)).toBeUndefined();
  });

  it('does not serve tokens which are no longer listed', async () => {
    const service = await startService();
    await vi.advanceTimersByTimeAsync(service.INIT_DELAY);
    setTokens('base', [B]);
    expect(service.getPermitsForChain('base')).toEqual({});
  });

  it('checks tokens added later in the next update', async () => {
    setTokens('base', [A]);
    const { INIT_DELAY, UPDATE_INTERVAL } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY);
    setTokens('base', [A, B]);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL);
    expect(checked()).toEqual([A, B]);
  });

  it('starts from the cache, checking only what is due', async () => {
    const entry = (overrides: Partial<PermitEntry>): PermitEntry => ({
      version: DETECTION_VERSION,
      detection: SUPPORTED,
      misses: 0,
      failures: 0,
      lastCheckAt: NOW,
      ...overrides,
    });
    mocks.getKey.mockImplementation(async key =>
      key === 'permits/base'
        ? { [A.toLowerCase()]: entry({}), [B.toLowerCase()]: entry({ version: DETECTION_VERSION - 1 }) }
        : undefined
    );
    const service = await startService();
    expect(Object.keys(service.getPermitsForChain('base'))).toEqual([A, B]);

    await vi.advanceTimersByTimeAsync(service.INIT_DELAY + 3 * service.TOKEN_DELAY);
    expect(checked()).toEqual([C, B]);
  });

  it('drops entries that are long past due from the cache', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const entry = { version: DETECTION_VERSION, detection: SUPPORTED, misses: 0, failures: 0 };
    mocks.getKey.mockImplementation(async key =>
      key === 'permits/base'
        ? {
            [A.toLowerCase()]: { ...entry, lastCheckAt: NOW - 2 * DAY + 1 },
            [B.toLowerCase()]: { ...entry, lastCheckAt: NOW - 2 * DAY },
          }
        : undefined
    );
    const service = await startService();
    expect(Object.keys(service.getPermitsForChain('base'))).toEqual([A]);
  });

  it('deletes the cache of chains that are not supported', async () => {
    await startService();
    const deleted = mocks.deleteKey.mock.calls.map(([key]) => key);
    expect(deleted).toContain('permits/heco');
    expect(deleted).not.toContain('permits/base');
  });

  it('tries the last working domain first', async () => {
    setTokens('base', [A]);
    const { INIT_DELAY, UPDATE_INTERVAL } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY);
    expect(mocks.detectPermit.mock.lastCall?.[3]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + UPDATE_INTERVAL);
    expect(mocks.detectPermit).toHaveBeenCalledTimes(2);
    expect(mocks.detectPermit.mock.lastCall?.[3]).toEqual({ name: 'Token' });
  });

  it('keeps serving the last result when a check fails', async () => {
    setTokens('base', [A]);
    const service = await startService();
    await vi.advanceTimersByTimeAsync(service.INIT_DELAY);
    mocks.detectPermit.mockRejectedValue(new Error('rpc down'));
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(mocks.detectPermit).toHaveBeenCalledTimes(2);
    expect(service.getPermitDetection('base', A)).toEqual(SUPPORTED);
  });

  it('stops an update after too many failures in a row', async () => {
    const addresses = Array.from({ length: 8 }, (_, i): Address => `0x${'0'.repeat(39)}${i + 1}`);
    setTokens('base', addresses);
    mocks.detectPermit.mockRejectedValue(new Error('rpc down'));
    const { INIT_DELAY, TOKEN_DELAY, MAX_CONSECUTIVE_FAILURES, UPDATE_INTERVAL } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY + 8 * TOKEN_DELAY);
    expect(checked()).toEqual(addresses.slice(0, MAX_CONSECUTIVE_FAILURES));

    mocks.detectPermit.mockClear();
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL);
    expect(checked()[0]).toBe(addresses[MAX_CONSECUTIVE_FAILURES]);
  });

  it('saves each chain to its own key', async () => {
    setTokens('base', [A]);
    const { INIT_DELAY } = await startService();
    await vi.advanceTimersByTimeAsync(INIT_DELAY);
    expect(mocks.setKey).toHaveBeenCalledWith(
      'permits/base',
      { [A.toLowerCase()]: expect.objectContaining({ detection: SUPPORTED }) },
      { compress: true }
    );
  });
});
