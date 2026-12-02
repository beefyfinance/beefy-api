import { addressBook } from '@beefyfinance/blockchain-addressbook';
import { isEqual, omitBy, sortBy } from 'lodash-es';
import type { Address, PublicClient } from 'viem';
import { deleteKey, getKey, setKey } from '../../utils/cache/index.ts';
import { type ApiChain, isApiChain, SupportedChains, toChainId } from '../../utils/chain.ts';
import { envNumber } from '../../utils/env.ts';
import { getLoggerFor } from '../../utils/logger/index.ts';
import { withTimeout } from '../../utils/promise.ts';
import { serviceEventBus } from '../../utils/ServiceEventBus.ts';
import { sleep } from '../../utils/time.ts';
import { getRPCClient } from '../rpc/client.ts';
import { getTokensForChain, isTokenErc20 } from '../tokens/tokens.ts';
import { detectPermit } from './detect.ts';
import { afterDetection, afterFailure, getDueAt, isDue, isStale } from './schedule.ts';
import type { PermitDetection, PermitEntry, TokenPermit } from './types.ts';

const logger = getLoggerFor({ module: 'permits' });

const CACHE_KEY_ROOT = 'permits';
export const INIT_DELAY = envNumber('PERMITS_INIT_DELAY', 30 * 1000);
/** between the first update of each chain */
export const CHAIN_STAGGER = envNumber('PERMITS_CHAIN_STAGGER', 10 * 1000);
/** between tokens of the same chain */
export const TOKEN_DELAY = envNumber('PERMITS_TOKEN_DELAY', 500);
/** between the end of a chain's update and the start of its next */
export const UPDATE_INTERVAL = 10 * 60 * 1000;
const TOKEN_TIMEOUT = 2 * 60 * 1000;
const SAVE_EVERY = 25;
/** the chain's RPCs are likely down, so leave its other tokens to the next update */
export const MAX_CONSECUTIVE_FAILURES = 5;

/** keyed by lowercase address */
type PermitEntries = Record<string, PermitEntry>;

const entriesByChain: Partial<Record<ApiChain, PermitEntries>> = {};

function getEntries(chain: ApiChain): PermitEntries {
  return (entriesByChain[chain] ??= {});
}

function getAddresses(chain: ApiChain): Address[] {
  return Object.values(getTokensForChain(chain))
    .filter(isTokenErc20)
    .map(token => token.address);
}

/** undefined if the token has not been checked yet */
export function getPermitDetection(chain: ApiChain, address: string): PermitDetection | undefined {
  return getEntries(chain)[address.toLowerCase()]?.detection;
}

/** Tokens which support permit, keyed by checksummed address */
export function getPermitsForChain(chain: ApiChain): Record<Address, TokenPermit> {
  const permits: Record<Address, TokenPermit> = {};
  for (const address of getAddresses(chain)) {
    const detection = getPermitDetection(chain, address);
    if (detection?.status === 'supported') {
      permits[address] = detection.permit;
    }
  }
  return permits;
}

/** Returns whether the check completed */
async function updateToken(chain: ApiChain, client: PublicClient, address: Address): Promise<boolean> {
  const entries = getEntries(chain);
  const key = address.toLowerCase();
  const previous = entries[key];
  const permit = previous?.detection?.status === 'supported' ? previous.detection.permit : undefined;
  try {
    const detection = await withTimeout(detectPermit(client, address, toChainId(chain), permit?.domain), TOKEN_TIMEOUT);
    entries[key] = afterDetection(previous, detection, Date.now());
    if (permit && !isEqual(previous?.detection, detection)) {
      logger.warn({ chain, address, previous: permit, detection }, 'token permit changed');
    }
    return true;
  } catch (err) {
    entries[key] = afterFailure(previous, Date.now());
    logger.debug({ chain, address, err }, 'token permit check failed');
    return false;
  }
}

async function save(chain: ApiChain) {
  await setKey(getCacheKey(chain), getEntries(chain), { compress: true });
}

async function updateChain(chain: ApiChain) {
  const start = Date.now();
  const entries = getEntries(chain);
  const due = sortBy(
    getAddresses(chain).filter(address => isDue(entries[address.toLowerCase()], start)),
    address => {
      const entry = entries[address.toLowerCase()];
      return entry ? getDueAt(entry) : 0;
    }
  );
  if (due.length === 0) {
    return;
  }

  logger.info({ chain, due: due.length }, 'token permits update started');
  const client = getRPCClient(toChainId(chain));
  let checked = 0;
  let consecutiveFailures = 0;
  for (const address of due) {
    if (checked > 0) {
      await sleep(TOKEN_DELAY);
    }
    const completed = await updateToken(chain, client, address);
    consecutiveFailures = completed ? 0 : consecutiveFailures + 1;
    ++checked;
    if (checked % SAVE_EVERY === 0) {
      await save(chain);
      logger.debug({ chain, checked, due: due.length }, 'token permits update in progress');
    }
    if (consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
      logger.warn({ chain, checked, due: due.length }, 'too many failed checks, stopping update');
      break;
    }
  }

  await save(chain);
  logger.info(
    {
      chain,
      checked,
      due: due.length,
      supported: Object.keys(getPermitsForChain(chain)).length,
      durationMs: Date.now() - start,
    },
    'token permits updated'
  );
}

function scheduleUpdate(chain: ApiChain, delay: number) {
  setTimeout(() => {
    updateChain(chain)
      .catch(err => logger.error({ chain, err }, 'update failed'))
      .finally(() => scheduleUpdate(chain, UPDATE_INTERVAL));
  }, delay);
}

function getCacheKey(chain: string): string {
  return `${CACHE_KEY_ROOT}/${chain}`;
}

async function loadFromCache() {
  const now = Date.now();
  await Promise.all(
    SupportedChains.map(async chain => {
      const cached = await getKey<PermitEntries>(getCacheKey(chain));
      if (cached) {
        entriesByChain[chain] = omitBy(cached, entry => isStale(entry, now));
      }
    })
  );
}

async function deleteUnsupportedFromCache() {
  const unsupported = Object.keys(addressBook).filter(chain => !isApiChain(chain));
  await Promise.all(unsupported.map(chain => deleteKey(getCacheKey(chain))));
}

export async function initPermitService() {
  await Promise.all([loadFromCache(), deleteUnsupportedFromCache()]);
  await serviceEventBus.waitForFirstEvent('tokens/updated');
  logger.info({ chainCount: SupportedChains.length, delayMs: INIT_DELAY }, 'token permits updates scheduled');
  SupportedChains.forEach((chain, i) => scheduleUpdate(chain, INIT_DELAY + i * CHAIN_STAGGER));
}
