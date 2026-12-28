import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiChainId } from '../../../../utils/chain.ts';
import { getMerklApys } from '../getMerklApys.ts';
import { getMorphoApys } from './getMorphoApys.ts';

vi.mock('../../../vaults/getVaultFees.ts', () => ({ getTotalPerformanceFeeForVault: () => 0 }));
vi.mock('../getMerklApys.ts', () => ({ getMerklApys: vi.fn() }));

const v1 = { name: 'v1-vault', address: '0x1111111111111111111111111111111111111111' };
const v2 = { name: 'v2-vault', address: '0x2222222222222222222222222222222222222222', v2: true };

function mockApi(responses: Record<string, number | null>, merkl: number[]) {
  const urls: string[] = [];
  vi.mocked(getMerklApys).mockResolvedValue(merkl);
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    const address = Object.keys(responses).find(a => url.includes(a));
    if (!address) return new Response('gone', { status: 410 });
    return Response.json({ data: { apy: responses[address] } });
  });
  return urls;
}

afterEach(() => vi.unstubAllGlobals());

describe('getMorphoApys', () => {
  it('reads each vault version from its own route and adds merkl rewards', async () => {
    const urls = mockApi({ [v1.address]: 0.05, [v2.address]: 0.04 }, [0, 0.02]);
    const { apys, apyBreakdowns } = await getMorphoApys(ApiChainId.base, [v1, v2]);

    expect(urls).toEqual([
      `https://api.morpho.org/v0/vaults-v1/8453:${v1.address}/apy-averages?lookback=six_hours`,
      `https://api.morpho.org/v1/vaults-v2/8453:${v2.address}/apy-averages?lookback=one_hour`,
    ]);
    expect(apys[v1.name]).toBeCloseTo(0.05, 6);
    expect(apyBreakdowns[v2.name].lendingApr).toBeCloseTo(0.04, 6);
    expect(apyBreakdowns[v2.name].vaultApr).toBeCloseTo(0.02, 6);
  });

  it('leaves out a vault whose request fails instead of reporting 0', async () => {
    mockApi({ [v2.address]: 0.04 }, [0, 0]);
    const { apys } = await getMorphoApys(ApiChainId.base, [v1, v2]);

    expect(apys).not.toHaveProperty(v1.name);
    expect(apys[v2.name]).toBeCloseTo(0.04, 6);
  });

  it('reports 0 when the api has no meaningful apy for a vault', async () => {
    mockApi({ [v1.address]: null }, [0]);
    const { apys } = await getMorphoApys(ApiChainId.base, [v1]);

    expect(apys[v1.name]).toBe(0);
  });
});
