import { OpsProcess, currentStep, isDone, holdsBusyStage, isMachineStep } from './opsProcess';
import { StoreResources } from '../store/storeResourcesStore';
import type { HelperAssignmentRules, HelperStageKey, HelperStageRuleMap } from '../store/helperRulesStore';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ActiveHelperTask {
  orderId: string;
  step: string;
}

// ─── Staff Specialty Routing Phones & Roles ───────────────────────────────────

export const SAMSUL_PHONE = '+916369768237';
export const ABDUR_PHONE = '+917559105832';
export const ABDUL_PHONE = '+916900311761';
export const TAHIRUL_PHONE = '+919707275674';

export const IRONING_PRIORITY_PHONES = [SAMSUL_PHONE, ABDUR_PHONE];

export function normalizePhone(raw?: string | null): string {
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return raw.trim();
}

const NORM_SAMSUL = normalizePhone(SAMSUL_PHONE);
const NORM_ABDUR = normalizePhone(ABDUR_PHONE);
const NORM_ABDUL = normalizePhone(ABDUL_PHONE);
const NORM_TAHIRUL = normalizePhone(TAHIRUL_PHONE);
const IRONING_PRIORITY_NORM_SET = new Set(IRONING_PRIORITY_PHONES.map((p) => normalizePhone(p)));

export function isIroningEligiblePhone(phone?: string | null): boolean {
  if (!phone) return false;
  return IRONING_PRIORITY_NORM_SET.has(normalizePhone(phone));
}

const RULE_STAGES = new Set<HelperStageKey>([
  'tagging',
  'getting_washed',
  'getting_dried',
  'getting_ironed',
  'packaging',
]);

export function DEFAULT_HELPER_STAGE_RULES(phone?: string | null): HelperStageRuleMap {
  return {
    tagging: true,
    getting_washed: true,
    getting_dried: true,
    getting_ironed: isIroningEligiblePhone(phone),
    packaging: true,
  };
}

export function isHelperAllowedForStage(
  phone: string | null | undefined,
  stage: string,
  rules?: HelperAssignmentRules | null
): boolean {
  if (!RULE_STAGES.has(stage as HelperStageKey)) return true;

  const norm = normalizePhone(phone);
  if (rules && norm) {
    const digits10 = norm.replace(/\D/g, '').slice(-10);
    const ruleMap = rules[norm] || (digits10 ? rules[digits10] : undefined) || (phone ? rules[phone] : undefined);
    if (ruleMap && typeof ruleMap[stage as HelperStageKey] === 'boolean') {
      return ruleMap[stage as HelperStageKey];
    }
  }

  return stage === 'getting_ironed' ? isIroningEligiblePhone(phone) : true;
}

// ─── Machine Capacity & Stage Buffers ──────────────────────────────────────────

/** Count how many processes globally are actively running a given step type. */
export function countRunningMachines(processes: OpsProcess[], stepType: string): number {
  let count = 0;
  for (let i = 0; i < processes.length; i++) {
    const p = processes[i];
    const cur = currentStep(p);
    if (cur !== stepType) continue;
    const stage = p.stages[cur];
    if (stage?.startedAt && !stage?.completedAt) count += 1;
  }
  return count;
}

/** Count total pending orders for a stage (waiting or running, not completed). */
export function countPendingStageOrders(processes: OpsProcess[], stepType: string): number {
  let count = 0;
  for (let i = 0; i < processes.length; i++) {
    const p = processes[i];
    const cur = currentStep(p);
    if (cur !== stepType) continue;
    const stage = p.stages[cur];
    if (!stage?.completedAt) count += 1;
  }
  return count;
}

function checkCapacityFromCounts(
  step: string,
  runningCounts: Record<string, number>,
  pendingCounts: Record<string, number>,
  resources: StoreResources
): boolean {
  switch (step) {
    case 'getting_washed': {
      const running = runningCounts.getting_washed || 0;
      if (running >= resources.washers) return true;
      const pending = pendingCounts.getting_washed || 0;
      return pending >= resources.washers * 2;
    }
    case 'getting_dried': {
      return (runningCounts.getting_dried || 0) >= resources.dryers;
    }
    case 'getting_ironed': {
      const running = runningCounts.getting_ironed || 0;
      if (running >= resources.ironingStations) return true;
      const pending = pendingCounts.getting_ironed || 0;
      return pending >= resources.ironingStations * 2;
    }
    default:
      return false; // tagging, packaging, prestain don't need machine buffers
  }
}

/** Check if the required machine/resource or buffer for a step is at capacity. */
export function isMachineOrBufferAtCapacity(
  processes: OpsProcess[],
  step: string,
  resources: StoreResources
): boolean {
  switch (step) {
    case 'getting_washed': {
      const running = countRunningMachines(processes, 'getting_washed');
      if (running >= resources.washers) return true;
      const pending = countPendingStageOrders(processes, 'getting_washed');
      return pending >= resources.washers * 2;
    }
    case 'getting_dried': {
      return countRunningMachines(processes, 'getting_dried') >= resources.dryers;
    }
    case 'getting_ironed': {
      const running = countRunningMachines(processes, 'getting_ironed');
      if (running >= resources.ironingStations) return true;
      const pending = countPendingStageOrders(processes, 'getting_ironed');
      return pending >= resources.ironingStations * 2;
    }
    default:
      return false;
  }
}

// ─── Task Priority (Machines first: washer and dryer must never sit empty) ─────

const STEP_PRIORITY: Record<string, number> = {
  getting_dried: 1,    // Machine priority: Load available dryer immediately
  getting_washed: 2,   // Machine priority: Load available washer immediately
  packaging: 3,        // Ready for packaging
  getting_ironed: 4,   // Bottleneck iron station
  prestain: 5,
  tagging: 6,          // New incoming work
};

function getStepPriority(step: string | null): number {
  return step ? (STEP_PRIORITY[step] ?? 99) : 99;
}

// Order states that mean no helper task should be offered for this order.
function isOrderTerminal(status?: string): boolean {
  return status === 'cancelled' || status === 'ready' || status === 'out_for_delivery' || status === 'delivered';
}

const WASH_REQUIRING_SERVICES = new Set([
  'wash_fold',
  'wash_iron',
  'blanket_wash',
  'blanket_wash_single',
  'blanket_wash_double',
  'premium_laundry',
  'dry_clean',
]);

/** Check if a service type requires a washing machine cycle. */
export function isWashRequiringService(serviceType?: string | null): boolean {
  if (!serviceType) return false;
  const norm = String(serviceType).trim().toLowerCase();
  if (WASH_REQUIRING_SERVICES.has(norm)) return true;
  if (norm.includes('wash') || norm.includes('blanket')) return true;
  return false;
}

/** Check if an order or ops_process requires a washing machine cycle. */
export function isWashDependent(
  task: OpsProcess | null,
  orders: any[] = [],
  orderById?: Map<string, any> | Record<string, any>
): boolean {
  if (!task) return false;
  if (Array.isArray(task.steps) && task.steps.includes('getting_washed')) {
    return true;
  }
  // If full pipeline steps are populated (beyond just ['tagging']) and getting_washed is absent, it doesn't wash.
  if (Array.isArray(task.steps) && task.steps.length > 1) {
    return false;
  }
  const st = String((task as any).serviceType || '').trim();
  if (st) {
    return isWashRequiringService(st);
  }
  let o: any;
  if (orderById instanceof Map) {
    o = orderById.get(task.orderId) ?? orderById.get(task.id);
  } else if (orderById) {
    o = orderById[task.orderId] ?? orderById[task.id];
  } else {
    o = orders.find((x) => x.id === task.orderId || x.id === task.id);
  }
  if (o) {
    const ost = String(o.serviceType || '').trim();
    if (ost) {
      return isWashRequiringService(ost);
    }
    if (Array.isArray(o.items) && o.items.length > 0) {
      const hasTypedItem = o.items.some((it: any) => !!(it?.serviceType || it?.serviceId));
      if (hasTypedItem) {
        return o.items.some((it: any) => isWashRequiringService(it?.serviceType || it?.serviceId));
      }
    }
  }
  return true;
}

function getProcessTimestamp(p: OpsProcess): number {
  const cur = currentStep(p);
  const stage = cur ? p.stages?.[cur] : null;
  const queuedAt = (stage as any)?.queuedAt;
  if (queuedAt) {
    if (typeof queuedAt === 'number') return queuedAt;
    if (typeof queuedAt.toMillis === 'function') return queuedAt.toMillis();
  }
  const created = (p as any).createdAt;
  if (created) {
    if (typeof created === 'number') return created;
    if (typeof created.toMillis === 'function') return created.toMillis();
  }
  return 0;
}

// ─── Busy / Push Helpers ───────────────────────────────────────────────────────

/** Stage was assigned to me (either by supervisor or system_auto) and I haven't acknowledged it yet. */
export function isPushedToMe(p: OpsProcess, uid: string): boolean {
  const cur = currentStep(p);
  const s = cur ? p.stages[cur] : undefined;
  return !!s && s.assignee === uid && !!s.assignedBy && s.assignedBy !== 'self_claim' && !s.acceptedAt && !s.completedAt;
}

/** Explicitly pushed by a human supervisor (overrides break state while helper is clocked in). */
export function isSupervisorPushedToMe(p: OpsProcess, uid: string): boolean {
  const cur = currentStep(p);
  const s = cur ? p.stages[cur] : undefined;
  return (
    !!s &&
    s.assignee === uid &&
    !!s.assignedBy &&
    s.assignedBy !== 'system_auto' &&
    s.assignedBy !== 'self_claim' &&
    !s.acceptedAt &&
    !s.completedAt
  );
}

// ─── Eligibility Check ─────────────────────────────────────────────────────────

/**
 * Can a FREE helper be offered this process? Pure — no side effects.
 * (The busy gate lives in getTopEligibleTask.)
 */
export function isHelperEligible(
  process: OpsProcess,
  role: string,
  machineAtCapacity: boolean,
  phone?: string | null,
  helperRules?: HelperAssignmentRules | null
): boolean {
  if (isDone(process) || process.status === 'cancelled') return false;

  const cur = currentStep(process);
  if (!cur || !(cur in STEP_PRIORITY)) return false; // unknown step / iron_ready

  // Already owned by someone (incl. me) → not an open offer
  if (process.stages[cur]?.assignee) return false;

  // The machine or buffer for this step is full store-wide → don't offer to anyone
  if (machineAtCapacity) return false;

  // Dynamic supervisor assignment rules (falls back to ironing specialist gate when unset)
  if (role !== 'admin' && !isHelperAllowedForStage(phone, cur, helperRules)) {
    return false;
  }

  return true;
}

// ─── Main Entry Point ──────────────────────────────────────────────────────────

/**
 * Given all processes, all orders, the helper's identity and state, and the store's
 * resource config, returns the single most critical task to show in the popup.
 *
 * Optimized to O(P + O) by indexing orders once, precomputing global machine/buffer
 * counts and helper occupancy flags in a single pass, and precomputing sort keys
 * (`washDependent` & timestamps) before sorting.
 */
export function getTopEligibleTask(
  processes: OpsProcess[],
  orders: any[], // FeedOrder[]
  uid: string,
  role: string,
  activeTask: ActiveHelperTask | null,
  resources: StoreResources = { washers: 1, dryers: 1, ironingStations: 1 },
  onShift = true,
  phone?: string | null,
  onBreak = false,
  helperRules?: HelperAssignmentRules | null,
  orderById?: Record<string, any> | Map<string, any>
): OpsProcess | null {
  // ✅ SHIFT GATE: off-shift helpers must NEVER be woken (even by manual supervisor pushes)
  if (!onShift) return null;

  // Build O(1) order lookup map once (or reuse caller-provided orderById index)
  let orderLookup: Map<string, any> | Record<string, any>;
  if (orderById) {
    orderLookup = orderById;
  } else {
    const map = new Map<string, any>();
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      if (o && o.id) map.set(o.id, o);
    }
    orderLookup = map;
  }

  const getOrder = (id: string): any =>
    orderLookup instanceof Map ? orderLookup.get(id) : orderLookup[id];

  // Single pass over processes: filter terminal orders, track claimedOrderIds,
  // find supervisor/system pushes, compute running/pending machine counts,
  // helper occupancy flags, pendingPackaging, and activeTask in-flight status.
  const live: OpsProcess[] = [];
  const claimedOrderIds = new Set<string>();
  const runningCounts: Record<string, number> = {
    getting_washed: 0,
    getting_dried: 0,
    getting_ironed: 0,
  };
  const pendingCounts: Record<string, number> = {
    getting_washed: 0,
    getting_dried: 0,
    getting_ironed: 0,
  };

  let supPushed: OpsProcess | null = null;
  let sysPushed: OpsProcess | null = null;
  let busyStageCount = 0;
  let allBusyInterruptible = true;
  let activelyLoadingMachine = false;
  let activeTaskMatchedLiveCount = 0;
  let activeTaskUnassignedInLive = false;
  const pendingPackaging: OpsProcess[] = [];

  for (let i = 0; i < processes.length; i++) {
    const p = processes[i];
    claimedOrderIds.add(p.orderId);

    const ord = getOrder(p.parentOrderId || p.orderId);
    // When active orders are loaded, an ops_process with no matching active order
    // belongs to a cancelled/delivered/deleted order (zombie doc) and must be skipped.
    if (orders.length > 0 && !ord) continue;
    if (isOrderTerminal(ord?.status)) continue;
    live.push(p);

    const cur = currentStep(p);
    const s = cur ? p.stages[cur] : undefined;

    // 0a. Supervisor push (highest precedence; surfaces even on break)
    if (!supPushed && isSupervisorPushedToMe(p, uid)) {
      supPushed = p;
    }

    // 0b. System-auto push (only checked if not on break)
    if (
      !onBreak &&
      !sysPushed &&
      isPushedToMe(p, uid) &&
      (role === 'admin' || isHelperAllowedForStage(phone, cur || '', helperRules))
    ) {
      sysPushed = p;
    }

    // Machine running & pending counts (O(1) per process)
    if (cur === 'getting_washed' || cur === 'getting_dried' || cur === 'getting_ironed') {
      if (!s?.completedAt) {
        pendingCounts[cur] += 1;
        if (s?.startedAt) {
          runningCounts[cur] += 1;
        }
      }
    }

    // Pending unassigned packaging orders (for Packaging Overflow Rule)
    if (cur === 'packaging' && !s?.assignee && !s?.completedAt) {
      pendingPackaging.push(p);
    }

    // Helper occupancy metrics
    if (holdsBusyStage(p, uid)) {
      busyStageCount += 1;
      if (cur !== 'packaging' && cur !== 'getting_ironed') {
        allBusyInterruptible = false;
      }
    }
    if (!activelyLoadingMachine && cur && !isDone(p) && isMachineStep(cur) && s?.assignee === uid && !s?.completedAt && !s?.startedAt) {
      activelyLoadingMachine = true;
    }

    // Track in-flight activeHelperTask reconciliation
    if (activeTask && p.orderId === activeTask.orderId) {
      activeTaskMatchedLiveCount += 1;
      if (cur === activeTask.step && !p.stages[activeTask.step]?.assignee) {
        activeTaskUnassignedInLive = true;
      }
    }
  }

  // ── 0a. Human supervisor-assigned tasks ALWAYS surface while on shift (even on break) ──
  if (supPushed) return { ...supPushed, isPushedToMe: true };

  // ✅ BREAK GATE: on-break helpers must NOT receive system_auto or pool offers
  if (onBreak) return null;

  // ── 0b. System-auto assigned tasks surface when helper is on shift, not on break, and allowed for the stage ──
  if (sysPushed) return { ...sysPushed, isPushedToMe: true };

  const helperBusy = busyStageCount > 0;
  const helperOnlyInInterruptible = busyStageCount > 0 && allBusyInterruptible;
  const acceptInFlight = Boolean(
    activeTask &&
      (activeTaskMatchedLiveCount === 0
        ? getOrder(activeTask.orderId)?.status === 'pickup_completed'
        : activeTaskUnassignedInLive)
  );

  // ── Washer Capacity & Machine Buffer Metrics ──
  const maxWashers = resources.washers || 2;
  const runningWashers = runningCounts.getting_washed;
  const pendingWash = pendingCounts.getting_washed;
  const waitingToWash = Math.max(0, pendingWash - runningWashers);
  const isWasherStarving = runningWashers < maxWashers && waitingToWash === 0;
  const isWashBufferLow = waitingToWash < 2;

  const canDoTagging = role === 'admin' || isHelperAllowedForStage(phone, 'tagging', helperRules);
  const canDoPackaging = role === 'admin' || isHelperAllowedForStage(phone, 'packaging', helperRules);

  // Check for unclaimed orders that need tagging
  const unclaimedTaggingProcesses: OpsProcess[] = [];
  if (canDoTagging) {
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      if (o && o.status === 'pickup_completed' && !claimedOrderIds.has(o.id)) {
        unclaimedTaggingProcesses.push({
          id: o.id,
          orderId: o.id,
          userId: o.userId,
          vendorId: o.vendorId,
          serviceType: o.serviceType,
          steps: ['tagging'],
          currentIndex: 0,
          status: 'tagging',
          stages: {},
          garments: { labels: [], registered: [] },
        });
      }
    }
  }

  // Precompute per-step capacity booleans ONCE (O(1) lookup inside filter!)
  const capacityByStep: Record<string, boolean> = {
    getting_washed: checkCapacityFromCounts('getting_washed', runningCounts, pendingCounts, resources),
    getting_dried: checkCapacityFromCounts('getting_dried', runningCounts, pendingCounts, resources),
    getting_ironed: checkCapacityFromCounts('getting_ironed', runningCounts, pendingCounts, resources),
  };

  // ── 1. Filter eligible processes (O(P) total!) ──
  const eligible: OpsProcess[] = [];
  const unassignedTaggingProcesses: OpsProcess[] = [];

  for (let i = 0; i < live.length; i++) {
    const p = live[i];
    const cur = currentStep(p);
    const atCapacity = !!cur && !p.stages[cur]?.startedAt && Boolean(capacityByStep[cur]);
    if (isHelperEligible(p, role, atCapacity, phone, helperRules)) {
      eligible.push(p);
      if (cur === 'tagging') {
        unassignedTaggingProcesses.push(p);
      }
    }
  }

  const allTaggingCandidates: OpsProcess[] = canDoTagging
    ? [...unassignedTaggingProcesses, ...unclaimedTaggingProcesses]
    : [];

  let washFeedingTaggingTask: OpsProcess | null = null;
  for (let i = 0; i < allTaggingCandidates.length; i++) {
    if (isWashDependent(allTaggingCandidates[i], orders, orderLookup)) {
      washFeedingTaggingTask = allTaggingCandidates[i];
      break;
    }
  }

  const candidateTaggingTask: OpsProcess | null =
    isWasherStarving || isWashBufferLow
      ? (washFeedingTaggingTask || allTaggingCandidates[0] || null)
      : (allTaggingCandidates[0] || null);
  const taggingFeedsWasher =
    !!candidateTaggingTask &&
    (candidateTaggingTask === washFeedingTaggingTask ||
      isWashDependent(candidateTaggingTask, orders, orderLookup));

  // ── RULE: Packaging Overflow Rule ──
  if (canDoPackaging && pendingPackaging.length > 3 && !(isWasherStarving && candidateTaggingTask && taggingFeedsWasher)) {
    if (!helperBusy && !activelyLoadingMachine && !acceptInFlight) {
      let oldestPackaging = pendingPackaging[0];
      let oldestTs = getProcessTimestamp(oldestPackaging);
      for (let i = 1; i < pendingPackaging.length; i++) {
        const ts = getProcessTimestamp(pendingPackaging[i]);
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestPackaging = pendingPackaging[i];
        }
      }
      return oldestPackaging;
    }
  }

  // Precompute sort priority + timestamp ONCE per eligible process before sort (eliminates O(P log P * O))
  const priorityMap = new Map<OpsProcess, number>();
  const timestampMap = new Map<OpsProcess, number>();
  for (let i = 0; i < eligible.length; i++) {
    const p = eligible[i];
    const cur = currentStep(p);
    const prio =
      cur === 'tagging' && isWasherStarving && isWashDependent(p, orders, orderLookup)
        ? 2.5
        : getStepPriority(cur);
    priorityMap.set(p, prio);
    timestampMap.set(p, getProcessTimestamp(p));
  }

  eligible.sort((a, b) => {
    const pA = priorityMap.get(a)!;
    const pB = priorityMap.get(b)!;
    if (pA !== pB) return pA - pB;
    return timestampMap.get(a)! - timestampMap.get(b)!;
  });

  // ── Specialist Preference Ranking ──
  const normPhone = normalizePhone(phone);
  const isAbdul = normPhone === NORM_ABDUL;
  const isTahirul = normPhone === NORM_TAHIRUL;
  const isPrimaryFloor = isAbdul || isTahirul;
  const isSamsul = normPhone === NORM_SAMSUL;
  const isAbdur = normPhone === NORM_ABDUR;

  // ── 2. Machine Priority: Washer & Dryer should NEVER remain empty! ──
  const machineProcess = eligible.find((p) => isMachineStep(currentStep(p)));
  if (machineProcess) {
    if (!activelyLoadingMachine && !acceptInFlight) {
      return machineProcess;
    }
  }

  // ── 2b. Washer Starvation Pull: Pull a helper occupied in packaging/ironing for wash-requiring tagging ──
  if (
    isWasherStarving &&
    canDoTagging &&
    washFeedingTaggingTask &&
    !activelyLoadingMachine &&
    !acceptInFlight &&
    helperOnlyInInterruptible
  ) {
    return washFeedingTaggingTask;
  }

  // ── 3. Busy gate: hands-on work in progress for non-machine tasks ──
  if (helperBusy || acceptInFlight) return null;

  // ── 4. Task Routing & Drum-Buffer-Feed Rule ──
  const ironProcess = eligible.find((p) => currentStep(p) === 'getting_ironed');
  const packagingProcess = eligible.find((p) => currentStep(p) === 'packaging');

  if (candidateTaggingTask && taggingFeedsWasher && (isWasherStarving || isWashBufferLow)) {
    if (isPrimaryFloor) {
      return candidateTaggingTask;
    }
    if (isAbdur) {
      return candidateTaggingTask;
    }
    if (isSamsul && (!ironProcess || isWasherStarving)) {
      return candidateTaggingTask;
    }
    if (!isSamsul) {
      return candidateTaggingTask;
    }
  }

  // If ironing is available and helper is Samsul, he takes it as primary specialist
  if (isSamsul && ironProcess) {
    return ironProcess;
  }

  // Abdul & Tahirul: Primary for Tagging and Packaging
  if (isPrimaryFloor && candidateTaggingTask) {
    return candidateTaggingTask;
  }

  // All eligible helpers can take Tagging and Packaging when free
  if (candidateTaggingTask) return candidateTaggingTask;
  if (packagingProcess) return packagingProcess;

  // With 2 iron stations, Abdur or Abdul can also operate Station 2 on pipeline overflow:
  if (ironProcess && (resources.ironingStations || 1) >= 2) {
    return ironProcess;
  }

  // ── 5. Standard Priority Fallback ──
  return eligible[0] || null;
}
