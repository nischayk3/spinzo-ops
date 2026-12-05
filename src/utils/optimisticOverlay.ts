import { OpsProcess, currentStep, isMachineStep } from './opsProcess';
import type { LateStartSyncRecord } from './machineSync';

export type OptimisticActionType =
  | 'claim'
  | 'acceptStep'
  | 'startStep'
  | 'completeStep'
  | 'markChemicalAdded'
  | 'submitTagging'
  | 'completePackaging';

export interface OptimisticProcessPatch {
  opId: string;
  processId: string;
  action: OptimisticActionType;
  createdAtMs: number;
  expiresAtMs: number;
  /**
   * Optional synthetic base used when no server OpsProcess exists yet (e.g. optimistic `claim`).
   */
  syntheticBase?: OpsProcess;
  patch: (base: OpsProcess) => OpsProcess;
  isReconciled: (serverDoc: OpsProcess | undefined) => boolean;
}

export const DEFAULT_OPTIMISTIC_TTL_MS = 15_000;

const IDEMPOTENT_ERROR_TOKENS = [
  'already_started',
  'already_completed',
  'already_claimed',
  'already_accepted',
  'already_added',
  'already_submitted',
  'already_done',
  'already_packaged',
  'already started',
  'already completed',
  'already claimed',
  'already accepted',
];

/**
 * Classify server callable errors that mean the desired state transition has
 * already occurred on the backend (safe to ignore instead of showing a scary rollback error).
 */
export function isIdempotentOpsError(error?: string | null): boolean {
  if (!error) return false;
  const norm = String(error).toLowerCase();
  return IDEMPOTENT_ERROR_TOKENS.some((tok) => norm.includes(tok));
}

export function createClaimOverlay(params: {
  opId: string;
  orderId: string;
  processId?: string;
  uid: string;
  userName?: string;
  tokenNumber?: string;
  userId?: string;
  vendorId?: string;
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const processId = params.processId || params.orderId;

  const syntheticBase: OpsProcess = {
    id: processId,
    orderId: params.orderId,
    userId: params.userId,
    vendorId: params.vendorId,
    tokenNumber: params.tokenNumber,
    steps: ['tagging'],
    currentIndex: 0,
    status: 'tagging',
    claimedAt: nowMs,
    stages: {
      tagging: {
        assignee: params.uid,
        ...(params.userName ? { assigneeName: params.userName } : {}),
        acceptedAt: nowMs,
        startedAt: nowMs,
      },
    },
    garments: { labels: [], registered: [] },
  };

  return {
    opId: params.opId,
    processId,
    action: 'claim',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    syntheticBase,
    patch: (base) => {
      const prevStage = base.stages?.tagging || {};
      return {
        ...base,
        claimedAt: base.claimedAt ?? nowMs,
        isPushedToMe: false,
        stages: {
          ...base.stages,
          tagging: {
            ...prevStage,
            assignee: prevStage.assignee || params.uid,
            ...(params.userName && !prevStage.assigneeName ? { assigneeName: params.userName } : {}),
            acceptedAt: prevStage.acceptedAt ?? nowMs,
            startedAt: prevStage.startedAt ?? nowMs,
          },
        },
      };
    },
    isReconciled: (serverDoc) =>
      Boolean(
        serverDoc &&
          (serverDoc.stages?.tagging?.assignee ||
            serverDoc.currentIndex > 0 ||
            serverDoc.status === 'done')
      ),
  };
}

export function createAcceptStepOverlay(params: {
  opId: string;
  process: OpsProcess;
  uid: string;
  userName?: string;
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const step = currentStep(params.process) || params.process.status;

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'acceptStep',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const targetStep = currentStep(base) || step;
      const prevStage = base.stages?.[targetStep] || {};
      return {
        ...base,
        isPushedToMe: false,
        stages: {
          ...base.stages,
          [targetStep]: {
            ...prevStage,
            assignee: params.uid,
            ...(params.userName ? { assigneeName: params.userName } : {}),
            acceptedAt: prevStage.acceptedAt ?? nowMs,
            ...(isMachineStep(targetStep) ? {} : { startedAt: prevStage.startedAt ?? nowMs }),
          },
        },
      };
    },
    isReconciled: (serverDoc) => {
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      if (currentStep(serverDoc) !== step) return true;
      const s = serverDoc.stages?.[step];
      if (!s) return false;
      if (s.completedAt || s.acceptedAt) return true;
      // Self-claimed / non-pushed stage where assignee is now set on server
      if (s.assignee === params.uid && !s.assignedBy) return true;
      return false;
    },
  };
}

export function createStartStepOverlay(params: {
  opId: string;
  process: OpsProcess;
  uid?: string;
  userName?: string;
  nowMs?: number;
  startedAtMs?: number;
  lateStartSync?: LateStartSyncRecord;
  detergentAddedAtMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const effectiveStartedAtMs = params.startedAtMs ?? nowMs;
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const step = currentStep(params.process) || params.process.status;

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'startStep',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const targetStep = currentStep(base) || step;
      const prevStage = base.stages?.[targetStep] || {};
      return {
        ...base,
        isPushedToMe: false,
        stages: {
          ...base.stages,
          [targetStep]: {
            ...prevStage,
            ...(params.uid && !prevStage.assignee ? { assignee: params.uid } : {}),
            ...(params.userName && !prevStage.assigneeName ? { assigneeName: params.userName } : {}),
            acceptedAt: prevStage.acceptedAt ?? nowMs,
            startedAt: prevStage.startedAt ?? effectiveStartedAtMs,
            ...(params.lateStartSync ? { lateStartSync: params.lateStartSync } : {}),
            ...(params.detergentAddedAtMs && !prevStage.detergentAddedAt
              ? { detergentAddedAt: params.detergentAddedAtMs }
              : {}),
          },
        },
      };
    },
    isReconciled: (serverDoc) => {
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      if (currentStep(serverDoc) !== step) return true;
      const s = serverDoc.stages?.[step];
      return Boolean(s?.startedAt || s?.completedAt);
    },
  };
}

export function createCompleteStepOverlay(params: {
  opId: string;
  process: OpsProcess;
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const prevIndex = params.process.currentIndex;
  const step = currentStep(params.process) || params.process.status;

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'completeStep',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const targetStep = currentStep(base) || step;
      const prevStage = base.stages?.[targetStep] || {};
      const nextIndex = base.currentIndex + 1;
      const nextStatus = base.steps[nextIndex] ?? 'done';
      return {
        ...base,
        currentIndex: nextIndex,
        status: nextStatus,
        isPushedToMe: false,
        stages: {
          ...base.stages,
          [targetStep]: {
            ...prevStage,
            completedAt: prevStage.completedAt ?? nowMs,
          },
        },
      };
    },
    isReconciled: (serverDoc) => {
      // Removed from `where('status', '!=', 'done')` snapshot means process reached `done`.
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      if (serverDoc.currentIndex > prevIndex) return true;
      return Boolean(serverDoc.stages?.[step]?.completedAt);
    },
  };
}

export function createMarkChemicalAddedOverlay(params: {
  opId: string;
  process: OpsProcess;
  chemical: 'detergent' | 'softener';
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const field = params.chemical === 'detergent' ? 'detergentAddedAt' : 'softenerAddedAt';

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'markChemicalAdded',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const prevStage = base.stages?.getting_washed || {};
      return {
        ...base,
        stages: {
          ...base.stages,
          getting_washed: {
            ...prevStage,
            [field]: prevStage[field] ?? nowMs,
          },
        },
      };
    },
    isReconciled: (serverDoc) => {
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      if (currentStep(serverDoc) !== 'getting_washed') return true;
      return Boolean(serverDoc.stages?.getting_washed?.[field]);
    },
  };
}

export function createSubmitTaggingOverlay(params: {
  opId: string;
  process: OpsProcess;
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;
  const prevIndex = params.process.currentIndex;

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'submitTagging',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const prevStage = base.stages?.tagging || {};
      const nextIndex = base.currentIndex + 1;
      const nextStatus = base.steps[nextIndex] ?? (base.steps.length > 1 ? 'done' : 'getting_washed');
      return {
        ...base,
        currentIndex: nextIndex,
        status: nextStatus,
        isPushedToMe: false,
        stages: {
          ...base.stages,
          tagging: {
            ...prevStage,
            completedAt: prevStage.completedAt ?? nowMs,
          },
        },
        garments: {
          ...base.garments,
          submittedAt: base.garments?.submittedAt ?? nowMs,
        },
      };
    },
    isReconciled: (serverDoc) => {
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      if (serverDoc.currentIndex > prevIndex) return true;
      if (serverDoc.stages?.tagging?.completedAt) return true;
      if (serverDoc.garments?.submittedAt) return true;
      return false;
    },
  };
}

export function createCompletePackagingOverlay(params: {
  opId: string;
  process: OpsProcess;
  qualityMedia?: Record<string, any>;
  bundles?: number;
  nowMs?: number;
  ttlMs?: number;
}): OptimisticProcessPatch {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_OPTIMISTIC_TTL_MS;

  return {
    opId: params.opId,
    processId: params.process.id,
    action: 'completePackaging',
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    patch: (base) => {
      const prevStage = base.stages?.packaging || {};
      const mergedProof = {
        ...(prevStage.qualityProof || {}),
        ...(params.qualityMedia || {}),
        ...(typeof params.bundles === 'number' ? { bundles: params.bundles } : {}),
      };
      return {
        ...base,
        currentIndex: base.steps.length,
        status: 'done',
        isPushedToMe: false,
        stages: {
          ...base.stages,
          packaging: {
            ...prevStage,
            completedAt: prevStage.completedAt ?? nowMs,
            qualityProof: mergedProof,
          },
        },
      };
    },
    isReconciled: (serverDoc) => {
      // Removed from `where('status', '!=', 'done')` snapshot means packaging completed.
      if (!serverDoc) return true;
      if (serverDoc.status === 'done') return true;
      return Boolean(serverDoc.stages?.packaging?.completedAt);
    },
  };
}

/**
 * Reconcile pending overlays against the latest authoritative Firestore process map.
 * Removes any overlay that has been confirmed by server state or whose safety TTL expired.
 */
export function reconcileProcessOverlays(
  rawMap: Map<string, OpsProcess>,
  overlays: Record<string, OptimisticProcessPatch>,
  nowMs: number = Date.now()
): { nextOverlays: Record<string, OptimisticProcessPatch>; removedIds: string[] } {
  const keys = Object.keys(overlays);
  if (keys.length === 0) {
    return { nextOverlays: overlays, removedIds: [] };
  }

  let changed = false;
  const nextOverlays: Record<string, OptimisticProcessPatch> = {};
  const removedIds: string[] = [];

  for (const processId of keys) {
    const overlay = overlays[processId];
    if (!overlay) continue;
    const expired = nowMs >= overlay.expiresAtMs;
    const serverDoc = rawMap.get(processId);
    if (expired || overlay.isReconciled(serverDoc)) {
      removedIds.push(processId);
      changed = true;
    } else {
      nextOverlays[processId] = overlay;
    }
  }

  return changed ? { nextOverlays, removedIds } : { nextOverlays: overlays, removedIds: [] };
}

/**
 * Apply active non-expired optimistic overlays on top of the immutable server process map,
 * returning both the array and O(1) lookup dictionary.
 */
export function applyProcessOverlays(
  rawMap: Map<string, OpsProcess>,
  overlays: Record<string, OptimisticProcessPatch>,
  nowMs: number = Date.now()
): { processes: OpsProcess[]; processById: Record<string, OpsProcess> } {
  const processes: OpsProcess[] = [];
  const processById: Record<string, OpsProcess> = {};

  for (const [id, rawProc] of rawMap.entries()) {
    const overlay = overlays[id];
    const effective =
      overlay && nowMs < overlay.expiresAtMs
        ? overlay.patch(rawProc)
        : rawProc;
    processes.push(effective);
    processById[id] = effective;
  }

  // Include synthetic overlays (e.g. brand-new `claim` before server doc arrives)
  for (const [id, overlay] of Object.entries(overlays)) {
    if (!overlay || processById[id]) continue;
    if (nowMs >= overlay.expiresAtMs) continue;
    if (overlay.syntheticBase) {
      const effective = overlay.patch(overlay.syntheticBase);
      processes.push(effective);
      processById[id] = effective;
    }
  }

  return { processes, processById };
}
