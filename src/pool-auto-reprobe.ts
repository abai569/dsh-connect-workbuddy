/**
 * Pure scheduling rules for automatically re-probing transiently excluded
 * accounts in the WorkBuddy pool.
 *
 * The pool already re-admits `unavailable`, `failed`, `rate-limited` and
 * `model-busy` accounts once their cooldown elapses (`exclusionOf` in
 * `src/account-pool.ts`), but it never RE-MEASURES them afterwards: the stored
 * failure stays on disk and the card keeps showing "未知" until the user clicks
 * "测试". That made a single upstream blip look like a stuck account that only
 * a manual test could fix.
 *
 * These rules answer two questions without touching the clock, the network or
 * the filesystem:
 *
 * 1. Which accounts are due for a re-probe now?
 * 2. How long until the next account becomes due?
 *
 * Only transient outcomes are eligible. `out-of-credit`, `credential-rejected`,
 * `account-restricted`, `not-found` and unknown outcomes are deliberately NOT
 * re-probed on a timer: they need a balance change or a user re-auth, and a
 * blind probe would either waste a request or put a refused token back into
 * rotation. `rate-limited` WITH an upstream `retryAtMs` (the 6004 free-quota
 * reset) is eligible only once that stated instant has passed — so 6004 still
 * waits for the upstream's own reset time.
 */

import {
  MODEL_BUSY_COOLDOWN_MS,
  POOL_UNKNOWN_COOLDOWN_MS,
  type WorkBuddyPoolProbe,
} from './account-pool.ts'

/** Transient outcomes that a background probe may confirm or clear. */
export const AUTO_REPROBE_OUTCOMES = [
  'unavailable',
  'failed',
  'rate-limited',
  'model-busy',
] as const

/**
 * Widening backoff for NON-anomaly transient outcomes (`rate-limited` with no
 * upstream reset time, `failed`, `model-busy`). "上游异常" accounts use the
 * separate fixed 2-minute {@link SERVER_ERROR_REPROBE_MS} clock instead, with
 * the 10-minute return-to-pool bench tracked independently. Reset to zero on
 * any `ok` measurement.
 */
export const AUTO_REPROBE_BACKOFF_MS: readonly number[] = [
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  30 * 60_000,
]

/** Idle poll when no account is waiting on a re-probe. Costs no request. */
export const AUTO_REPROBE_IDLE_MS = 5 * 60_000

export type AutoReprobeOutcome = (typeof AUTO_REPROBE_OUTCOMES)[number]

export function isAutoReprobeOutcome(
  outcome: WorkBuddyPoolProbe['outcome'],
): outcome is AutoReprobeOutcome {
  return (AUTO_REPROBE_OUTCOMES as readonly string[]).includes(outcome)
}

/**
 * Earliest instant the pool itself will consider this account eligible again
 * — the same arithmetic as `retryDue` / `cooldownOf` in `account-pool.ts`.
 */
function dueAtMs(probe: WorkBuddyPoolProbe): number {
  const fallback = probe.outcome === 'model-busy'
    ? MODEL_BUSY_COOLDOWN_MS
    : POOL_UNKNOWN_COOLDOWN_MS
  return probe.retryAtMs ?? probe.atMs + fallback
}

function wakeAtMs(
  probe: WorkBuddyPoolProbe,
  attempt: number,
  anomalyReprobeAt?: number,
): number {
  // "上游异常" has its OWN fixed clock: re-probe every 2 minutes after the
  // failure (or after the last failed re-probe), regardless of the 10-minute
  // return-to-pool cooldown and without widening backoff. The 10-minute bench
  // is enforced separately by `serverErrorBench` / `exclusionOf`.
  if (anomalyReprobeAt !== undefined) return anomalyReprobeAt
  const backoff = AUTO_REPROBE_BACKOFF_MS[
    Math.min(Math.max(attempt, 0), AUTO_REPROBE_BACKOFF_MS.length - 1)
  ]!
  // Both clocks must pass: the recorded cooldown (so 6004 waits for resetAt)
  // AND the backoff since the last failed probe (so repeated failures slow down).
  return Math.max(dueAtMs(probe), probe.atMs + backoff)
}

function eligibleEntries(
  probes: Readonly<Record<string, WorkBuddyPoolProbe>>,
  memberAccountIds: readonly string[],
  attempts: Readonly<Record<string, number>>,
  inFlight: ReadonlySet<string>,
  anomalyReprobeAt: Readonly<Record<string, number>> = {},
): Array<[string, WorkBuddyPoolProbe, number]> {
  const members = memberAccountIds.length === 0 ? undefined : new Set(memberAccountIds)
  const entries: Array<[string, WorkBuddyPoolProbe, number]> = []
  for (const [accountId, probe] of Object.entries(probes)) {
    if (!isAutoReprobeOutcome(probe.outcome)) continue
    if (members !== undefined && !members.has(accountId)) continue
    if (inFlight.has(accountId)) continue
    entries.push([accountId, probe, wakeAtMs(
      probe,
      attempts[accountId] ?? 0,
      anomalyReprobeAt[accountId],
    )])
  }
  return entries
}

/** Account IDs whose cooldown and backoff have both elapsed at `nowMs`. */
export function autoReprobeCandidates(
  probes: Readonly<Record<string, WorkBuddyPoolProbe>>,
  memberAccountIds: readonly string[],
  nowMs: number,
  attempts: Readonly<Record<string, number>> = {},
  inFlight: ReadonlySet<string> = new Set<string>(),
  anomalyReprobeAt: Readonly<Record<string, number>> = {},
): string[] {
  return eligibleEntries(probes, memberAccountIds, attempts, inFlight, anomalyReprobeAt)
    .filter(([, , wakeAt]) => nowMs >= wakeAt)
    .map(([accountId]) => accountId)
}

/** Milliseconds until the next account is due, or the idle interval. */
export function autoReprobeDelayMs(
  probes: Readonly<Record<string, WorkBuddyPoolProbe>>,
  memberAccountIds: readonly string[],
  nowMs: number,
  attempts: Readonly<Record<string, number>> = {},
  inFlight: ReadonlySet<string> = new Set<string>(),
  anomalyReprobeAt: Readonly<Record<string, number>> = {},
): number {
  let nearest = Number.POSITIVE_INFINITY
  for (const [, , wakeAt] of eligibleEntries(
    probes, memberAccountIds, attempts, inFlight, anomalyReprobeAt,
  )) {
    const delay = wakeAt - nowMs
    if (delay <= 0) return 0
    if (delay < nearest) nearest = delay
  }
  return Number.isFinite(nearest) ? nearest : AUTO_REPROBE_IDLE_MS
}

const CONCLUSIVE_OUTCOMES: readonly WorkBuddyPoolProbe['outcome'][] = [
  'out-of-credit',
  'credential-rejected',
  'account-restricted',
  'not-found',
]

/**
 * Overlay the in-memory synchronous cooling bench for "上游异常" (HTTP 5xx)
 * failures onto the persisted probe readings.
 *
 * `onAccountFailure` writes the probe file WITHOUT awaiting it, so a burst of
 * parallel requests starting right after one account hit a 5xx could still read
 * the old `ok` measurement and pick that same account again. Updating this
 * map synchronously when the failure is reported makes the very next
 * `localPoolMembers` / `rankPool` / `failoverAccountFor` call see the 10-minute
 * cooldown immediately, before the disk write lands.
 *
 * Conclusive verdicts are never downgraded by a transient 5xx.
 */
export function applyServerErrorBench(
  probes: Readonly<Record<string, WorkBuddyPoolProbe>>,
  bench: Readonly<Record<string, number>>,
  nowMs: number,
): Record<string, WorkBuddyPoolProbe> {
  const merged: Record<string, WorkBuddyPoolProbe> = { ...probes }
  for (const [accountId, until] of Object.entries(bench)) {
    if (until <= nowMs) continue
    const existing = merged[accountId]
    if (existing !== undefined && CONCLUSIVE_OUTCOMES.includes(existing.outcome)) continue
    merged[accountId] = {
      outcome: 'unavailable',
      atMs: nowMs,
      retryAtMs: Math.max(until, existing?.retryAtMs ?? 0),
      // A successful re-probe already proved the account can answer; the
      // remaining bench is the conservative return-to-pool window, not a
      // renewed connectivity fault. Say so on the card.
      ...existing?.outcome === 'ok'
        ? { message: '已复测正常，等待回池冷却' }
        : {},
    }
  }
  return merged
}

/**
 * Whether a live failure is the "上游异常" class that should bench its account
 * for {@link SERVER_ERROR_COOLDOWN_MS} (10 minutes).
 *
 * `failoverReasonText` calls EVERY `kind: 'server'` failure "上游异常" — that
 * includes HTTP 5xx AND genuine `status: 0` transport failures
 * (`transport error: … fetch failed`), not just 5xx. Both must share the same
 * cooling bench or a socket error comes back every 60 seconds looking like the
 * cooldown never worked. Cancelled requests and local identity errors are
 * excluded by the same regex `recordAccountFailure` uses to drop them.
 */
export function isServerAnomalyFailure(failure: {
  status: number
  kind: string
  message: string
}): boolean {
  if (failure.kind !== 'server') return false
  if (failure.status >= 500) return true
  return failure.status === 0 && /transport error:.*fetch failed/iu.test(failure.message)
}
