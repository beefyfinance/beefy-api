import { DETECTION_VERSION } from './detect.ts';
import type { PermitDetection, PermitEntry } from './types.ts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** how often a working permit is checked again, as its domain can change */
export const SUPPORTED_INTERVAL = DAY;
export const MISS_BACKOFF = { min: DAY, max: 32 * DAY };
export const FAILURE_BACKOFF = { min: 10 * MINUTE, max: DAY };
/** how long after it was due that an entry is removed from the cache */
export const STALE_AFTER = DAY;

function backoff({ min, max }: { min: number; max: number }, count: number): number {
  return Math.min(min * 2 ** (count - 1), max);
}

/** Counts start over when the detection version changes */
function getCounts(previous: PermitEntry | undefined): Pick<PermitEntry, 'misses' | 'failures'> {
  return previous?.version === DETECTION_VERSION ? previous : { misses: 0, failures: 0 };
}

function getDelay({ misses, failures }: PermitEntry): number {
  if (failures > 0) return backoff(FAILURE_BACKOFF, failures);
  if (misses > 0) return backoff(MISS_BACKOFF, misses);
  return SUPPORTED_INTERVAL;
}

/** When to check again */
export function getDueAt(entry: PermitEntry): number {
  return entry.lastCheckAt + getDelay(entry);
}

export function isDue(entry: PermitEntry | undefined, now: number): boolean {
  return !entry || entry.version !== DETECTION_VERSION || getDueAt(entry) <= now;
}

/** Listed tokens are checked soon after they are due, so this is no longer listed */
export function isStale(entry: PermitEntry, now: number): boolean {
  return !(getDueAt(entry) + STALE_AFTER > now);
}

export function afterDetection(
  previous: PermitEntry | undefined,
  detection: PermitDetection,
  now: number
): PermitEntry {
  const misses = detection.status === 'supported' ? 0 : getCounts(previous).misses + 1;
  return { version: DETECTION_VERSION, detection, misses, failures: 0, lastCheckAt: now };
}

/** Keeps the previous detection, as a check that did not complete says nothing about the token */
export function afterFailure(previous: PermitEntry | undefined, now: number): PermitEntry {
  const { misses, failures } = getCounts(previous);
  return {
    version: DETECTION_VERSION,
    detection: previous?.detection,
    misses,
    failures: failures + 1,
    lastCheckAt: now,
  };
}
