import { create } from 'zustand';
import { Platform, Vibration } from 'react-native';
import {
  db,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
  functions,
  httpsCallable,
} from '../config/firebase';
import {
  parseOpsProcess,
  OpsProcess,
  myInProgress,
  GarmentLabel,
  currentStep,
  StageRecord,
} from '../utils/opsProcess';
import { sortSplitProcesses } from '../utils/multiLoad';
import { scheduleStageNudgeTimer, cancelStageNudgeTimer } from '../utils/systemNotifications';
import { STAGE_NUDGE_RULES, toMillis } from '../utils/stageNudges';
import {
  computeSyncedStartTime,
  isMachineSyncStep,
  LATE_START_FINE_AMOUNT,
  LateStartSyncRecord,
} from '../utils/machineSync';
import {
  OptimisticProcessPatch,
  DEFAULT_OPTIMISTIC_TTL_MS,
  applyProcessOverlays,
  reconcileProcessOverlays,
  isIdempotentOpsError,
  createClaimOverlay,
  createAcceptStepOverlay,
  createStartStepOverlay,
  createCompleteStepOverlay,
  createMarkChemicalAddedOverlay,
  createSubmitTaggingOverlay,
  createCompletePackagingOverlay,
} from '../utils/optimisticOverlay';

export interface StartStepSyncOptions {
  remainingMinutes: number;
  displayPhotoUrl: string;
  detergentAlreadyAdded?: boolean;
}

export type OpsProcessingResult =
  | { ok: true; currentIndex?: number; status?: string; step?: string; count?: number; labels?: GarmentLabel[]; seq?: number; registered?: number }
  | { ok: false; error: string };

export interface ScanAllResult {
  registered: number;
  failed: number;
  error?: string;
}

export type SupervisorActionResult =
  | { ok: true; status?: string }
  | { ok: false; error: string };

export interface ActionErrorInfo {
  processId: string;
  message: string;
  at: number;
}

interface OpsProcessState {
  processes: OpsProcess[];
  processById: Record<string, OpsProcess>;
  completedProcessesByOrderId: Record<string, OpsProcess[]>;
  myProcesses: OpsProcess[];
  isLoading: boolean;
  error: string | null;
  lastActionError: ActionErrorInfo | null;
  clearActionError: () => void;
  initialize: (uid: string, force?: boolean) => void;
  fetchProcessesForOrder: (orderId: string, force?: boolean) => Promise<OpsProcess[]>;
  claim: (orderId: string, tokenNumber?: string, userId?: string, vendorId?: string, helperId?: string) => Promise<OpsProcessingResult>;
  acceptStep: (orderId: string, processId?: string, userId?: string, vendorId?: string) => Promise<OpsProcessingResult>;
  startStep: (orderId: string, processId?: string, syncOptions?: StartStepSyncOptions) => Promise<OpsProcessingResult>;
  completeStep: (orderId: string, processId?: string) => Promise<OpsProcessingResult>;
  completePackaging: (orderId: string, qualityMedia?: any, processId?: string, bundles?: number) => Promise<OpsProcessingResult>;
  printLabels: (orderId: string, garmentCount: number, processId?: string) => Promise<OpsProcessingResult>;
  printBundleLabels: (orderId: string, count: number, processId?: string) => Promise<OpsProcessingResult>;
  scanGarment: (orderId: string, qr: string, processId?: string) => Promise<OpsProcessingResult>;
  scanGarmentsBatch: (processId: string, qrs: string[], orderId?: string) => Promise<OpsProcessingResult>;
  tagAllGarments: (orderId: string, processId?: string) => Promise<OpsProcessingResult>;
  unregisterGarment: (orderId: string, seq: number, processId?: string) => Promise<OpsProcessingResult>;
  submitTagging: (orderId: string, processId?: string) => Promise<OpsProcessingResult>;
  reportDamage: (processId: string, photos: string[], videos: string[], note?: string) => Promise<void>;
  markChemicalAdded: (orderId: string, processId: string, chemical: 'detergent' | 'softener') => Promise<OpsProcessingResult>;
  pickupDelivery: (orderId: string) => Promise<OpsProcessingResult>;
  // Simulation-only: registers all of an order's labels in one call (or batch).
  scanAllGarments: (orderId: string, processId?: string) => Promise<ScanAllResult>;

  // Supervisor overrides
  cancelOrder: (orderId: string, userId: string, reason: string, note?: string) => Promise<SupervisorActionResult>;
  reschedulePickup: (orderId: string, userId: string, date: string, time: string) => Promise<SupervisorActionResult>;
  scheduleDelivery: (orderId: string, userId: string, date: string, time: string) => Promise<SupervisorActionResult>;
  verifyDeliveryOTP: (orderId: string, userId: string, otp: string, proofUrl?: string, allowUnpaidDelivery?: boolean) => Promise<SupervisorActionResult>;
  assignTaskToRider: (orderId: string, userId: string, riderId: string, isDelivery: boolean) => Promise<SupervisorActionResult>;
  unassignPickup: (orderId: string, userId: string) => Promise<SupervisorActionResult>;
  unassignDelivery: (orderId: string, userId: string, options?: { resetSlot?: boolean; reason?: string; note?: string }) => Promise<SupervisorActionResult>;
  assignStepToHelper: (orderId: string, processId: string, userId: string, helperId: string) => Promise<SupervisorActionResult>;
  unassignStep: (orderId: string, processId: string, userId: string, clearStartedAt?: boolean) => Promise<SupervisorActionResult>;
  markOutForDelivery: (orderId: string, userId: string) => Promise<SupervisorActionResult>;
  drainWaitingOpsQueues: (stage?: string, force?: boolean) => Promise<SupervisorActionResult>;
  snoozeNudge: (orderId: string, step: 'getting_washed' | 'getting_dried' | 'tagging' | 'packaging', phase: 'accepted' | 'started' | 'hands_on', processId?: string) => Promise<OpsProcessingResult>;
  reset: () => void;
}

let unsub: (() => void) | null = null;
let activeUid: string | null = null;
let opCounter = 0;
const rawProcessMap = new Map<string, OpsProcess>();
let pendingOverlays: Record<string, OptimisticProcessPatch> = {};
const overlayTimers = new Map<string, ReturnType<typeof setTimeout>>();
const scheduledHandsOnTimers = new Set<string>();
const inFlightOrderProcessFetches = new Map<string, Promise<OpsProcess[]>>();

const HANDS_ON_NUDGE_DELAY_SECONDS = 10 * 60; // 10 minutes initial reminder for tagging/packaging

function nextOpId(prefix: string): string {
  opCounter += 1;
  return `${prefix}_${Date.now()}_${opCounter}`;
}

function triggerTapHaptic() {
  if (Platform.OS === 'android') {
    try {
      Vibration.vibrate(15);
    } catch {
      // non-fatal
    }
  }
}

function clearOverlayTimer(processId: string) {
  const t = overlayTimers.get(processId);
  if (t) {
    clearTimeout(t);
    overlayTimers.delete(processId);
  }
}

function clearAllOverlayTimers() {
  for (const t of overlayTimers.values()) {
    clearTimeout(t);
  }
  overlayTimers.clear();
}

function scheduleHandsOnStageReminder(
  orderId: string,
  processId: string,
  step: 'tagging' | 'packaging',
  stageData?: StageRecord
) {
  const rule = STAGE_NUDGE_RULES[`${step}_hands_on`] || STAGE_NUDGE_RULES[`${step}_accepted`] || STAGE_NUDGE_RULES[`${step}_started`];
  const initialDelayMs = rule ? rule.initialDelayMs : HANDS_ON_NUDGE_DELAY_SECONDS * 1000;
  const assignedOrAcceptedMs = toMillis(stageData?.assignedAt || stageData?.acceptedAt);
  const elapsedMs = assignedOrAcceptedMs > 0 ? Math.max(0, Date.now() - assignedOrAcceptedMs) : 0;
  const remainingSeconds = Math.ceil((initialDelayMs - elapsedMs) / 1000);
  // If already past the initial 10m window, do NOT fire a 10-second OS alarm spam timer —
  // StageNudgeModal + backend FCM already handle overdue reminders cleanly.
  if (remainingSeconds < 30) return;
  const delaySeconds = remainingSeconds;
  const title = rule?.title || (step === 'tagging' ? 'Tagging Reminder' : 'Packaging Reminder');
  const message =
    rule?.message ||
    (step === 'tagging'
      ? 'It has been 10+ minutes since this order was assigned for tagging. Please finish tagging and submit.'
      : 'It has been 10+ minutes since this order was assigned for packaging. Please finish packaging and complete.');

  scheduleStageNudgeTimer({
    orderId,
    processId,
    step: step as any,
    phase: 'hands_on',
    delaySeconds,
    title,
    message,
  });
}

const callOps = () =>
  httpsCallable<
    {
      orderId: string;
      processId?: string;
      action: string;
      garmentCount?: number;
      qr?: string;
      qrs?: string[];
      seq?: number;
      qualityMedia?: any;
      bundles?: number;
      count?: number;
      garments?: any;
      userId?: string;
      vendorId?: string;
      tokenNumber?: string;
      lateStartSync?: StartStepSyncOptions;
    },
    OpsProcessingResult
  >(functions, 'opsProcessingAsia');

const getProcessId = (orderId: string): string => {
  const state = useOpsProcessStore.getState();
  if (state.processById[orderId]) return orderId;
  return state.processes.find((pr: OpsProcess) => pr.orderId === orderId)?.id || orderId;
};

const callSupervisor = () =>
  httpsCallable<
    {
      action: string;
      orderId?: string;
      processId?: string;
      userId: string;
      vendorId?: string;
      reason?: string;
      note?: string;
      date?: string;
      time?: string;
      otp?: string;
      riderId?: string;
      helperId?: string;
      isDelivery?: boolean;
      proofUrl?: string;
      clearStartedAt?: boolean;
      allowUnpaidDelivery?: boolean;
      resetSlot?: boolean;
      stage?: string;
      force?: boolean;
    },
    SupervisorActionResult
  >(functions, 'supervisorActionsAsia');

export const useOpsProcessStore = create<OpsProcessState>((set, get) => {
  const publishMergedState = (extra?: Partial<OpsProcessState>) => {
    const uid = activeUid || '';
    const { processes, processById } = applyProcessOverlays(rawProcessMap, pendingOverlays);
    const myProcesses = uid ? processes.filter((p) => myInProgress(p, uid)) : [];
    set({
      processes,
      processById,
      myProcesses,
      ...(extra || {}),
    });
    return { processes, processById, myProcesses };
  };

  const applyOverlay = (overlay: OptimisticProcessPatch) => {
    triggerTapHaptic();
    clearOverlayTimer(overlay.processId);
    pendingOverlays = {
      ...pendingOverlays,
      [overlay.processId]: overlay,
    };

    const ttlMs = Math.max(1000, overlay.expiresAtMs - Date.now() + 250);
    const timer = setTimeout(() => {
      overlayTimers.delete(overlay.processId);
      if (pendingOverlays[overlay.processId]?.opId === overlay.opId) {
        const next = { ...pendingOverlays };
        delete next[overlay.processId];
        pendingOverlays = next;
        publishMergedState();
      }
    }, ttlMs);
    overlayTimers.set(overlay.processId, timer);

    publishMergedState({ lastActionError: null });
  };

  const rollbackOverlay = (processId: string, opId: string, errorMessage?: string) => {
    if (isIdempotentOpsError(errorMessage)) {
      return;
    }
    const existing = pendingOverlays[processId];
    const shouldRemove = Boolean(existing && existing.opId === opId);
    if (shouldRemove) {
      clearOverlayTimer(processId);
      const next = { ...pendingOverlays };
      delete next[processId];
      pendingOverlays = next;
    }
    const actionError = errorMessage
      ? { processId, message: errorMessage, at: Date.now() }
      : get().lastActionError;
    if (shouldRemove) {
      publishMergedState({ lastActionError: actionError });
    } else if (errorMessage) {
      set({ lastActionError: actionError });
    }
  };

  return {
    processes: [],
    processById: {},
    completedProcessesByOrderId: {},
    myProcesses: [],
    isLoading: false,
    error: null,
    lastActionError: null,

    clearActionError: () => set({ lastActionError: null }),

    fetchProcessesForOrder: async (orderId, force) => {
      const cleanId = typeof orderId === 'string' ? orderId.trim() : '';
      if (!cleanId) return [];

      const cached = get().completedProcessesByOrderId[cleanId];
      if (!force && cached !== undefined) {
        return cached;
      }

      const existingPromise = inFlightOrderProcessFetches.get(cleanId);
      if (!force && existingPromise) {
        return existingPromise;
      }

      const fetchPromise = (async (): Promise<OpsProcess[]> => {
        try {
          const procCol = collection(db, 'ops_process');
          const [parentSnapRes, orderSnapRes, directDocRes] = await Promise.allSettled([
            getDocs(query(procCol, where('parentOrderId', '==', cleanId))),
            getDocs(query(procCol, where('orderId', '==', cleanId))),
            getDoc(doc(db, 'ops_process', cleanId)),
          ]);

          const deduped = new Map<string, OpsProcess>();
          const ingestQuerySnap = (snap: any) => {
            if (!snap) return;
            if (typeof snap.forEach === 'function') {
              snap.forEach((d: any) => {
                const data = typeof d.data === 'function' ? d.data() : d.data;
                if (data) deduped.set(d.id, parseOpsProcess(d.id, data));
              });
            } else if (Array.isArray(snap.docs)) {
              for (const d of snap.docs) {
                const data = typeof d.data === 'function' ? d.data() : d.data;
                if (data) deduped.set(d.id, parseOpsProcess(d.id, data));
              }
            }
          };

          if (parentSnapRes.status === 'fulfilled') ingestQuerySnap(parentSnapRes.value);
          if (orderSnapRes.status === 'fulfilled') ingestQuerySnap(orderSnapRes.value);
          if (directDocRes.status === 'fulfilled') {
            const d: any = directDocRes.value;
            const exists = typeof d?.exists === 'function' ? d.exists() : Boolean(d?.exists);
            if (exists) {
              const data = typeof d.data === 'function' ? d.data() : d.data;
              if (data) deduped.set(d.id || cleanId, parseOpsProcess(d.id || cleanId, data));
            }
          }

          const sorted = sortSplitProcesses(Array.from(deduped.values()));
          set((state) => ({
            completedProcessesByOrderId: {
              ...state.completedProcessesByOrderId,
              [cleanId]: sorted,
            },
          }));
          return sorted;
        } catch (err) {
          console.warn('[opsProcessStore] fetchProcessesForOrder failed:', cleanId, err);
          return get().completedProcessesByOrderId[cleanId] || [];
        } finally {
          inFlightOrderProcessFetches.delete(cleanId);
        }
      })();

      inFlightOrderProcessFetches.set(cleanId, fetchPromise);
      return fetchPromise;
    },

    initialize: (uid, force) => {
      if (unsub && activeUid === uid && !force) return;
      unsub?.();
      activeUid = uid;
      rawProcessMap.clear();
      clearAllOverlayTimers();
      pendingOverlays = {};
      set({ isLoading: true, error: null });

      // Scope strictly to active (non-done) processes; single-field != requires no composite index.
      const q = query(collection(db, 'ops_process'), where('status', '!=', 'done'));

      let isFirstSnapshot = true;
      const currentUnsub = onSnapshot(
        q,
        (snap) => {
          if (unsub !== currentUnsub) return;
          let changed = false;

          if (typeof snap.docChanges === 'function') {
            const changes = snap.docChanges();
            for (const change of changes) {
              const d = change.doc;
              if (change.type === 'removed') {
                if (rawProcessMap.delete(d.id)) {
                  changed = true;
                }
              } else {
                rawProcessMap.set(d.id, parseOpsProcess(d.id, d.data()));
                changed = true;
              }
            }
          } else {
            rawProcessMap.clear();
            snap.forEach((d) => rawProcessMap.set(d.id, parseOpsProcess(d.id, d.data())));
            changed = true;
          }

          const { nextOverlays, removedIds } = reconcileProcessOverlays(rawProcessMap, pendingOverlays);
          if (removedIds.length > 0) {
            for (const id of removedIds) {
              clearOverlayTimer(id);
            }
            pendingOverlays = nextOverlays;
            changed = true;
          }

          if (!changed && !isFirstSnapshot) return;
          isFirstSnapshot = false;

          const { myProcesses: myList } = publishMergedState({ isLoading: false });

          // Schedule 10m initial OS reminders for tagging / packaging tasks assigned to this helper,
          // and cancel any previously scheduled reminders once no longer active for this helper.
          const activeKeys = new Set<string>();
          for (const p of myList) {
            const cur = currentStep(p);
            if (cur === 'tagging' || cur === 'packaging') {
              const st = p.stages?.[cur];
              if (st && st.assignee === uid && !st.completedAt) {
                const key = `${p.id}::${cur}`;
                activeKeys.add(key);
                if (!scheduledHandsOnTimers.has(key)) {
                  scheduledHandsOnTimers.add(key);
                  scheduleHandsOnStageReminder(p.orderId, p.id, cur, st);
                }
              }
            }
          }
          for (const key of Array.from(scheduledHandsOnTimers)) {
            if (!activeKeys.has(key)) {
              scheduledHandsOnTimers.delete(key);
              const [procId, step] = key.split('::');
              if (procId && step) {
                cancelStageNudgeTimer(procId, step);
              }
            }
          }
        },
        (err) => {
          if (unsub !== currentUnsub) return;
          set({ error: String(err), isLoading: false });
        }
      );
      unsub = currentUnsub;
    },

    claim: async (orderId, tokenNumber, userId, vendorId, helperId) => {
      const targetProcessId = getProcessId(orderId);
      const opId = nextOpId('claim');
      const uid = helperId || activeUid || '';

      if (uid) {
        applyOverlay(
          createClaimOverlay({
            opId,
            orderId,
            processId: targetProcessId,
            uid,
            tokenNumber,
            userId,
            vendorId,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({ orderId, action: 'claim', tokenNumber, userId, vendorId, helperId } as any);
        if (!res.data?.ok) {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'claim_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || String(e);
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    acceptStep: async (orderId, processId, userId, vendorId) => {
      const targetProcessId = processId || getProcessId(orderId);
      const existingProc = get().processById[targetProcessId];
      const opId = nextOpId('acceptStep');
      const uid = activeUid || '';

      if (existingProc && uid) {
        applyOverlay(
          createAcceptStepOverlay({
            opId,
            process: existingProc,
            uid,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({ orderId, processId: targetProcessId, action: 'acceptStep', userId, vendorId } as any);
        if (res.data?.ok) {
          const proc = get().processById[targetProcessId] || existingProc;
          const cur = proc ? currentStep(proc) : null;
          if (cur === 'getting_washed' || cur === 'getting_dried') {
            const rule = STAGE_NUDGE_RULES[`${cur}_accepted`];
            if (rule) {
              scheduleStageNudgeTimer({
                orderId,
                processId: targetProcessId || orderId,
                step: cur,
                phase: 'accepted',
                delaySeconds: Math.floor(rule.initialDelayMs / 1000),
                title: rule.title,
                message: rule.message,
              });
            }
          } else if (cur === 'tagging' || cur === 'packaging') {
            const key = `${targetProcessId || orderId}::${cur}`;
            scheduledHandsOnTimers.add(key);
            scheduleHandsOnStageReminder(orderId, targetProcessId || orderId, cur, proc?.stages?.[cur]);
          }
        } else {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'accept_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || String(e);
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    startStep: async (orderId, processId, syncOptions) => {
      const cleanOrderId = orderId.includes('__') ? orderId.split('__')[0] : orderId;
      const targetProcessId = processId || getProcessId(orderId) || cleanOrderId;
      const existingProc = get().processById[targetProcessId];
      const opId = nextOpId('startStep');
      const nowMs = Date.now();

      let optimisticStartedAtMs: number | undefined;
      let optimisticLateSync: LateStartSyncRecord | undefined;
      let optimisticDetergentAtMs: number | undefined;

      if (existingProc) {
        const cur = currentStep(existingProc);
        if (syncOptions && isMachineSyncStep(cur)) {
          const prevStage = existingProc.stages?.[cur];
          const rawAssigned = prevStage?.assignedAt as any;
          const assignedAtMs = rawAssigned
            ? (typeof rawAssigned.toMillis === 'function'
                ? rawAssigned.toMillis()
                : typeof rawAssigned.seconds === 'number'
                  ? rawAssigned.seconds * 1000
                  : typeof rawAssigned === 'number'
                    ? rawAssigned
                    : null)
            : null;
          const computed = computeSyncedStartTime({
            step: cur,
            remainingMin: syncOptions.remainingMinutes,
            nowMs,
            assignedAtMs,
          });
          if (computed.ok) {
            optimisticStartedAtMs = computed.effectiveStartedAtMs;
            optimisticLateSync = {
              remainingMin: computed.remainingMin,
              backdatedMin: computed.backdatedMin,
              cycleDurationMin: computed.cycleDurationMin,
              tappedAt: nowMs,
              displayPhotoUrl: syncOptions.displayPhotoUrl,
              fineAmount: LATE_START_FINE_AMOUNT,
              fineAppliedTo: prevStage?.assignee || activeUid || undefined,
              fineAppliedToName: prevStage?.assigneeName || undefined,
            };
            if (cur === 'getting_washed' && syncOptions.detergentAlreadyAdded) {
              optimisticDetergentAtMs = Math.min(nowMs, computed.effectiveStartedAtMs + 3 * 60_000);
            }
          }
        }

        applyOverlay(
          createStartStepOverlay({
            opId,
            process: existingProc,
            uid: activeUid || undefined,
            nowMs,
            startedAtMs: optimisticStartedAtMs,
            lateStartSync: optimisticLateSync,
            detergentAddedAtMs: optimisticDetergentAtMs,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({
          orderId: cleanOrderId,
          processId: targetProcessId,
          action: 'startStep',
          ...(syncOptions
            ? {
                lateStartSync: {
                  remainingMinutes: syncOptions.remainingMinutes,
                  displayPhotoUrl: syncOptions.displayPhotoUrl,
                  detergentAlreadyAdded: Boolean(syncOptions.detergentAlreadyAdded),
                },
              }
            : {}),
        });
        if (res.data?.ok) {
          const proc = get().processById[targetProcessId] || existingProc;
          const cur = proc ? currentStep(proc) : null;
          if (cur === 'getting_washed' || cur === 'getting_dried') {
            cancelStageNudgeTimer(targetProcessId || cleanOrderId, cur);
            const rule = STAGE_NUDGE_RULES[`${cur}_started`];
            if (rule) {
              const delaySeconds = syncOptions
                ? Math.max(60, Math.round(syncOptions.remainingMinutes * 60))
                : Math.floor(rule.initialDelayMs / 1000);
              scheduleStageNudgeTimer({
                orderId: cleanOrderId,
                processId: targetProcessId || cleanOrderId,
                step: cur,
                phase: 'started',
                delaySeconds,
                title: rule.title,
                message: rule.message,
              });
            }
          }
        } else {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'start_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || 'request_failed';
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    completeStep: async (orderId, processId) => {
      const cleanOrderId = orderId.includes('__') ? orderId.split('__')[0] : orderId;
      const targetProcessId = processId || getProcessId(orderId) || cleanOrderId;
      const existingProc = get().processById[targetProcessId];
      const opId = nextOpId('completeStep');

      if (existingProc) {
        applyOverlay(
          createCompleteStepOverlay({
            opId,
            process: existingProc,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({ orderId: cleanOrderId, processId: targetProcessId, action: 'completeStep' });
        if (res.data?.ok) {
          cancelStageNudgeTimer(targetProcessId || cleanOrderId);
        } else {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'complete_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || 'request_failed';
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    completePackaging: async (orderId, qualityMedia = {}, processId, bundles) => {
      const cleanOrderId = orderId.includes('__') ? orderId.split('__')[0] : orderId;
      const targetProcessId = processId || getProcessId(orderId) || cleanOrderId;
      const existingProc = get().processById[targetProcessId];
      const resolvedBundles =
        typeof bundles === 'number'
          ? bundles
          : typeof qualityMedia?.bundles === 'number'
            ? qualityMedia.bundles
            : undefined;
      const opId = nextOpId('completePackaging');

      if (existingProc) {
        applyOverlay(
          createCompletePackagingOverlay({
            opId,
            process: existingProc,
            qualityMedia,
            bundles: resolvedBundles,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({
          orderId: cleanOrderId,
          processId: targetProcessId,
          action: 'completePackaging',
          qualityMedia,
          ...(resolvedBundles !== undefined ? { bundles: resolvedBundles } : {}),
        });
        if (res.data?.ok) {
          scheduledHandsOnTimers.delete(`${targetProcessId}::packaging`);
          cancelStageNudgeTimer(targetProcessId, 'packaging');
        } else {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'complete_packaging_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || 'request_failed';
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    snoozeNudge: async (orderId, step, phase, processId) => {
      try {
        const cleanOrderId = orderId.includes('__') ? orderId.split('__')[0] : orderId;
        const targetProcessId = processId || getProcessId(orderId) || cleanOrderId;
        // Immediately cancel any imminent local OS timer before the server round-trip completes
        cancelStageNudgeTimer(targetProcessId || cleanOrderId, step);
        const res = await callOps()({
          orderId: cleanOrderId,
          processId: targetProcessId,
          action: 'snoozeNudge',
          step,
          phase,
        } as any);
        if (res.data?.ok) {
          const rule = STAGE_NUDGE_RULES[`${step}_${phase}`];
          if (rule) {
            scheduleStageNudgeTimer({
              orderId: cleanOrderId,
              processId: targetProcessId || cleanOrderId,
              step: step as any,
              phase,
              delaySeconds: Math.floor(rule.repeatIntervalMs / 1000),
              title: rule.title,
              message: rule.message,
            });
          }
        }
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    printLabels: async (orderId, garmentCount, processId) => {
      try {
        const res = await callOps()({ orderId, processId: processId || getProcessId(orderId), action: 'printLabels', garmentCount });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    printBundleLabels: async (orderId, count, processId) => {
      try {
        const res = await callOps()({ orderId, processId: processId || getProcessId(orderId), action: 'printBundleLabels', count } as any);
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    scanGarment: async (orderId, qr, processId) => {
      try {
        const res = await callOps()({ orderId, processId: processId || getProcessId(orderId), action: 'scanGarment', qr });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    scanGarmentsBatch: async (processId, qrs, orderId) => {
      try {
        const proc = get().processById[processId];
        const resolvedOrderId =
          orderId ||
          proc?.orderId ||
          (processId.includes('__') ? processId.split('__')[0] : processId);
        const res = await callOps()({
          orderId: resolvedOrderId,
          processId,
          action: 'scanGarmentsBatch',
          qrs,
        });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    tagAllGarments: async (orderId, processId) => {
      try {
        const res = await callOps()({ orderId, processId: processId || getProcessId(orderId), action: 'tagAllGarments' });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    unregisterGarment: async (orderId, seq, processId) => {
      try {
        const res = await callOps()({ orderId, processId: processId || getProcessId(orderId), action: 'unregisterGarment', seq });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    submitTagging: async (orderId, processId) => {
      const targetProcessId = processId || getProcessId(orderId);
      const existingProc = get().processById[targetProcessId];
      const opId = nextOpId('submitTagging');

      if (existingProc) {
        applyOverlay(
          createSubmitTaggingOverlay({
            opId,
            process: existingProc,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({ orderId, processId: targetProcessId, action: 'submitTagging' });
        if (res.data?.ok) {
          scheduledHandsOnTimers.delete(`${targetProcessId}::tagging`);
          cancelStageNudgeTimer(targetProcessId, 'tagging');
        } else {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'submit_tagging_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || 'request_failed';
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    reportDamage: async (processId, photos, videos, note) => {
      const proc = get().processById[processId] || get().processes.find((p: OpsProcess) => p.id === processId);
      const orderId = proc?.orderId || (processId.includes('__') ? processId.split('__')[0] : processId);
      const res = await callOps()({
        orderId,
        processId,
        action: 'reportDamage',
        photos,
        videos,
        note,
      } as any);
      if (!res.data?.ok) {
        throw new Error((res.data as any)?.error || 'damage_report_failed');
      }
    },

    markOutForDelivery: async (orderId, userId) => {
      try {
        const res = await callSupervisor()({ action: 'markOutForDelivery', orderId, userId });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    markChemicalAdded: async (orderId, processId, chemical) => {
      const targetProcessId = processId || getProcessId(orderId);
      const existingProc = get().processById[targetProcessId];
      const opId = nextOpId(`chemical_${chemical}`);

      if (existingProc) {
        applyOverlay(
          createMarkChemicalAddedOverlay({
            opId,
            process: existingProc,
            chemical,
            ttlMs: DEFAULT_OPTIMISTIC_TTL_MS,
          })
        );
      }

      try {
        const res = await callOps()({ orderId, processId: targetProcessId, action: 'markChemicalAdded', chemical } as any);
        if (!res.data?.ok) {
          rollbackOverlay(targetProcessId, opId, res.data?.error || 'mark_chemical_failed');
        }
        return res.data;
      } catch (e: any) {
        const msg = e?.message || 'request_failed';
        rollbackOverlay(targetProcessId, opId, msg);
        return { ok: false, error: msg };
      }
    },

    pickupDelivery: async (orderId) => {
      try {
        const res = await callOps()({ orderId, action: 'pickupDelivery' });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    scanAllGarments: async (orderId, processId) => {
      const targetProcessId = processId || getProcessId(orderId);
      const p = get().processById[targetProcessId] || get().processes.find((pr: OpsProcess) => pr.id === targetProcessId);
      const labels = p?.garments?.labels;
      if (!labels || labels.length === 0) {
        return { registered: 0, failed: 0, error: 'no_labels_printed' };
      }
      // Prefer single batch callable for instant performance
      const qrs = labels.map((l) => l.qr);
      const batchRes = await get().scanGarmentsBatch(targetProcessId, qrs, orderId);
      if (batchRes.ok) {
        return { registered: batchRes.registered ?? qrs.length, failed: 0 };
      }
      // Safe fallback to sequential scanning if backend rejects batch action
      let registered = 0;
      let failed = 0;
      for (const label of labels) {
        const res = await callOps()({ orderId, processId: targetProcessId, action: 'scanGarment', qr: label.qr });
        if (res.data.ok) registered += 1;
        else failed += 1;
      }
      return { registered, failed };
    },

    cancelOrder: async (orderId, userId, reason, note) => {
      try {
        const res = await callSupervisor()({ action: 'cancelOrder', orderId, userId, reason, note });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    reschedulePickup: async (orderId, userId, date, time) => {
      try {
        const res = await callSupervisor()({ action: 'reschedulePickup', orderId, userId, date, time });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    scheduleDelivery: async (orderId, userId, date, time) => {
      try {
        const res = await callSupervisor()({ action: 'scheduleDelivery', orderId, userId, date, time });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    verifyDeliveryOTP: async (orderId, userId, otp, proofUrl, allowUnpaidDelivery) => {
      try {
        const res = await callSupervisor()({ action: 'verifyDeliveryOTP', orderId, userId, otp, proofUrl, allowUnpaidDelivery });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    assignTaskToRider: async (orderId, userId, riderId, isDelivery) => {
      try {
        const res = await callSupervisor()({ action: 'assignTaskToRider', orderId, userId, riderId, isDelivery });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    unassignPickup: async (orderId, userId) => {
      try {
        const res = await callSupervisor()({ action: 'unassignPickup', orderId, userId });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    unassignDelivery: async (orderId, userId, options) => {
      try {
        const res = await callSupervisor()({
          action: 'unassignDelivery',
          orderId,
          userId,
          resetSlot: options?.resetSlot,
          reason: options?.reason,
          note: options?.note,
        });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    assignStepToHelper: async (orderId, processId, userId, helperId) => {
      try {
        const res = await callSupervisor()({ action: 'assignStepToHelper', orderId, processId, userId, helperId });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    unassignStep: async (orderId, processId, userId, clearStartedAt) => {
      try {
        const res = await callSupervisor()({ action: 'unassignStep', orderId, processId, userId, clearStartedAt: !!clearStartedAt });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    drainWaitingOpsQueues: async (stage, force) => {
      try {
        const res = await callSupervisor()({ action: 'drainWaitingOpsQueues', userId: '', stage, force: !!force });
        return res.data;
      } catch (e: any) {
        return { ok: false, error: e?.message || 'request_failed' };
      }
    },

    reset: () => {
      unsub?.();
      unsub = null;
      activeUid = null;
      rawProcessMap.clear();
      clearAllOverlayTimers();
      pendingOverlays = {};
      scheduledHandsOnTimers.clear();
      inFlightOrderProcessFetches.clear();
      set({
        processes: [],
        processById: {},
        completedProcessesByOrderId: {},
        myProcesses: [],
        isLoading: false,
        error: null,
        lastActionError: null,
      });
    },
  };
});
