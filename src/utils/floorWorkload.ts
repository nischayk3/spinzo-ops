import { FeedOrder, parseOrderTokens } from './orderFeed';
import { OpsProcess, currentStep, stepLabel } from './opsProcess';
import { getTimestampMs, toIstDateKey } from './operationsReport';

export const WORKLOAD_SERVICE_KEYS = [
  'wash_fold',
  'wash_iron',
  'ironing',
  'premium_laundry',
  'blanket_wash',
  'shoe_clean',
  'other',
] as const;

export type WorkloadServiceKey = (typeof WORKLOAD_SERVICE_KEYS)[number];

export const WORKLOAD_SERVICE_LABELS: Record<WorkloadServiceKey, string> = {
  wash_fold: 'Wash & Fold',
  wash_iron: 'Wash & Iron',
  ironing: 'Steam Iron',
  premium_laundry: 'Premium Laundry',
  blanket_wash: 'Blanket Wash',
  shoe_clean: 'Shoe Clean',
  other: 'Other',
};

export const MACHINE_LOAD_SERVICES = new Set<WorkloadServiceKey>([
  'wash_fold',
  'wash_iron',
  'blanket_wash',
  'premium_laundry',
]);

export const IRONING_SERVICES = new Set<WorkloadServiceKey>([
  'wash_iron',
  'ironing',
  'premium_laundry',
]);

const MACHINE_CAPACITY_KG = 8;

const PRE_STORE_STATUSES = new Set([
  'placed',
  'confirmed',
  'in_transit_to_store',
  'cancelled',
]);

const COMPLETED_ORDER_STATUSES = new Set([
  'ready',
  'out_for_delivery',
  'delivered',
]);

export type WorkloadPendingStage =
  | 'awaiting_tagging'
  | 'tagged_not_washed'
  | 'in_washer'
  | 'drying'
  | 'ready_for_iron'
  | 'packaging'
  | 'shoe_in_progress'
  | 'done';

export interface WorkloadUnit {
  id: string; // processId or synthetic `${orderId}__${serviceKey}__${idx}`
  orderId: string;
  processId?: string;
  shortId: string;
  tokens: string[];
  customerName: string;
  pickupDateKey: string; // IST YYYY-MM-DD
  pickupMs: number;
  serviceKey: WorkloadServiceKey;
  serviceLabel: string;
  loadIndex: number;
  loadCount: number;
  pieces: number; // exact tagged garment count (or Steam Iron item count)
  shoeCount: number; // shoe pairs / items count for shoe_clean
  isTagged: boolean;
  awaitingTagging: boolean;
  needsMachineLoad: boolean;
  needsIroning: boolean;
  isShoe: boolean;
  isWashDone: boolean;
  isInWasher: boolean;
  isTaggedNotWashed: boolean;
  isWashPending: boolean;
  isIronDone: boolean;
  isIronPending: boolean;
  isReadyForIronNow: boolean;
  isUpstreamOfIron: boolean;
  isShoePending: boolean;
  isReadyOrDone: boolean;
  pendingStage: WorkloadPendingStage;
  stageBadge: string;
  isExpress: boolean;
}

export interface SnapshotMachineMetrics {
  todayLoads: number;
  todayPieces: number;
  pendingLoads: number; // not yet washed (all active days)
  pendingTodayLoads: number;
  pendingOlderLoads: number;
  taggedNotWashedLoads: number; // tagged & sitting, washer not started
  taggedNotWashedPieces: number;
  inWasherLoads: number;
  awaitingTagLoads: number;
}

export interface SnapshotIroningMetrics {
  todayPieces: number;
  todayLoads: number;
  pendingPieces: number; // not yet ironed (all active days)
  pendingLoads: number;
  pendingTodayPieces: number;
  pendingOlderPieces: number;
  readyForIronPieces: number; // currently at getting_ironed
  upstreamIronPieces: number; // tagged, still in wash/dry heading to iron
  awaitingTagOrders: number;
}

export interface SnapshotShoeMetrics {
  todayShoes: number;
  todayOrders: number;
  pendingShoes: number;
  pendingTodayShoes: number;
  pendingOlderShoes: number;
}

export interface FloorWorkloadSnapshot {
  todayDateKey: string;
  machineLoads: SnapshotMachineMetrics;
  ironingCloth: SnapshotIroningMetrics;
  shoes: SnapshotShoeMetrics;
  totalNotReadyLoads: number;
  totalNotReadyPieces: number;
  totalAwaitingTaggingOrders: number;
}

export interface ServiceWorkloadRow {
  serviceKey: WorkloadServiceKey;
  label: string;
  totalLoads: number;
  totalPieces: number;
  totalShoes: number;
  taggedNotWashedLoads: number;
  taggedNotWashedPieces: number;
  pendingWashLoads: number;
  pendingIronPieces: number;
  pendingIronLoads: number;
  notReadyLoads: number;
  notReadyPieces: number;
  notReadyShoes: number;
  awaitingTagLoads: number;
}

export interface DailyWorkloadRow {
  dateKey: string;
  totalOrders: number;
  machineTotalLoads: number;
  machinePendingLoads: number;
  machineTaggedNotWashedLoads: number;
  ironingTotalPieces: number;
  ironingPendingPieces: number;
  ironingReadyNowPieces: number;
  shoesTotal: number;
  shoesPending: number;
  notReadyLoads: number;
  notReadyPieces: number;
  awaitingTagOrders: number;
  pendingUnits: WorkloadUnit[];
}

export interface FloorWorkloadReport {
  snapshot: FloorWorkloadSnapshot;
  rangeUnits: WorkloadUnit[];
  rangePendingUnits: WorkloadUnit[];
  allPendingUnits: WorkloadUnit[];
  byService: ServiceWorkloadRow[];
  byDay: DailyWorkloadRow[];
  rangeTotals: {
    totalOrders: number;
    machineTotalLoads: number;
    machinePendingLoads: number;
    machineTaggedNotWashedLoads: number;
    ironingTotalPieces: number;
    ironingPendingPieces: number;
    shoesTotal: number;
    shoesPending: number;
    notReadyLoads: number;
    notReadyPieces: number;
    awaitingTagOrders: number;
  };
}

export function normalizeWorkloadService(
  serviceType?: string | null,
  serviceLabel?: string | null
): WorkloadServiceKey {
  const raw = `${serviceType || ''} ${serviceLabel || ''}`.toLowerCase();
  if (raw.includes('shoe')) return 'shoe_clean';
  if (raw.includes('premium')) return 'premium_laundry';
  if (raw.includes('blanket')) return 'blanket_wash';
  if (
    raw.includes('wash_iron') ||
    raw.includes('wash & iron') ||
    raw.includes('wash and iron')
  ) {
    return 'wash_iron';
  }
  if (
    raw.includes('wash_fold') ||
    raw.includes('wash & fold') ||
    raw.includes('wash and fold')
  ) {
    return 'wash_fold';
  }
  if (raw.includes('ironing') || raw.includes('steam iron') || raw.includes('iron')) {
    return 'ironing';
  }
  return 'other';
}

export function extractParentOrderId(proc: Partial<OpsProcess>): string {
  if (proc.parentOrderId && !proc.parentOrderId.includes('__')) {
    return proc.parentOrderId;
  }
  if (proc.orderId) {
    return proc.orderId.includes('__') ? proc.orderId.split('__')[0] : proc.orderId;
  }
  if (proc.id) {
    return proc.id.includes('__') ? proc.id.split('__')[0] : proc.id;
  }
  return '';
}

export function resolveOrderPickupMs(
  order?: FeedOrder | null,
  relatedProcesses: OpsProcess[] = []
): number {
  if (order) {
    const candidates = [
      order.pickedUpAt,
      (order as any).pickupCompletedAt,
      (order as any).pickupVerifiedAt,
      order.opsDetails?.pickedUpAt,
    ];
    for (const c of candidates) {
      const ms = getTimestampMs(c);
      if (ms > 0) return ms;
    }
  }

  let earliestProcMs = 0;
  for (const p of relatedProcesses) {
    const candidates = [
      p.claimedAt,
      p.stages?.tagging?.assignedAt,
      p.stages?.tagging?.startedAt,
      p.stages?.tagging?.completedAt,
    ];
    for (const c of candidates) {
      const ms = getTimestampMs(c);
      if (ms > 0 && (earliestProcMs === 0 || ms < earliestProcMs)) {
        earliestProcMs = ms;
      }
    }
  }
  if (earliestProcMs > 0) return earliestProcMs;

  if (order) {
    const createdMs = getTimestampMs(order.createdAt);
    if (createdMs > 0) return createdMs;
    const updatedMs = getTimestampMs(order.updatedAt);
    if (updatedMs > 0) return updatedMs;
  }
  return 0;
}

export function extractShoeCountFromItem(item: any): number {
  if (!item || typeof item !== 'object') return 0;
  if (Array.isArray(item.shoeItems) && item.shoeItems.length > 0) {
    const sum = item.shoeItems.reduce(
      (acc: number, s: any) => acc + (Number(s?.quantity || 0) || 0),
      0
    );
    if (sum > 0) return Math.round(sum);
  }
  const direct = Number(item.shoeCount ?? item.shoeQuantity ?? item.quantity ?? 0);
  if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
  return 1;
}

function extractShoeCountFromOrder(order?: FeedOrder | null): number {
  if (!order || !Array.isArray(order.items)) return 0;
  let total = 0;
  for (const item of order.items) {
    const key = normalizeWorkloadService(
      item.serviceType || item.serviceId,
      item.serviceName || item.name
    );
    if (key === 'shoe_clean') {
      total += extractShoeCountFromItem(item);
    }
  }
  return total;
}

function extractIroningItemPieces(order?: FeedOrder | null): number {
  if (!order || !Array.isArray(order.items)) return 0;
  let total = 0;
  for (const item of order.items) {
    const key = normalizeWorkloadService(
      item.serviceType || item.serviceId,
      item.serviceName || item.name
    );
    if (key !== 'ironing') continue;
    const unit = String(item.unit || '').toLowerCase();
    if (unit === 'kg' || unit === 'kgs') continue;
    const count = Number(item.ironingCount ?? item.clothesCount ?? item.quantity ?? 0);
    if (Number.isFinite(count) && count > 0) total += Math.round(count);
  }
  return total;
}

function resolveProcessTokens(proc: OpsProcess, order?: FeedOrder | null): string[] {
  const tokens: string[] = [];
  if (proc.tokenNumber && String(proc.tokenNumber).trim()) {
    const clean = String(proc.tokenNumber)
      .replace(/^Token\s*#?/i, '')
      .replace(/^#/, '')
      .replace(/^T-/i, '')
      .trim();
    if (clean) tokens.push(clean);
  }
  if (tokens.length === 0 && order) {
    const chips = parseOrderTokens(order.tokens, order.tokenNumber, order.items);
    for (const c of chips) {
      if (c.token && !tokens.includes(c.token)) tokens.push(c.token);
    }
  }
  return tokens;
}

function resolveProcessPieces(
  proc: OpsProcess,
  order: FeedOrder | undefined,
  serviceKey: WorkloadServiceKey,
  siblingCount: number,
  isTagged: boolean
): number {
  const gCount = Number(proc.garments?.count || 0);
  if (Number.isFinite(gCount) && gCount > 0) return Math.round(gCount);

  const regLen = Array.isArray(proc.garments?.registered)
    ? proc.garments.registered.length
    : 0;
  if (regLen > 0) return regLen;

  const loadTimings = (order as any)?.loadTimings || order?.opsDetails?.loadTimings;
  if (loadTimings && typeof loadTimings === 'object') {
    const lt = loadTimings[proc.id];
    if (lt && typeof lt.garmentCount === 'number' && lt.garmentCount > 0) {
      return Math.round(lt.garmentCount);
    }
  }

  // Only fall back to order-level garmentCount when tagging is done and this is a single-load order
  // (avoids duplicating the full order's garment count across multiple sibling loads).
  if (isTagged && siblingCount <= 1 && order) {
    const ogc = Number(order.garmentCount ?? order.opsDetails?.garmentCount ?? 0);
    if (Number.isFinite(ogc) && ogc > 0) return Math.round(ogc);
  }

  // Steam Iron orders carry exact customer garment counts in order.items even before tagging
  if (serviceKey === 'ironing' && order) {
    const itemPcs = extractIroningItemPieces(order);
    if (itemPcs > 0) return itemPcs;
  }

  return 0;
}

function buildUnitFromProcess(
  proc: OpsProcess,
  order: FeedOrder | undefined,
  siblingCount: number,
  pickupMs: number,
  pickupDateKey: string
): WorkloadUnit {
  const orderId = extractParentOrderId(proc) || proc.id;
  const serviceKey = normalizeWorkloadService(proc.serviceType, proc.serviceLabel);
  const serviceLabel = proc.serviceLabel || WORKLOAD_SERVICE_LABELS[serviceKey];
  const cur = currentStep(proc);
  const steps = Array.isArray(proc.steps) ? proc.steps : [];

  const isOrderCompleted = Boolean(order && COMPLETED_ORDER_STATUSES.has(order.status));
  const isReadyOrDone =
    proc.status === 'done' ||
    Boolean(proc.stages?.packaging?.completedAt) ||
    isOrderCompleted;

  const taggingIndex = steps.indexOf('tagging');
  const isTagged =
    isReadyOrDone ||
    Boolean(proc.stages?.tagging?.completedAt) ||
    Boolean(proc.garments?.submittedAt) ||
    (taggingIndex >= 0 && proc.currentIndex > taggingIndex) ||
    (taggingIndex === -1 && proc.currentIndex > 0);

  const awaitingTagging = !isTagged && !isReadyOrDone;

  const isShoe = serviceKey === 'shoe_clean';
  const needsMachineLoad =
    !isShoe &&
    serviceKey !== 'ironing' &&
    (MACHINE_LOAD_SERVICES.has(serviceKey) || steps.includes('getting_washed'));
  const needsIroning =
    !isShoe &&
    (IRONING_SERVICES.has(serviceKey) || steps.includes('getting_ironed'));

  const washIndex = steps.indexOf('getting_washed');
  const isWashDone =
    !needsMachineLoad ||
    isReadyOrDone ||
    Boolean(proc.stages?.getting_washed?.completedAt) ||
    (washIndex >= 0 && proc.currentIndex > washIndex);

  const isInWasher =
    needsMachineLoad &&
    !isWashDone &&
    cur === 'getting_washed' &&
    Boolean(proc.stages?.getting_washed?.startedAt);

  const isTaggedNotWashed =
    needsMachineLoad && isTagged && !isWashDone && !isInWasher;

  const isWashPending = needsMachineLoad && !isWashDone;

  const ironIndex = steps.indexOf('getting_ironed');
  const isIronDone =
    !needsIroning ||
    isReadyOrDone ||
    Boolean(proc.stages?.getting_ironed?.completedAt) ||
    (ironIndex >= 0 && proc.currentIndex > ironIndex);

  const isIronPending = needsIroning && !isIronDone;
  const isReadyForIronNow = isIronPending && isTagged && cur === 'getting_ironed';
  const isUpstreamOfIron = isIronPending && isTagged && cur !== 'getting_ironed';

  const isShoePending = isShoe && !isReadyOrDone;

  const pieces = isShoe
    ? 0
    : resolveProcessPieces(proc, order, serviceKey, siblingCount, isTagged);

  let shoeCount = 0;
  if (isShoe) {
    const gCount = Number(proc.garments?.count || 0);
    if (Number.isFinite(gCount) && gCount > 0) {
      shoeCount = Math.round(gCount);
    } else {
      shoeCount = extractShoeCountFromOrder(order) || 1;
    }
  }

  let pendingStage: WorkloadPendingStage = 'done';
  let stageBadge = 'Ready';
  if (!isReadyOrDone) {
    if (awaitingTagging) {
      pendingStage = 'awaiting_tagging';
      stageBadge = 'Awaiting Tagging';
    } else if (isShoe) {
      pendingStage = 'shoe_in_progress';
      stageBadge = cur ? stepLabel(cur) : 'Shoe Cleaning';
    } else if (isTaggedNotWashed) {
      pendingStage = 'tagged_not_washed';
      stageBadge = 'Tagged · Not Washed';
    } else if (isInWasher) {
      pendingStage = 'in_washer';
      stageBadge = 'In Washer';
    } else if (cur === 'getting_dried') {
      pendingStage = 'drying';
      stageBadge = proc.stages?.getting_dried?.startedAt ? 'In Dryer' : 'Waiting Dryer';
    } else if (cur === 'getting_ironed') {
      pendingStage = 'ready_for_iron';
      stageBadge = proc.stages?.getting_ironed?.startedAt ? 'Ironing' : 'Ready for Iron';
    } else if (cur === 'packaging') {
      pendingStage = 'packaging';
      stageBadge = 'Packaging';
    } else {
      pendingStage = 'packaging';
      stageBadge = cur ? stepLabel(cur) : 'Processing';
    }
  }

  const tokens = resolveProcessTokens(proc, order);
  const shortId = (order?.shortId || orderId.slice(-6)).toUpperCase();

  return {
    id: proc.id,
    orderId,
    processId: proc.id,
    shortId,
    tokens,
    customerName: order?.customerName || 'Customer',
    pickupDateKey,
    pickupMs,
    serviceKey,
    serviceLabel,
    loadIndex: proc.loadIndex || 1,
    loadCount: proc.loadCount || siblingCount || 1,
    pieces,
    shoeCount,
    isTagged,
    awaitingTagging,
    needsMachineLoad,
    needsIroning,
    isShoe,
    isWashDone,
    isInWasher,
    isTaggedNotWashed,
    isWashPending,
    isIronDone,
    isIronPending,
    isReadyForIronNow,
    isUpstreamOfIron,
    isShoePending,
    isReadyOrDone,
    pendingStage,
    stageBadge,
    isExpress: Boolean(order?.isExpress || order?.turnaroundMode === 'express_6_8h'),
  };
}

function buildSyntheticUnitsFromOrder(
  order: FeedOrder,
  pickupMs: number,
  pickupDateKey: string
): WorkloadUnit[] {
  const isCompleted = COMPLETED_ORDER_STATUSES.has(order.status);
  const isPickupOnly = order.status === 'pickup_completed';
  const items = Array.isArray(order.items) && order.items.length > 0 ? order.items : [];

  // Group items by normalized service key
  const grouped = new Map<WorkloadServiceKey, any[]>();
  if (items.length === 0) {
    grouped.set('wash_fold', []);
  } else {
    for (const item of items) {
      const key = normalizeWorkloadService(
        item.serviceType || item.serviceId,
        item.serviceName || item.name
      );
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(item);
    }
  }

  const tokens = parseOrderTokens(order.tokens, order.tokenNumber, order.items).map(
    (c) => c.token
  );
  const shortId = (order.shortId || order.id.slice(-6)).toUpperCase();
  const orderGarmentCount = Number(
    order.garmentCount ?? order.opsDetails?.garmentCount ?? 0
  );

  const units: WorkloadUnit[] = [];
  const totalGroups = grouped.size;

  for (const [serviceKey, svcItems] of grouped.entries()) {
    const isShoe = serviceKey === 'shoe_clean';
    const needsMachineLoad = MACHINE_LOAD_SERVICES.has(serviceKey);
    const needsIroning = IRONING_SERVICES.has(serviceKey);

    let loadCount = 1;
    if (needsMachineLoad && svcItems.length > 0) {
      const totalWeight = svcItems.reduce((sum, it) => {
        const w = Number(
          it.weight || (String(it.unit || '').toLowerCase() === 'kg' ? it.quantity : 0) || 0
        );
        return sum + (Number.isFinite(w) ? w : 0);
      }, 0);
      if (totalWeight > MACHINE_CAPACITY_KG) {
        loadCount = Math.max(1, Math.ceil(totalWeight / MACHINE_CAPACITY_KG));
      } else if (serviceKey === 'blanket_wash') {
        const totalBlankets = svcItems.reduce(
          (sum, it) =>
            sum +
            ((Number(it.singleBlanketCount || 0) + Number(it.doubleBlanketCount || 0)) ||
              Number(it.blanketQuantity || it.quantity || 0)),
          0
        );
        if (totalBlankets > 1) {
          loadCount = Math.max(1, Math.ceil((totalBlankets * 5) / MACHINE_CAPACITY_KG));
        }
      }
    }

    const isTagged = isCompleted || (!isPickupOnly && orderGarmentCount > 0);
    const awaitingTagging = !isCompleted && !isTagged;

    const procStep = String(order.processingStep || '').toLowerCase();
    const isWashDone =
      !needsMachineLoad ||
      isCompleted ||
      procStep === 'getting_dried' ||
      procStep === 'getting_ironed' ||
      procStep === 'packaging' ||
      procStep === 'done';

    const isInWasher = needsMachineLoad && !isWashDone && procStep === 'getting_washed';
    const isTaggedNotWashed = needsMachineLoad && isTagged && !isWashDone && !isInWasher;
    const isWashPending = needsMachineLoad && !isWashDone;

    const isIronDone =
      !needsIroning || isCompleted || procStep === 'packaging' || procStep === 'done';
    const isIronPending = needsIroning && !isIronDone;
    const isReadyForIronNow = isIronPending && isTagged && procStep === 'getting_ironed';
    const isUpstreamOfIron = isIronPending && isTagged && procStep !== 'getting_ironed';
    const isShoePending = isShoe && !isCompleted;

    let totalServicePieces = 0;
    if (!isShoe) {
      if (isTagged && totalGroups === 1 && orderGarmentCount > 0) {
        totalServicePieces = Math.round(orderGarmentCount);
      } else if (serviceKey === 'ironing') {
        totalServicePieces = extractIroningItemPieces(order);
      }
    }

    const totalShoes = isShoe
      ? svcItems.reduce((sum, it) => sum + extractShoeCountFromItem(it), 0) || 1
      : 0;

    let pendingStage: WorkloadPendingStage = 'done';
    let stageBadge = 'Ready';
    if (!isCompleted) {
      if (awaitingTagging) {
        pendingStage = 'awaiting_tagging';
        stageBadge = 'Awaiting Tagging';
      } else if (isShoe) {
        pendingStage = 'shoe_in_progress';
        stageBadge = 'Shoe Cleaning';
      } else if (isTaggedNotWashed) {
        pendingStage = 'tagged_not_washed';
        stageBadge = 'Tagged · Not Washed';
      } else if (isInWasher) {
        pendingStage = 'in_washer';
        stageBadge = 'In Washer';
      } else if (procStep === 'getting_dried') {
        pendingStage = 'drying';
        stageBadge = 'Drying';
      } else if (procStep === 'getting_ironed') {
        pendingStage = 'ready_for_iron';
        stageBadge = 'Ready for Iron';
      } else {
        pendingStage = 'packaging';
        stageBadge = 'Processing';
      }
    }

    for (let idx = 1; idx <= loadCount; idx++) {
      // Allocate pieces cleanly without fractional drift across synthetic loads
      const loadPieces =
        idx === 1
          ? totalServicePieces - Math.floor(totalServicePieces / loadCount) * (loadCount - 1)
          : Math.floor(totalServicePieces / loadCount);

      units.push({
        id: `${order.id}__${serviceKey}__L${idx}`,
        orderId: order.id,
        shortId,
        tokens,
        customerName: order.customerName || 'Customer',
        pickupDateKey,
        pickupMs,
        serviceKey,
        serviceLabel:
          loadCount > 1
            ? `${WORKLOAD_SERVICE_LABELS[serviceKey]} (Load ${idx}/${loadCount})`
            : WORKLOAD_SERVICE_LABELS[serviceKey],
        loadIndex: idx,
        loadCount,
        pieces: loadPieces,
        shoeCount: idx === 1 ? totalShoes : 0,
        isTagged,
        awaitingTagging,
        needsMachineLoad,
        needsIroning,
        isShoe,
        isWashDone,
        isInWasher,
        isTaggedNotWashed,
        isWashPending,
        isIronDone,
        isIronPending,
        isReadyForIronNow,
        isUpstreamOfIron,
        isShoePending,
        isReadyOrDone: isCompleted,
        pendingStage,
        stageBadge,
        isExpress: Boolean(order.isExpress || order.turnaroundMode === 'express_6_8h'),
      });
    }
  }

  return units;
}

const PENDING_STAGE_PRIORITY: Record<WorkloadPendingStage, number> = {
  tagged_not_washed: 0,
  awaiting_tagging: 1,
  ready_for_iron: 2,
  in_washer: 3,
  drying: 4,
  shoe_in_progress: 5,
  packaging: 6,
  done: 7,
};

function comparePendingUnits(a: WorkloadUnit, b: WorkloadUnit): number {
  if (a.isExpress !== b.isExpress) return a.isExpress ? -1 : 1;
  // Oldest pickup date first so previous-day backlog always rises to the top
  if (a.pickupDateKey !== b.pickupDateKey) {
    return a.pickupDateKey.localeCompare(b.pickupDateKey);
  }
  const pDiff =
    PENDING_STAGE_PRIORITY[a.pendingStage] - PENDING_STAGE_PRIORITY[b.pendingStage];
  if (pDiff !== 0) return pDiff;
  return a.pickupMs - b.pickupMs;
}

export function buildFloorWorkloadReport(params: {
  orders: FeedOrder[];
  processes: OpsProcess[];
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  todayDateKey: string; // IST YYYY-MM-DD
  dates: string[]; // ascending YYYY-MM-DD list covering [startDate, endDate]
}): FloorWorkloadReport {
  const { orders, processes, startDate, endDate, todayDateKey, dates } = params;

  const orderById = new Map<string, FeedOrder>();
  for (const o of orders || []) {
    if (o?.id) orderById.set(o.id, o);
  }

  const procsByOrderId = new Map<string, OpsProcess[]>();
  for (const p of processes || []) {
    const parentId = extractParentOrderId(p);
    if (!parentId) continue;
    const parentOrder = orderById.get(parentId);
    if (parentOrder && parentOrder.status === 'cancelled') continue;
    if (!procsByOrderId.has(parentId)) procsByOrderId.set(parentId, []);
    procsByOrderId.get(parentId)!.push(p);
  }

  const allUnits: WorkloadUnit[] = [];
  const handledOrderIds = new Set<string>();

  // 1. Orders with live/completed ops_process docs
  for (const [orderId, procList] of procsByOrderId.entries()) {
    handledOrderIds.add(orderId);
    const order = orderById.get(orderId);
    if (order && order.status === 'cancelled') continue;

    const pickupMs = resolveOrderPickupMs(order, procList);
    const pickupDateKey = toIstDateKey(pickupMs);
    if (!pickupDateKey) continue;

    for (const proc of procList) {
      allUnits.push(
        buildUnitFromProcess(proc, order, procList.length, pickupMs, pickupDateKey)
      );
    }
  }

  // 2. Store-received orders without ops_process docs (e.g. pickup_completed awaiting tagging or legacy delivered)
  for (const order of orders || []) {
    if (!order?.id || handledOrderIds.has(order.id)) continue;
    if (PRE_STORE_STATUSES.has(order.status)) continue;

    const pickupMs = resolveOrderPickupMs(order, []);
    const pickupDateKey = toIstDateKey(pickupMs);
    if (!pickupDateKey) continue;

    allUnits.push(...buildSyntheticUnitsFromOrder(order, pickupMs, pickupDateKey));
  }

  // ===== LIVE SNAPSHOT (Today's vs All Pending across floor) =====
  const machineLoads: SnapshotMachineMetrics = {
    todayLoads: 0,
    todayPieces: 0,
    pendingLoads: 0,
    pendingTodayLoads: 0,
    pendingOlderLoads: 0,
    taggedNotWashedLoads: 0,
    taggedNotWashedPieces: 0,
    inWasherLoads: 0,
    awaitingTagLoads: 0,
  };

  const ironingCloth: SnapshotIroningMetrics = {
    todayPieces: 0,
    todayLoads: 0,
    pendingPieces: 0,
    pendingLoads: 0,
    pendingTodayPieces: 0,
    pendingOlderPieces: 0,
    readyForIronPieces: 0,
    upstreamIronPieces: 0,
    awaitingTagOrders: 0,
  };

  const shoes: SnapshotShoeMetrics = {
    todayShoes: 0,
    todayOrders: 0,
    pendingShoes: 0,
    pendingTodayShoes: 0,
    pendingOlderShoes: 0,
  };

  const todayShoeOrderIds = new Set<string>();
  const awaitingTagOrderIds = new Set<string>();
  const awaitingIronTagOrderIds = new Set<string>();
  let totalNotReadyLoads = 0;
  let totalNotReadyPieces = 0;

  const allPendingUnits: WorkloadUnit[] = [];

  for (const u of allUnits) {
    const isTodayUnit = u.pickupDateKey === todayDateKey;
    const isOlderUnit = u.pickupDateKey < todayDateKey;

    if (!u.isReadyOrDone) {
      allPendingUnits.push(u);
      totalNotReadyLoads += 1;
      totalNotReadyPieces += u.pieces;
      if (u.awaitingTagging) {
        awaitingTagOrderIds.add(u.orderId);
      }
    }

    if (u.needsMachineLoad) {
      if (isTodayUnit) {
        machineLoads.todayLoads += 1;
        machineLoads.todayPieces += u.pieces;
      }
      if (u.isWashPending) {
        machineLoads.pendingLoads += 1;
        if (isTodayUnit) machineLoads.pendingTodayLoads += 1;
        else if (isOlderUnit) machineLoads.pendingOlderLoads += 1;

        if (u.isTaggedNotWashed) {
          machineLoads.taggedNotWashedLoads += 1;
          machineLoads.taggedNotWashedPieces += u.pieces;
        } else if (u.isInWasher) {
          machineLoads.inWasherLoads += 1;
        } else if (u.awaitingTagging) {
          machineLoads.awaitingTagLoads += 1;
        }
      }
    }

    if (u.needsIroning) {
      if (isTodayUnit) {
        ironingCloth.todayPieces += u.pieces;
        ironingCloth.todayLoads += 1;
      }
      if (u.isIronPending) {
        ironingCloth.pendingPieces += u.pieces;
        ironingCloth.pendingLoads += 1;
        if (isTodayUnit) ironingCloth.pendingTodayPieces += u.pieces;
        else if (isOlderUnit) ironingCloth.pendingOlderPieces += u.pieces;

        if (u.isReadyForIronNow) {
          ironingCloth.readyForIronPieces += u.pieces;
        } else if (u.isUpstreamOfIron) {
          ironingCloth.upstreamIronPieces += u.pieces;
        } else if (u.awaitingTagging && u.pieces === 0) {
          awaitingIronTagOrderIds.add(u.orderId);
        }
      }
    }

    if (u.isShoe) {
      if (isTodayUnit) {
        shoes.todayShoes += u.shoeCount;
        todayShoeOrderIds.add(u.orderId);
      }
      if (u.isShoePending) {
        shoes.pendingShoes += u.shoeCount;
        if (isTodayUnit) shoes.pendingTodayShoes += u.shoeCount;
        else if (isOlderUnit) shoes.pendingOlderShoes += u.shoeCount;
      }
    }
  }

  shoes.todayOrders = todayShoeOrderIds.size;
  ironingCloth.awaitingTagOrders = awaitingIronTagOrderIds.size;

  allPendingUnits.sort(comparePendingUnits);

  // ===== DATE-RANGE BREAKDOWN (Service & Day-by-Day) =====
  const rangeUnits = allUnits.filter(
    (u) => u.pickupDateKey >= startDate && u.pickupDateKey <= endDate
  );
  const rangePendingUnits = rangeUnits
    .filter((u) => !u.isReadyOrDone)
    .sort(comparePendingUnits);

  const serviceMap = new Map<WorkloadServiceKey, ServiceWorkloadRow>();
  for (const key of WORKLOAD_SERVICE_KEYS) {
    serviceMap.set(key, {
      serviceKey: key,
      label: WORKLOAD_SERVICE_LABELS[key],
      totalLoads: 0,
      totalPieces: 0,
      totalShoes: 0,
      taggedNotWashedLoads: 0,
      taggedNotWashedPieces: 0,
      pendingWashLoads: 0,
      pendingIronPieces: 0,
      pendingIronLoads: 0,
      notReadyLoads: 0,
      notReadyPieces: 0,
      notReadyShoes: 0,
      awaitingTagLoads: 0,
    });
  }

  const dayMap = new Map<
    string,
    DailyWorkloadRow & { orderIds: Set<string>; awaitingTagIds: Set<string> }
  >();
  for (const d of dates) {
    dayMap.set(d, {
      dateKey: d,
      totalOrders: 0,
      machineTotalLoads: 0,
      machinePendingLoads: 0,
      machineTaggedNotWashedLoads: 0,
      ironingTotalPieces: 0,
      ironingPendingPieces: 0,
      ironingReadyNowPieces: 0,
      shoesTotal: 0,
      shoesPending: 0,
      notReadyLoads: 0,
      notReadyPieces: 0,
      awaitingTagOrders: 0,
      pendingUnits: [],
      orderIds: new Set<string>(),
      awaitingTagIds: new Set<string>(),
    });
  }

  const rangeOrderIds = new Set<string>();
  const rangeAwaitingTagIds = new Set<string>();
  const rangeTotals = {
    totalOrders: 0,
    machineTotalLoads: 0,
    machinePendingLoads: 0,
    machineTaggedNotWashedLoads: 0,
    ironingTotalPieces: 0,
    ironingPendingPieces: 0,
    shoesTotal: 0,
    shoesPending: 0,
    notReadyLoads: 0,
    notReadyPieces: 0,
    awaitingTagOrders: 0,
  };

  for (const u of rangeUnits) {
    rangeOrderIds.add(u.orderId);
    const svc = serviceMap.get(u.serviceKey)!;
    svc.totalLoads += 1;
    svc.totalPieces += u.pieces;
    svc.totalShoes += u.shoeCount;

    if (u.isTaggedNotWashed) {
      svc.taggedNotWashedLoads += 1;
      svc.taggedNotWashedPieces += u.pieces;
    }
    if (u.isWashPending) svc.pendingWashLoads += 1;
    if (u.isIronPending) {
      svc.pendingIronPieces += u.pieces;
      svc.pendingIronLoads += 1;
    }
    if (!u.isReadyOrDone) {
      svc.notReadyLoads += 1;
      svc.notReadyPieces += u.pieces;
      svc.notReadyShoes += u.shoeCount;
      if (u.awaitingTagging) {
        svc.awaitingTagLoads += 1;
        rangeAwaitingTagIds.add(u.orderId);
      }
    }

    if (u.needsMachineLoad) {
      rangeTotals.machineTotalLoads += 1;
      if (u.isWashPending) rangeTotals.machinePendingLoads += 1;
      if (u.isTaggedNotWashed) rangeTotals.machineTaggedNotWashedLoads += 1;
    }
    if (u.needsIroning) {
      rangeTotals.ironingTotalPieces += u.pieces;
      if (u.isIronPending) rangeTotals.ironingPendingPieces += u.pieces;
    }
    if (u.isShoe) {
      rangeTotals.shoesTotal += u.shoeCount;
      if (u.isShoePending) rangeTotals.shoesPending += u.shoeCount;
    }
    if (!u.isReadyOrDone) {
      rangeTotals.notReadyLoads += 1;
      rangeTotals.notReadyPieces += u.pieces;
    }

    let dayRec = dayMap.get(u.pickupDateKey);
    if (!dayRec) {
      dayRec = {
        dateKey: u.pickupDateKey,
        totalOrders: 0,
        machineTotalLoads: 0,
        machinePendingLoads: 0,
        machineTaggedNotWashedLoads: 0,
        ironingTotalPieces: 0,
        ironingPendingPieces: 0,
        ironingReadyNowPieces: 0,
        shoesTotal: 0,
        shoesPending: 0,
        notReadyLoads: 0,
        notReadyPieces: 0,
        awaitingTagOrders: 0,
        pendingUnits: [],
        orderIds: new Set<string>(),
        awaitingTagIds: new Set<string>(),
      };
      dayMap.set(u.pickupDateKey, dayRec);
    }

    dayRec.orderIds.add(u.orderId);
    if (u.needsMachineLoad) {
      dayRec.machineTotalLoads += 1;
      if (u.isWashPending) dayRec.machinePendingLoads += 1;
      if (u.isTaggedNotWashed) dayRec.machineTaggedNotWashedLoads += 1;
    }
    if (u.needsIroning) {
      dayRec.ironingTotalPieces += u.pieces;
      if (u.isIronPending) dayRec.ironingPendingPieces += u.pieces;
      if (u.isReadyForIronNow) dayRec.ironingReadyNowPieces += u.pieces;
    }
    if (u.isShoe) {
      dayRec.shoesTotal += u.shoeCount;
      if (u.isShoePending) dayRec.shoesPending += u.shoeCount;
    }
    if (!u.isReadyOrDone) {
      dayRec.notReadyLoads += 1;
      dayRec.notReadyPieces += u.pieces;
      dayRec.pendingUnits.push(u);
      if (u.awaitingTagging) dayRec.awaitingTagIds.add(u.orderId);
    }
  }

  rangeTotals.totalOrders = rangeOrderIds.size;
  rangeTotals.awaitingTagOrders = rangeAwaitingTagIds.size;

  const byService = WORKLOAD_SERVICE_KEYS.map((k) => serviceMap.get(k)!).filter(
    (r) => r.totalLoads > 0 || r.totalShoes > 0
  );

  // Order daily rows newest first (Today → Yesterday → older)
  const byDay: DailyWorkloadRow[] = Array.from(dayMap.values())
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey))
    .map(({ orderIds, awaitingTagIds, ...row }) => ({
      ...row,
      totalOrders: orderIds.size,
      awaitingTagOrders: awaitingTagIds.size,
      pendingUnits: [...row.pendingUnits].sort(comparePendingUnits),
    }));

  return {
    snapshot: {
      todayDateKey,
      machineLoads,
      ironingCloth,
      shoes,
      totalNotReadyLoads,
      totalNotReadyPieces,
      totalAwaitingTaggingOrders: awaitingTagOrderIds.size,
    },
    rangeUnits,
    rangePendingUnits,
    allPendingUnits,
    byService,
    byDay,
    rangeTotals,
  };
}
