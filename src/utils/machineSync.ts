export type MachineSyncStep = 'getting_washed' | 'getting_dried';

export const MACHINE_CYCLE_MINUTES: Record<MachineSyncStep, number> = {
  getting_washed: 36,
  getting_dried: 40,
};

export const MACHINE_MIN_UNLOAD_MINUTES = 30;
export const WASHER_DETERGENT_MINUTE = 3;
export const WASHER_SOFTENER_MINUTE = 21;
export const LATE_START_FINE_AMOUNT = 50;

export interface LateStartSyncRecord {
  remainingMin: number;
  backdatedMin: number;
  cycleDurationMin: number;
  tappedAt: unknown;
  displayPhotoUrl: string;
  fineAmount: number;
  fineAppliedTo?: string;
  fineAppliedToName?: string;
}

export interface ComputeSyncedStartParams {
  step: MachineSyncStep;
  remainingMin: number;
  nowMs?: number;
  assignedAtMs?: number | null;
}

export interface ComputeSyncedStartResult {
  ok: true;
  effectiveStartedAtMs: number;
  backdatedMin: number;
  remainingMin: number;
  cycleDurationMin: number;
  wasClampedToAssignedAt: boolean;
}

export interface ComputeSyncedStartError {
  ok: false;
  error: string;
}

export function isMachineSyncStep(step: string | null | undefined): step is MachineSyncStep {
  return step === 'getting_washed' || step === 'getting_dried';
}

export function getQuickRemainingOptions(step: MachineSyncStep): number[] {
  return step === 'getting_washed'
    ? [30, 25, 20, 15, 10, 5]
    : [35, 30, 25, 20, 15, 10];
}

export function computeSyncedStartTime(
  params: ComputeSyncedStartParams
): ComputeSyncedStartResult | ComputeSyncedStartError {
  const cycleDurationMin = MACHINE_CYCLE_MINUTES[params.step];
  if (!cycleDurationMin) {
    return { ok: false, error: 'Unsupported machine step' };
  }

  const rawRemaining = Number(params.remainingMin);
  if (!Number.isFinite(rawRemaining)) {
    return { ok: false, error: 'Enter a valid number of remaining minutes' };
  }

  const remainingMin = Math.round(rawRemaining);
  if (remainingMin < 1 || remainingMin >= cycleDurationMin) {
    return {
      ok: false,
      error: `Remaining minutes must be between 1 and ${cycleDurationMin - 1}`,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const elapsedMin = cycleDurationMin - remainingMin;
  let effectiveStartedAtMs = nowMs - elapsedMin * 60_000;
  let wasClampedToAssignedAt = false;

  if (
    typeof params.assignedAtMs === 'number' &&
    Number.isFinite(params.assignedAtMs) &&
    params.assignedAtMs > 0 &&
    params.assignedAtMs <= nowMs &&
    effectiveStartedAtMs < params.assignedAtMs
  ) {
    effectiveStartedAtMs = params.assignedAtMs;
    wasClampedToAssignedAt = true;
  }

  const backdatedMin = Math.max(1, Math.round((nowMs - effectiveStartedAtMs) / 60_000));

  return {
    ok: true,
    effectiveStartedAtMs,
    backdatedMin,
    remainingMin,
    cycleDurationMin,
    wasClampedToAssignedAt,
  };
}

export function formatLateSyncBadge(sync: LateStartSyncRecord | null | undefined): string | null {
  if (!sync) return null;
  const mins = typeof sync.backdatedMin === 'number' && sync.backdatedMin > 0 ? sync.backdatedMin : null;
  const fine = typeof sync.fineAmount === 'number' && sync.fineAmount > 0 ? sync.fineAmount : LATE_START_FINE_AMOUNT;
  if (mins !== null) {
    return `Late Sync (-${mins}m · ₹${fine})`;
  }
  return `Late Sync (₹${fine})`;
}
