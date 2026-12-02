import { isAddress } from 'viem';
import { keysToObject } from '../../utils/array.ts';
import { SupportedChains } from '../../utils/chain.ts';
import { sendNotFound, sendSuccess, withErrorHandling } from '../../utils/koa.ts';
import { getTokenByAddress } from '../tokens/tokens.ts';
import { withChainId } from '../vaults/helpers.ts';
import { getPermitDetection, getPermitsForChain } from './service.ts';

export const getPermits = withErrorHandling(async ctx => {
  sendSuccess(ctx, keysToObject(SupportedChains, getPermitsForChain));
});

export const getChainPermits = withChainId(async (ctx, chainId) => {
  sendSuccess(ctx, getPermitsForChain(chainId));
});

export const getTokenPermit = withChainId(async (ctx, chainId) => {
  const { address } = ctx.params;
  if (!isAddress(address, { strict: false }) || !getTokenByAddress(address, chainId)) {
    sendNotFound(ctx, { error: 'Token not found' });
    return;
  }
  sendSuccess(ctx, getPermitDetection(chainId, address) ?? { status: 'pending' });
});
