import {
  BaseError,
  CallExecutionError,
  ContractFunctionExecutionError,
  ExecutionRevertedError,
  RawContractError,
} from 'viem';

/**
 * Whether the call failed, rather than the rpc request. Within a multicall, a call fails on its own as a
 * RawContractError; when the whole multicall request fails, even as "execution reverted" (e.g. out of gas under the
 * node's eth_call limit), its calls can't be told apart, so that is an rpc failure.
 */
export function isCallFailure(err: BaseError, batched: boolean): boolean {
  // how client.multicall reports the whole multicall failing
  if (err.walk(e => e instanceof ContractFunctionExecutionError && e.functionName === 'aggregate3')) return false;
  if (!err.walk(e => e instanceof CallExecutionError)) return true;
  return err.walk(e => e instanceof RawContractError || (!batched && e instanceof ExecutionRevertedError)) !== null;
}

/** For client.multicall with `allowFailure`, which reports an rpc failure as the failure of each call */
export function throwIfMulticallFailed(results: readonly { error?: Error }[]): void {
  for (const { error } of results) {
    if (error && !(error instanceof BaseError && isCallFailure(error, true))) {
      throw error;
    }
  }
}
