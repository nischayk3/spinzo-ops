import type { LateStartSyncRecord } from './machineSync';

export interface StageRecord {
  assignee?: string;
  assigneeName?: string;
  startedAt?: unknown;
  completedAt?: unknown;
  durationMs?: number;
  assignedBy?: string;   // supervisor uid when the stage was pushed to a helper
  assignedAt?: unknown;
  acceptedAt?: unknown;  // helper acknowledged (popup Accept or pressed Start)
  detergentAddedAt?: unknown;
  softenerAddedAt?: unknown;
  acceptToCompleteMin?: number;
  startToCompleteMin?: number;
  machineName?: string;
  queuedAt?: unknown;
  nudge?: any;
  lateStartSync?: LateStartSyncRecord;
  qualityProof?: {
    photos?: string[];
    videoUrl?: string | null;
    bundles?: number;
    [key: string]: any;
  };
}
export interface GarmentLabel { seq: number; qr: string; }
export interface GarmentRegistration { seq: number; qr?: string; scannedAt?: unknown; scannedBy?: string; }
export interface GarmentsRecord {
  count?: number;
  labelsPrintedAt?: unknown;
  labels?: GarmentLabel[];
  registered?: GarmentRegistration[];
  submittedAt?: unknown;
}
export interface OpsProcess {
  id: string;
  orderId: string;
  parentOrderId?: string;
  serviceType?: string;
  serviceLabel?: string;
  userId?: string;
  vendorId?: string;
  steps: string[];
  currentIndex: number;
  status: string;
  stages: Record<string, StageRecord>;
  garments: GarmentsRecord;
  claimedAt?: unknown;
  tokenNumber?: string;
  siblingCount?: number;
  isPushedToMe?: boolean;
  loadIndex?: number;
  loadCount?: number;
}

const LABELS: Record<string, string> = {
  tagging: 'Tagging',
  prestain: 'Pre-stain',
  getting_washed: 'Washing',
  getting_dried: 'Drying',
  getting_folded: 'Folding',
  getting_ironed: 'Ironing',
  iron_ready: 'Ready for iron',
  packaging: 'Packaging',
  done: 'Done',
};

export function stepLabel(step: string): string {
  return LABELS[step] || step;
}

const stepTimeRecord = (v: unknown): StageRecord => {
  if (v && typeof v === 'object') return v as StageRecord;
  return {};
};

export function parseOpsProcess(id: string, snapData: Record<string, any> | null | undefined): OpsProcess {
  const d = snapData ?? {};

  // Stages: prefer the new per-stage shape, fall back to legacy stepTimes, then to a plain assignee.
  let stages: Record<string, StageRecord> = {};
  if (d.stages && typeof d.stages === 'object') {
    stages = d.stages;
  } else if (d.stepTimes && typeof d.stepTimes === 'object') {
    stages = Object.fromEntries(
      Object.entries(d.stepTimes).map(([step, rec]) => [step, { assignee: d.assignee ?? undefined, ...stepTimeRecord(rec) }])
    );
  }
  if (d.assignee && Array.isArray(d.steps) && d.steps.includes('tagging') && !stages.tagging) {
    stages = { ...stages, tagging: { assignee: d.assignee } };
  }

  return {
    id,
    orderId: d.orderId ?? id,
    parentOrderId: d.parentOrderId ?? undefined,
    userId: d.userId ?? undefined,
    vendorId: d.vendorId ?? undefined,
    steps: Array.isArray(d.steps) ? d.steps : [],
    currentIndex: d.currentIndex ?? 0,
    status: d.status ?? 'tagging',
    stages,
    garments: d.garments ?? { labels: [], registered: [] },
    claimedAt: d.claimedAt ?? undefined,
    tokenNumber: d.tokenNumber ?? undefined,
    serviceType: d.serviceType ?? undefined,
    serviceLabel: d.serviceLabel ?? undefined,
    siblingCount: d.siblingCount ?? undefined,
    loadIndex: d.loadIndex ?? undefined,
    loadCount: d.loadCount ?? undefined,
  };
}

export function currentStep(p: OpsProcess): string | null {
  return p.steps[p.currentIndex] ?? null;
}

export function isDone(p: OpsProcess): boolean {
  return p.status === 'done';
}

export function stage(p: OpsProcess, step: string): StageRecord | undefined {
  return p.stages[step];
}

// A stage is in the queue when it is the current step and not completed.
export function stepQueue(p: OpsProcess, step: string): boolean {
  return currentStep(p) === step && !isDone(p) && !stage(p, step)?.completedAt;
}

export function myInProgress(p: OpsProcess, uid: string): boolean {
  const cur = currentStep(p);
  if (!cur || isDone(p)) return false;
  const s = stage(p, cur);
  return !!s?.assignee && s.assignee === uid && !s.completedAt;
}

// Wash/dry run unattended once started — the helper is free while the machine runs.
export function isMachineStep(step: string | null | undefined): boolean {
  return step === 'getting_washed' || step === 'getting_dried';
}

/**
 * The helper's hands are on this stage: accepted but not started yet (e.g. loading
 * the machine), or a started hands-on step (tagging, ironing, packaging…).
 * A started machine step does NOT count — the machine is doing the work.
 */
export function holdsBusyStage(p: OpsProcess, uid: string): boolean {
  if (!myInProgress(p, uid)) return false;
  const cur = currentStep(p)!;
  const s = p.stages[cur];
  if (s?.assignedBy && !s?.acceptedAt) return false;
  return !s?.startedAt || !isMachineStep(cur);
}

export function isHelperBusy(processes: OpsProcess[], uid: string): boolean {
  return processes.some(p => holdsBusyStage(p, uid));
}

/** Helper has accepted a washer/dryer stage but hasn't pressed Start yet (actively loading). */
export function isActivelyLoadingMachine(processes: OpsProcess[], uid: string): boolean {
  return processes.some(p => {
    if (!myInProgress(p, uid)) return false;
    const cur = currentStep(p);
    if (!isMachineStep(cur)) return false;
    const s = p.stages[cur!];
    return !s?.startedAt;
  });
}

/**
 * Helper is actively engaged in a dedicated hands-on task: tagging, ironing, or packaging.
 * In this state, hands-on capacity is strictly 1 order, and in-app reminder popups
 * must NEVER interrupt the helper while working on garments.
 */
export function isHelperDoingHandsOn(processes: OpsProcess[], uid: string): boolean {
  return processes.some(p => {
    if (!myInProgress(p, uid)) return false;
    const cur = currentStep(p);
    if (!cur) return false;
    const s = p.stages[cur];
    if (s?.completedAt) return false;
    return cur === 'tagging' || cur === 'getting_ironed' || cur === 'packaging';
  });
}

export function currentStepLabel(p: Pick<OpsProcess, 'steps' | 'currentIndex' | 'status'>): string {
  const step = p.steps[p.currentIndex];
  return step ? stepLabel(step) : stepLabel(p.status);
}
