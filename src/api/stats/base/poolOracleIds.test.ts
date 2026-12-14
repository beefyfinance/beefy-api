import { addressBook } from '@beefyfinance/blockchain-addressbook';
import { describe, expect, it } from 'vitest';
import aerodromeLpPools from '../../../data/base/aerodromeLpPools.json' with { type: 'json' };
import aerodromeStableLpPools from '../../../data/base/aerodromeStableLpPools.json' with { type: 'json' };
import aeroV2LpPools from '../../../data/base/aeroV2LpPools.json' with { type: 'json' };
import aeroV2StableLpPools from '../../../data/base/aeroV2StableLpPools.json' with { type: 'json' };
import alienBaseBunniPools from '../../../data/base/alienBaseBunniPools.json' with { type: 'json' };
import alienBaseLpPools from '../../../data/base/alienBaseLpPools.json' with { type: 'json' };

type PoolToken = { address: string; oracleId: string };
type Pool = { name: string; lp0: PoolToken; lp1: PoolToken };

const poolFiles: Record<string, Pool[]> = {
  aeroV2LpPools,
  aeroV2StableLpPools,
  aerodromeLpPools,
  aerodromeStableLpPools,
  alienBaseBunniPools,
  alienBaseLpPools,
};

const oracleIdsByAddress = new Map<string, Set<string>>();
for (const token of Object.values(addressBook.base.tokens)) {
  const address = token.address.toLowerCase();
  const oracleIds = oracleIdsByAddress.get(address) ?? new Set<string>();
  oracleIds.add(token.oracleId);
  oracleIdsByAddress.set(address, oracleIds);
}

describe('base lp pool token oracleIds', () => {
  for (const [file, pools] of Object.entries(poolFiles)) {
    it(`${file} uses the address book oracleId of each token`, () => {
      const mismatches = pools.flatMap(pool =>
        [pool.lp0, pool.lp1].flatMap(token => {
          const expected = oracleIdsByAddress.get(token.address.toLowerCase());
          return expected && !expected.has(token.oracleId)
            ? [`${pool.name}: ${token.oracleId} should be ${[...expected].join(' or ')}`]
            : [];
        })
      );

      expect(mismatches).toStrictEqual([]);
    });
  }
});
