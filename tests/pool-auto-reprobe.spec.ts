import { describe, expect, it } from 'vitest'
import { exclusionOf, MODEL_BUSY_COOLDOWN_MS, POOL_UNKNOWN_COOLDOWN_MS, SERVER_ERROR_COOLDOWN_MS, SERVER_ERROR_REPROBE_MS, TRANSPORT_COOLDOWN_MS, type WorkBuddyPoolProbe } from '../src/account-pool.ts'
import {
  AUTO_REPROBE_BACKOFF_MS,
  AUTO_REPROBE_IDLE_MS,
  autoReprobeCandidates,
  autoReprobeDelayMs,
  applyServerErrorBench,
  isServerAnomalyFailure,
} from '../src/pool-auto-reprobe.ts'

const NOW = 1_800_000_000_000

function probe(outcome: WorkBuddyPoolProbe['outcome'], options: {
  atMs?: number
  retryAtMs?: number
} = {}): WorkBuddyPoolProbe {
  return {
    outcome,
    atMs: options.atMs ?? NOW - 10_000,
    ...options.retryAtMs === undefined ? {} : { retryAtMs: options.retryAtMs },
  }
}

describe('pool auto re-probe scheduling', () => {
  it('waits for the recorded cooldown on a genuine transport failure', () => {
    const failedAt = NOW - 30_000
    const probes = {
      a: probe('unavailable', { atMs: failedAt, retryAtMs: failedAt + TRANSPORT_COOLDOWN_MS }),
    }
    expect(autoReprobeCandidates(probes, [], NOW)).toEqual([])
    expect(autoReprobeDelayMs(probes, [], NOW)).toBe(TRANSPORT_COOLDOWN_MS - 30_000)
    const dueAt = failedAt + TRANSPORT_COOLDOWN_MS
    expect(autoReprobeCandidates(probes, [], dueAt)).toEqual(['a'])
    expect(autoReprobeDelayMs(probes, [], dueAt)).toBe(0)
    // The pool itself agrees this account is eligible at that instant.
    expect(exclusionOf(probes.a, dueAt)).toBeUndefined()
  })

  it('uses the fallback windows for failures without a stated retry time', () => {
    const atMs = NOW - 10_000
    const probes = {
      a: probe('failed', { atMs }),
      b: probe('unavailable', { atMs }),
      c: probe('model-busy', { atMs }),
    }
    expect(autoReprobeCandidates(probes, [], NOW)).toEqual([])
    expect(autoReprobeDelayMs(probes, [], NOW))
      .toBe(MODEL_BUSY_COOLDOWN_MS - 10_000)

    const afterModelBusy = atMs + MODEL_BUSY_COOLDOWN_MS
    expect(autoReprobeCandidates(probes, [], afterModelBusy)).toEqual(['c'])

    const afterGeneric = atMs + POOL_UNKNOWN_COOLDOWN_MS
    expect(autoReprobeCandidates(probes, [], afterGeneric).sort()).toEqual(['a', 'b', 'c'])
    for (const p of Object.values(probes)) expect(exclusionOf(p, afterGeneric)).toBeUndefined()
  })

  it('lets a 6004 rate limit wait for the upstream reset time', () => {
    const resetAt = NOW + 3 * 60 * 60_000
    const probes = {
      olive: probe('rate-limited', { atMs: NOW - 5_000, retryAtMs: resetAt }),
    }
    expect(autoReprobeCandidates(probes, [], NOW)).toEqual([])
    expect(autoReprobeDelayMs(probes, [], NOW)).toBe(3 * 60 * 60_000)
    expect(autoReprobeCandidates(probes, [], resetAt - 1)).toEqual([])
    expect(autoReprobeCandidates(probes, [], resetAt)).toEqual(['olive'])
  })

  it('never re-probes conclusive or healthy outcomes', () => {
    const old = NOW - 24 * 60 * 60_000
    const probes = {
      ok: probe('ok', { atMs: old }),
      credit: probe('out-of-credit', { atMs: old }),
      rejected: probe('credential-rejected', { atMs: old }),
      restricted: probe('account-restricted', { atMs: old }),
      missing: probe('not-found', { atMs: old }),
    }
    expect(autoReprobeCandidates(probes, [], NOW)).toEqual([])
    expect(autoReprobeDelayMs(probes, [], NOW)).toBe(AUTO_REPROBE_IDLE_MS)
  })

  it('widens backoff after repeated failed re-probes', () => {
    const atMs = NOW - 30_000
    const probes = { a: probe('unavailable', { atMs, retryAtMs: atMs + 60_000 }) }
    expect(autoReprobeDelayMs(probes, [], NOW)).toBe(30_000)
    expect(autoReprobeCandidates(probes, [], NOW, { a: 1 })).toEqual([])
    expect(autoReprobeDelayMs(probes, [], NOW, { a: 1 })).toBe(AUTO_REPROBE_BACKOFF_MS[1]! - 30_000)
    expect(autoReprobeCandidates(probes, [], atMs + AUTO_REPROBE_BACKOFF_MS[1]!, { a: 1 }))
      .toEqual(['a'])
    // After a successful measurement the caller clears the attempt counter.
    expect(autoReprobeDelayMs(probes, [], atMs + 60_000, {})).toBe(0)
  })

  it('honours pool membership and in-flight exclusions', () => {
    const atMs = NOW - 10_000
    const probes = {
      a: probe('failed', { atMs, retryAtMs: atMs + 60_000 }),
      b: probe('failed', { atMs, retryAtMs: atMs + 60_000 }),
    }
    const due = atMs + 60_000
    expect(autoReprobeCandidates(probes, ['a'], due)).toEqual(['a'])
    expect(autoReprobeCandidates(probes, ['a', 'b'], due, {}, new Set(['a']))).toEqual(['b'])
    expect(autoReprobeDelayMs(probes, ['a', 'b'], due, {}, new Set(['a', 'b'])))
      .toBe(AUTO_REPROBE_IDLE_MS)
  })

  it('gives a 10-minute cooldown to upstream server errors before auto re-probing', () => {
    // `cooldownOf` stamps this explicit 10-minute retryAtMs for HTTP 5xx.
    const probes = { a: probe('unavailable', { atMs: NOW, retryAtMs: NOW + SERVER_ERROR_COOLDOWN_MS }) }
    expect(exclusionOf(probes.a, NOW + SERVER_ERROR_COOLDOWN_MS - 1)).toBe('unavailable')
    expect(exclusionOf(probes.a, NOW + SERVER_ERROR_COOLDOWN_MS)).toBeUndefined()
    expect(autoReprobeDelayMs(probes, [], NOW)).toBe(SERVER_ERROR_COOLDOWN_MS)
    expect(autoReprobeCandidates(probes, [], NOW + SERVER_ERROR_COOLDOWN_MS - 1)).toEqual([])
    expect(autoReprobeCandidates(probes, [], NOW + SERVER_ERROR_COOLDOWN_MS)).toEqual(['a'])
  })

  it('uses the independent 2-minute anomaly clock for re-probes, no widening backoff', () => {
    const probes = { a: probe('unavailable', { atMs: NOW, retryAtMs: NOW + SERVER_ERROR_COOLDOWN_MS }) }
    for (const attempt of [0, 1, 2, 5, 99]) {
      expect(autoReprobeCandidates(probes, [], NOW + SERVER_ERROR_REPROBE_MS - 1, { a: attempt }, undefined, {
        a: NOW + SERVER_ERROR_REPROBE_MS,
      })).toEqual([])
      expect(autoReprobeDelayMs(probes, [], NOW, { a: attempt }, undefined, {
        a: NOW + SERVER_ERROR_REPROBE_MS,
      })).toBe(SERVER_ERROR_REPROBE_MS)
      expect(autoReprobeCandidates(probes, [], NOW + SERVER_ERROR_REPROBE_MS, { a: attempt }, undefined, {
        a: NOW + SERVER_ERROR_REPROBE_MS,
      })).toEqual(['a'])
    }
    // The 10-minute pool bench is still enforced independently.
    expect(exclusionOf(probes.a, NOW + SERVER_ERROR_REPROBE_MS)).toBe('unavailable')
    expect(exclusionOf(probes.a, NOW + SERVER_ERROR_COOLDOWN_MS)).toBeUndefined()
  })

  it('marks a healthy account as waiting for its restarted return-to-pool clock', () => {
    const ok = probe('ok', { atMs: NOW })
    const merged = applyServerErrorBench({ a: ok }, { a: NOW + SERVER_ERROR_COOLDOWN_MS }, NOW)
    expect(exclusionOf(merged['a'], NOW)).toBe('unavailable')
    expect(merged['a']?.message).toContain('已复测正常')
    expect(exclusionOf(merged['a'], NOW + SERVER_ERROR_COOLDOWN_MS)).toBeUndefined()
    expect(autoReprobeCandidates(merged, [], NOW)).toEqual([])
  })

  it('overlays the synchronous 5xx bench before the disk write lands', () => {
    const bench = { a: NOW + SERVER_ERROR_COOLDOWN_MS, expired: NOW - 1 }
    const stored = {
      a: probe('ok', { atMs: NOW - 5_000 }),
      expired: probe('ok', { atMs: NOW - 5_000 }),
      credit: probe('out-of-credit', { atMs: NOW - 5_000 }),
    }
    const merged = applyServerErrorBench(stored, bench, NOW)
    expect(merged['a']?.outcome).toBe('unavailable')
    expect(merged['a']?.retryAtMs).toBe(NOW + SERVER_ERROR_COOLDOWN_MS)
    expect(merged.expired).toEqual(stored.expired)
    expect(merged.credit).toEqual(stored.credit)
    expect(exclusionOf(merged['a'], NOW)).toBe('unavailable')
    expect(exclusionOf(merged['a'], NOW + SERVER_ERROR_COOLDOWN_MS)).toBeUndefined()
    expect(autoReprobeDelayMs(merged, [], NOW)).toBe(SERVER_ERROR_COOLDOWN_MS)
  })

  it('treats genuine status-0 fetch failures as the same 上游异常 class', () => {
    expect(isServerAnomalyFailure({ status: 502, kind: 'server', message: 'bad gateway' })).toBe(true)
    expect(isServerAnomalyFailure({ status: 0, kind: 'server', message: 'transport error: TypeError: fetch failed [UND_ERR_SOCKET]' })).toBe(true)
    expect(isServerAnomalyFailure({ status: 0, kind: 'server', message: 'cancelled before send' })).toBe(false)
    expect(isServerAnomalyFailure({ status: 0, kind: 'server', message: 'transport error: no response within 30000ms' })).toBe(false)
    expect(isServerAnomalyFailure({ status: 429, kind: 'soft_rate', message: '6004' })).toBe(false)
  })
})
