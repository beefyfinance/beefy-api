import { afterEach, expect, it, vi } from 'vitest';
import { fetchAppPromos, fetchAppVaults } from '../../utils/appConfigs.ts';
import { initRawConfigService } from './getRawConfigs.ts';

vi.mock('../../utils/chain.ts', () => ({
  RawChains: ['fantom', 'heco', 'ethereum'],
  isApiChain: (chain: string) => chain === 'ethereum',
}));
vi.mock('../../utils/appConfigs.ts', () => ({
  fetchAppVaults: vi.fn().mockResolvedValue([]),
  fetchAppPromos: vi.fn().mockResolvedValue([]),
  restoreAppConfigs: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../utils/getVaults.ts', () => ({}));
vi.mock('../boosts/fetchBoostData.ts', () => ({}));
vi.mock('../../utils/logger/index.ts', () => ({ getLoggerFor: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../utils/env.ts', () => ({ envNumber: () => 0 }));

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it('retries only the failed chain and resumes daily refresh after recovery', async () => {
  vi.useFakeTimers();
  vi.mocked(fetchAppVaults).mockRejectedValueOnce(new Error('temporary error'));
  await initRawConfigService();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.mocked(fetchAppVaults).mock.calls).toEqual([['fantom'], ['heco']]);
  const retry = 5 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  await vi.advanceTimersByTimeAsync(retry);
  for (const fetch of [fetchAppVaults, fetchAppPromos]) {
    expect(vi.mocked(fetch).mock.calls).toEqual([['fantom'], ['heco'], ['fantom']]);
  }
  await vi.advanceTimersByTimeAsync(day - retry);
  expect(fetchAppVaults).toHaveBeenCalledTimes(4);
  expect(fetchAppVaults).toHaveBeenLastCalledWith('heco');
  await vi.advanceTimersByTimeAsync(retry);
  expect(fetchAppVaults).toHaveBeenCalledTimes(5);
  expect(fetchAppVaults).toHaveBeenLastCalledWith('fantom');
});
