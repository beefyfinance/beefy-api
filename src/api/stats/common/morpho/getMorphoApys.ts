import type { ApiChainId } from '../../../../utils/chain.ts';
import { getJson } from '../../../../utils/http/index.ts';
import { getLoggerFor } from '../../../../utils/logger/index.ts';
import { type ApyBreakdownRequest, getApyBreakdown } from '../getApyBreakdownNew.ts';
import { getMerklApys } from '../getMerklApys.ts';

const logger = getLoggerFor({ module: 'apy', component: 'morpho' });

const MORPHO_API_URL = 'https://api.morpho.org';
const REQUEST_TIMEOUT = 30 * 1000;

export type MorphoPool = {
  name: string;
  address: string;
  v2?: boolean;
};

type MorphoApyResponse = {
  data: {
    /** decimal fraction, after vault fees, excluding rewards; null when there is no meaningful return, e.g. a nearly empty vault */
    apy: number | null;
  };
};

const getVaultApy = async (chainId: ApiChainId, pool: MorphoPool): Promise<number> => {
  const path = pool.v2 ? 'v1/vaults-v2' : 'v0/vaults-v1';
  const { data } = await getJson<MorphoApyResponse>({
    url: `${MORPHO_API_URL}/${path}/${chainId}:${pool.address}/apy-averages`,
    params: { lookback: pool.v2 ? 'one_hour' : 'six_hours' },
    timeout: REQUEST_TIMEOUT,
  });
  return data.apy ?? 0;
};

export const getMorphoApys = async (chainId: ApiChainId, pools: MorphoPool[]) => {
  const [vaultApys, merklApys] = await Promise.all([
    Promise.allSettled(pools.map(pool => getVaultApy(chainId, pool))),
    getMerklApys(chainId, pools),
  ]);

  const requests: ApyBreakdownRequest[] = [];
  pools.forEach((pool, i) => {
    const vaultApy = vaultApys[i];
    if (vaultApy.status === 'rejected') {
      // leave the pool out so its last known apy is kept, rather than reporting 0
      logger.warn({ err: vaultApy.reason, chain: chainId, pool: pool.name }, 'vault apy fetch failed');
      return;
    }
    requests.push({ vaultId: pool.name, vault: merklApys[i], lending: vaultApy.value });
  });

  return getApyBreakdown(requests);
};
