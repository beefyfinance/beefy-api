import { describe, expect, it } from 'vitest';
import { DETECTION_VERSION } from './detect.ts';
import {
  afterDetection,
  afterFailure,
  FAILURE_BACKOFF,
  getDueAt,
  isDue,
  isStale,
  MISS_BACKOFF,
  STALE_AFTER,
  SUPPORTED_INTERVAL,
} from './schedule.ts';
import type { PermitDetection, PermitEntry } from './types.ts';

const NOW = 1_800_000_000_000;
const SUPPORTED: PermitDetection = { status: 'supported', permit: { kind: 'ERC2612', domain: { name: 'Token' } } };
const UNSUPPORTED: PermitDetection = { status: 'unsupported' };
const UNSURE: PermitDetection = { status: 'unsure', reason: 'reason' };

const delayOf = (entry: PermitEntry) => getDueAt(entry) - NOW;

function repeat(count: number, next: (previous: PermitEntry | undefined) => PermitEntry): PermitEntry[] {
  const entries: PermitEntry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push(next(entries.at(-1)));
  }
  return entries;
}

describe('isDue', () => {
  it('is due when never checked', () => {
    expect(isDue(undefined, NOW)).toBe(true);
  });

  it('is due from the next check time', () => {
    const entry = afterDetection(undefined, UNSUPPORTED, NOW);
    expect(isDue(entry, getDueAt(entry) - 1)).toBe(false);
    expect(isDue(entry, getDueAt(entry))).toBe(true);
  });

  it('is due when checked by another detection version', () => {
    const entry = afterDetection(undefined, UNSUPPORTED, NOW);
    expect(isDue({ ...entry, version: DETECTION_VERSION - 1 }, NOW)).toBe(true);
  });
});

describe('isStale', () => {
  it.each([SUPPORTED, UNSUPPORTED])('is stale when long past due, if $status', detection => {
    const entry = afterDetection(undefined, detection, NOW);
    expect(isStale(entry, getDueAt(entry) + STALE_AFTER - 1)).toBe(false);
    expect(isStale(entry, getDueAt(entry) + STALE_AFTER)).toBe(true);
  });

  it('is stale when the last check is unknown', () => {
    const { lastCheckAt, ...entry } = afterDetection(undefined, SUPPORTED, NOW);
    expect(isStale(entry as PermitEntry, NOW)).toBe(true);
  });
});

describe('afterDetection', () => {
  it('checks a supported token at a fixed interval', () => {
    const entries = repeat(3, previous => afterDetection(previous, SUPPORTED, NOW));
    expect(entries.map(delayOf)).toEqual([SUPPORTED_INTERVAL, SUPPORTED_INTERVAL, SUPPORTED_INTERVAL]);
  });

  it.each([UNSUPPORTED, UNSURE])('doubles the delay each time it is $status, up to the max', detection => {
    const delays = repeat(10, previous => afterDetection(previous, detection, NOW)).map(delayOf);
    const { min, max } = MISS_BACKOFF;
    expect(delays.slice(0, 4)).toEqual([min, min * 2, min * 4, min * 8]);
    expect(delays.at(-1)).toBe(max);
  });

  it('starts the backoff over after being supported', () => {
    const missed = repeat(5, previous => afterDetection(previous, UNSURE, NOW)).at(-1);
    const supported = afterDetection(missed, SUPPORTED, NOW);
    expect(delayOf(afterDetection(supported, UNSURE, NOW))).toBe(MISS_BACKOFF.min);
  });

  it('starts the backoff over when the detection version changes', () => {
    const [missed] = repeat(5, previous => afterDetection(previous, UNSURE, NOW)).slice(-1);
    const old = { ...missed, version: DETECTION_VERSION - 1 };
    expect(delayOf(afterDetection(old, UNSURE, NOW))).toBe(MISS_BACKOFF.min);
  });
});

describe('afterFailure', () => {
  it('keeps the last detection and the miss count', () => {
    const missed = afterDetection(undefined, UNSURE, NOW);
    expect(afterFailure(missed, NOW)).toMatchObject({ detection: UNSURE, misses: 1, failures: 1 });
  });

  it('doubles the delay of each failure in a row, up to the max', () => {
    const delays = repeat(12, previous => afterFailure(previous, NOW)).map(delayOf);
    const { min, max } = FAILURE_BACKOFF;
    expect(delays.slice(0, 3)).toEqual([min, min * 2, min * 4]);
    expect(delays.at(-1)).toBe(max);
  });

  it('backs off a token that fails after the detection version changed', () => {
    const old = { ...afterDetection(undefined, SUPPORTED, NOW), version: DETECTION_VERSION - 1 };
    const failed = afterFailure(old, NOW);
    expect(failed.detection).toEqual(SUPPORTED);
    expect(isDue(failed, NOW)).toBe(false);
  });
});
