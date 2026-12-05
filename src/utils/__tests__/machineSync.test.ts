import { describe, it, expect } from 'vitest';
import {
  computeSyncedStartTime,
  formatLateSyncBadge,
  getQuickRemainingOptions,
  isMachineSyncStep,
  LATE_START_FINE_AMOUNT,
  MACHINE_CYCLE_MINUTES,
} from '../machineSync';

describe('machineSync', () => {
  const NOW = 1_700_000_000_000;

  it('identifies valid machine sync steps', () => {
    expect(isMachineSyncStep('getting_washed')).toBe(true);
    expect(isMachineSyncStep('getting_dried')).toBe(true);
    expect(isMachineSyncStep('getting_ironed')).toBe(false);
    expect(isMachineSyncStep('tagging')).toBe(false);
    expect(isMachineSyncStep(null)).toBe(false);
  });

  it('computes effective startedAt for washing (36m cycle) with 20m remaining', () => {
    const res = computeSyncedStartTime({
      step: 'getting_washed',
      remainingMin: 20,
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.cycleDurationMin).toBe(36);
    expect(res.remainingMin).toBe(20);
    expect(res.backdatedMin).toBe(16);
    expect(res.effectiveStartedAtMs).toBe(NOW - 16 * 60_000);
    expect(res.wasClampedToAssignedAt).toBe(false);
  });

  it('computes effective startedAt for drying (40m cycle) with 15m remaining', () => {
    const res = computeSyncedStartTime({
      step: 'getting_dried',
      remainingMin: 15,
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.cycleDurationMin).toBe(40);
    expect(res.backdatedMin).toBe(25);
    expect(res.effectiveStartedAtMs).toBe(NOW - 25 * 60_000);
    expect(res.wasClampedToAssignedAt).toBe(false);
  });

  it('clamps effectiveStartedAt to assignedAtMs so helper cannot backdate before assignment', () => {
    const assignedAtMs = NOW - 8 * 60_000; // assigned only 8m ago
    const res = computeSyncedStartTime({
      step: 'getting_washed',
      remainingMin: 10, // would imply 26m ago
      nowMs: NOW,
      assignedAtMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.effectiveStartedAtMs).toBe(assignedAtMs);
    expect(res.backdatedMin).toBe(8);
    expect(res.wasClampedToAssignedAt).toBe(true);
  });

  it('rejects out-of-range or invalid remaining minutes', () => {
    expect(computeSyncedStartTime({ step: 'getting_washed', remainingMin: 0, nowMs: NOW }).ok).toBe(false);
    expect(computeSyncedStartTime({ step: 'getting_washed', remainingMin: 36, nowMs: NOW }).ok).toBe(false);
    expect(computeSyncedStartTime({ step: 'getting_dried', remainingMin: 40, nowMs: NOW }).ok).toBe(false);
    expect(computeSyncedStartTime({ step: 'getting_dried', remainingMin: -5, nowMs: NOW }).ok).toBe(false);
    expect(computeSyncedStartTime({ step: 'getting_washed', remainingMin: Number.NaN, nowMs: NOW }).ok).toBe(false);
  });

  it('provides valid quick remaining pills within cycle bounds', () => {
    for (const step of ['getting_washed', 'getting_dried'] as const) {
      const opts = getQuickRemainingOptions(step);
      expect(opts.length).toBeGreaterThan(0);
      for (const m of opts) {
        expect(m).toBeGreaterThanOrEqual(1);
        expect(m).toBeLessThan(MACHINE_CYCLE_MINUTES[step]);
      }
    }
  });

  it('formats late sync badge with backdated minutes and fine amount', () => {
    expect(
      formatLateSyncBadge({
        remainingMin: 20,
        backdatedMin: 16,
        cycleDurationMin: 36,
        tappedAt: NOW,
        displayPhotoUrl: 'https://example.com/photo.jpg',
        fineAmount: LATE_START_FINE_AMOUNT,
      })
    ).toBe('Late Sync (-16m · ₹50)');

    expect(formatLateSyncBadge(null)).toBeNull();
  });
});
