import { OpsProcess, currentStep, isDone, stage, stepLabel } from './opsProcess';

export interface LoadVideoItem {
  url: string;
  processId: string;
  label: string;
}

export interface LoadTimingSection {
  processId: string;
  label: string;
  loadIndex: number;
  loadCount: number;
  stages: Record<string, any>;
}

export interface AggregatedMultiLoadData {
  isMultiLoad: boolean;
  loadCount: number;
  totalGarments: number | null;
  totalBundles: number | null;
  photos: string[];
  videos: LoadVideoItem[];
  loadTimings: LoadTimingSection[];
}

export type LoadStageState = 'done' | 'active' | 'pending';

export interface LoadPipelineStage {
  step: string;
  label: string;
  state: LoadStageState;
  assignee?: string;
  assigneeName?: string;
  machineName?: string;
  queuedAt?: unknown;
  acceptedAt?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  durationMs?: number;
  acceptToCompleteMin?: number;
  startToCompleteMin?: number;
  detergentAddedAt?: unknown;
  softenerAddedAt?: unknown;
}

export interface LoadPipelineSection {
  processId: string;
  loadIndex: number;
  loadCount: number;
  loadTag: string;
  label: string;
  serviceLabel?: string;
  tokenNumber?: string;
  steps: string[];
  currentIndex: number;
  currentStep: string | null;
  currentStepLabel: string;
  isDone: boolean;
  currentAssigneeName?: string;
  currentMachineName?: string;
  garmentCount: number | null;
  stages: LoadPipelineStage[];
}

const DEFAULT_FALLBACK_STEPS = [
  'tagging',
  'getting_washed',
  'getting_dried',
  'getting_ironed',
  'packaging',
];

/**
 * Resolves the parent order ID for any ops_process document (single or split load).
 */
export function resolveParentOrderId(
  proc: Pick<Partial<OpsProcess>, 'id' | 'orderId' | 'parentOrderId'> | null | undefined
): string {
  if (!proc) return '';
  if (typeof proc.parentOrderId === 'string' && proc.parentOrderId.trim()) {
    return proc.parentOrderId.trim();
  }
  if (typeof proc.orderId === 'string' && proc.orderId.trim()) {
    return proc.orderId.trim();
  }
  const id = typeof proc.id === 'string' ? proc.id.trim() : '';
  if (!id) return '';
  return id.includes('__') ? id.split('__')[0] : id;
}

/**
 * Stably sorts sibling split-load processes in ascending Load 1..N order.
 */
export function sortSplitProcesses<T extends Partial<OpsProcess>>(processes: T[]): T[] {
  if (!Array.isArray(processes) || processes.length <= 1) return Array.isArray(processes) ? [...processes] : [];
  return processes
    .map((proc, idx) => ({
      proc,
      loadIndex: inferLoadIndex(proc, idx + 1),
      originalIdx: idx,
    }))
    .sort((a, b) => a.loadIndex - b.loadIndex || a.originalIdx - b.originalIdx)
    .map((item) => item.proc);
}

/**
 * Formats a clear load badge such as "Load 1/3" or "Load 1/3 · Wash & Iron".
 */
export function formatLoadBadge(loadIndex: number, loadCount: number, serviceLabel?: string): string {
  return buildLoadLabel(loadIndex, loadCount, serviceLabel);
}

/**
 * Builds the full ordered stage pipeline (e.g. tagging → washing → drying → ironing → packaging,
 * per each load's steps) for EVERY split load of an order, including each stage's state,
 * assignee, machine, and timing metrics.
 */
export function buildMultiLoadPipelines(orderProcesses: OpsProcess[]): LoadPipelineSection[] {
  const valid = Array.isArray(orderProcesses) ? orderProcesses.filter(Boolean) : [];
  if (valid.length === 0) return [];

  const indexed = valid
    .map((proc, idx) => ({
      proc,
      loadIndex: inferLoadIndex(proc, idx + 1),
      originalIdx: idx,
    }))
    .sort((a, b) => a.loadIndex - b.loadIndex || a.originalIdx - b.originalIdx);

  const declaredMaxCount = indexed.reduce((max, item) => {
    const lc = toFiniteNumber(item.proc.loadCount) ?? toFiniteNumber(item.proc.siblingCount) ?? 0;
    return Math.max(max, lc);
  }, 0);
  const loadCount = Math.max(indexed.length, declaredMaxCount, 1);

  return indexed.map(({ proc, loadIndex }) => {
    const done = isDone(proc);
    const steps = Array.isArray(proc.steps) && proc.steps.length > 0 ? proc.steps : DEFAULT_FALLBACK_STEPS;
    const rawCur = currentStep(proc);
    const curStep = done ? null : rawCur;
    const curStage = curStep ? stage(proc, curStep) : undefined;
    const loadTag = `Load ${loadIndex}/${loadCount}`;
    const label = buildLoadLabel(loadIndex, loadCount, proc.serviceLabel);

    const stages: LoadPipelineStage[] = steps.map((step, idx) => {
      const s = stage(proc, step);
      let state: LoadStageState = 'pending';
      if (done || idx < proc.currentIndex || Boolean(s?.completedAt)) {
        state = 'done';
      } else if (idx === proc.currentIndex) {
        state = 'active';
      }

      const computedRunMin =
        typeof s?.startToCompleteMin === 'number'
          ? s.startToCompleteMin
          : typeof s?.durationMs === 'number' && s.durationMs > 0
            ? Math.round(s.durationMs / 60000)
            : undefined;

      return {
        step,
        label: stepLabel(step),
        state,
        assignee: s?.assignee,
        assigneeName: s?.assigneeName,
        machineName: s?.machineName,
        queuedAt: s?.queuedAt,
        acceptedAt: s?.acceptedAt,
        startedAt: s?.startedAt,
        completedAt: s?.completedAt,
        durationMs: s?.durationMs,
        acceptToCompleteMin: s?.acceptToCompleteMin,
        startToCompleteMin: computedRunMin,
        detergentAddedAt: s?.detergentAddedAt,
        softenerAddedAt: s?.softenerAddedAt,
      };
    });

    return {
      processId: proc.id,
      loadIndex,
      loadCount,
      loadTag,
      label,
      serviceLabel: proc.serviceLabel || proc.serviceType,
      tokenNumber: proc.tokenNumber,
      steps,
      currentIndex: done ? steps.length : proc.currentIndex,
      currentStep: curStep,
      currentStepLabel: done ? 'Done' : curStep ? stepLabel(curStep) : stepLabel(proc.status),
      isDone: done,
      currentAssigneeName: curStage?.assigneeName,
      currentMachineName: curStage?.machineName,
      garmentCount: toFiniteNumber(proc.garments?.count),
      stages,
    };
  });
}

function inferLoadIndex(proc: any, fallbackIndex: number): number {
  if (typeof proc?.loadIndex === 'number' && Number.isFinite(proc.loadIndex) && proc.loadIndex > 0) {
    return Math.floor(proc.loadIndex);
  }
  const id = typeof proc?.id === 'string' ? proc.id : '';
  const match = id.match(/__(?:load_)?(\d+)$/i);
  if (match) {
    const parsed = parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackIndex;
}

function buildLoadLabel(loadIndex: number, loadCount: number, serviceLabel?: string): string {
  const cleanService = typeof serviceLabel === 'string' ? serviceLabel.trim() : '';
  if (loadCount > 1) {
    return cleanService ? `Load ${loadIndex}/${loadCount} · ${cleanService}` : `Load ${loadIndex}/${loadCount}`;
  }
  return cleanService || 'Load 1/1';
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

function addUniquePhotos(target: string[], seen: Set<string>, source: unknown): void {
  if (!Array.isArray(source)) return;
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    target.push(trimmed);
  }
}

function addUniqueVideo(
  target: LoadVideoItem[],
  seen: Set<string>,
  url: unknown,
  processId: string,
  label: string
): void {
  if (typeof url !== 'string') return;
  const trimmed = url.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push({ url: trimmed, processId, label });
}

function collectOrderVideos(
  target: LoadVideoItem[],
  seen: Set<string>,
  source: unknown,
  defaultProcessId: string,
  defaultLabel: string
): void {
  if (!Array.isArray(source)) return;
  source.forEach((entry, idx) => {
    if (typeof entry === 'string') {
      const label = source.length > 1 ? `Load ${idx + 1}/${source.length}` : defaultLabel;
      addUniqueVideo(target, seen, entry, `${defaultProcessId}__${idx + 1}`, label);
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, any>;
      const label =
        typeof obj.label === 'string' && obj.label.trim()
          ? obj.label.trim()
          : source.length > 1
          ? `Load ${idx + 1}/${source.length}`
          : defaultLabel;
      const processId =
        typeof obj.processId === 'string' && obj.processId.trim()
          ? obj.processId.trim()
          : `${defaultProcessId}__${idx + 1}`;
      addUniqueVideo(target, seen, obj.url ?? obj.videoUrl, processId, label);
    }
  });
}

export function aggregateMultiLoadOrder(order: any, orderProcesses: any[] = []): AggregatedMultiLoadData {
  const safeOrder = order && typeof order === 'object' ? order : {};
  const opsDetails = safeOrder.opsDetails && typeof safeOrder.opsDetails === 'object' ? safeOrder.opsDetails : {};
  const validProcesses = Array.isArray(orderProcesses) ? orderProcesses.filter(Boolean) : [];
  const defaultOrderId = String(safeOrder.id || safeOrder.orderId || 'order');

  const photos: string[] = [];
  const seenPhotos = new Set<string>();
  const videos: LoadVideoItem[] = [];
  const seenVideos = new Set<string>();

  if (validProcesses.length > 0) {
    const indexed = validProcesses.map((proc, idx) => ({
      proc,
      loadIndex: inferLoadIndex(proc, idx + 1),
      originalIdx: idx,
    }));
    indexed.sort((a, b) => a.loadIndex - b.loadIndex || a.originalIdx - b.originalIdx);

    const declaredMaxCount = indexed.reduce((max, item) => {
      const lc = toFiniteNumber(item.proc?.loadCount) ?? toFiniteNumber(item.proc?.siblingCount) ?? 0;
      return Math.max(max, lc);
    }, 0);
    const loadCount = Math.max(indexed.length, declaredMaxCount, 1);

    let garmentSum = 0;
    let hasGarmentCount = false;
    let bundleSum = 0;
    let hasBundleCount = false;

    const loadTimings: LoadTimingSection[] = indexed.map(({ proc, loadIndex }) => {
      const processId = String(proc.id || `${defaultOrderId}__${loadIndex}`);
      const label = buildLoadLabel(loadIndex, loadCount, proc.serviceLabel);

      const gCount =
        toFiniteNumber(proc?.garments?.count) ??
        toFiniteNumber(proc?.garmentCount);
      if (gCount !== null) {
        garmentSum += gCount;
        hasGarmentCount = true;
      }

      const qp = proc?.stages?.packaging?.qualityProof ?? proc?.qualityProof ?? proc?.packagingProof;
      const bCount =
        toFiniteNumber(qp?.bundles) ??
        toFiniteNumber(proc?.bundleCount);
      if (bCount !== null) {
        bundleSum += bCount;
        hasBundleCount = true;
      }

      addUniquePhotos(photos, seenPhotos, qp?.photos);
      addUniquePhotos(photos, seenPhotos, proc?.packagingPhotos);

      addUniqueVideo(videos, seenVideos, qp?.videoUrl, processId, label);
      if (Array.isArray(qp?.videos)) {
        for (const v of qp.videos) {
          addUniqueVideo(videos, seenVideos, typeof v === 'string' ? v : v?.url, processId, label);
        }
      }

      return {
        processId,
        label,
        loadIndex,
        loadCount,
        stages: proc.stages && typeof proc.stages === 'object' ? proc.stages : {},
      };
    });

    // Also merge any order-level photos & videos without duplicating
    addUniquePhotos(photos, seenPhotos, safeOrder.packagingPhotos);
    addUniquePhotos(photos, seenPhotos, safeOrder.packagingProof?.photos);
    addUniquePhotos(photos, seenPhotos, opsDetails.packagingPhotos);
    addUniquePhotos(photos, seenPhotos, opsDetails.packagingProof?.photos);

    const fallbackVideoLabel = safeOrder.serviceLabel || (loadCount > 1 ? `Load 1/${loadCount}` : 'Load 1/1');
    collectOrderVideos(videos, seenVideos, safeOrder.packagingVideos, defaultOrderId, fallbackVideoLabel);
    collectOrderVideos(videos, seenVideos, opsDetails.packagingVideos, defaultOrderId, fallbackVideoLabel);
    addUniqueVideo(videos, seenVideos, safeOrder.packagingProof?.videoUrl, defaultOrderId, fallbackVideoLabel);
    addUniqueVideo(videos, seenVideos, opsDetails.packagingProof?.videoUrl, defaultOrderId, fallbackVideoLabel);

    const orderGarmentFallback =
      toFiniteNumber(safeOrder.garmentCount) ??
      toFiniteNumber(opsDetails.garmentCount) ??
      toFiniteNumber(opsDetails.garments?.count);
    const totalGarments = hasGarmentCount
      ? (garmentSum > 0 ? garmentSum : (orderGarmentFallback ?? garmentSum))
      : orderGarmentFallback;

    const orderBundleFallback =
      toFiniteNumber(safeOrder.packagingProof?.bundles) ??
      toFiniteNumber(opsDetails.packagingProof?.bundles) ??
      toFiniteNumber(safeOrder.bundleCount) ??
      toFiniteNumber(opsDetails.bundleCount);
    const totalBundles = hasBundleCount ? bundleSum : orderBundleFallback;

    return {
      isMultiLoad: loadCount > 1 || loadTimings.length > 1,
      loadCount,
      totalGarments,
      totalBundles,
      photos,
      videos,
      loadTimings,
    };
  }

  // Archived / completed order fallback (no live ops_process documents)
  const rawArchivedTimings = Array.isArray(safeOrder.loadTimings)
    ? safeOrder.loadTimings
    : Array.isArray(opsDetails.loadTimings)
    ? opsDetails.loadTimings
    : [];

  let loadTimings: LoadTimingSection[] = [];
  if (rawArchivedTimings.length > 0) {
    const normalized = rawArchivedTimings.map((sec: any, idx: number) => {
      const loadIndex =
        typeof sec?.loadIndex === 'number' && Number.isFinite(sec.loadIndex) && sec.loadIndex > 0
          ? Math.floor(sec.loadIndex)
          : idx + 1;
      return { sec, loadIndex, originalIdx: idx };
    });
    normalized.sort((a: any, b: any) => a.loadIndex - b.loadIndex || a.originalIdx - b.originalIdx);

    const inferredCount = Math.max(
      normalized.length,
      ...normalized.map((n: any) => toFiniteNumber(n.sec?.loadCount) ?? 0),
      1
    );

    loadTimings = normalized.map(({ sec, loadIndex }: any) => {
      const processId = String(sec?.processId || `${defaultOrderId}__${loadIndex}`);
      const label =
        typeof sec?.label === 'string' && sec.label.trim()
          ? sec.label.trim()
          : buildLoadLabel(loadIndex, inferredCount, sec?.serviceLabel);
      return {
        processId,
        label,
        loadIndex,
        loadCount: inferredCount,
        stages: sec?.stages && typeof sec.stages === 'object' ? sec.stages : {},
      };
    });
  } else {
    const singleStages = opsDetails.stages ?? safeOrder.stages;
    if (singleStages && typeof singleStages === 'object' && Object.keys(singleStages).length > 0) {
      loadTimings = [
        {
          processId: defaultOrderId,
          label: buildLoadLabel(1, 1, safeOrder.serviceLabel || opsDetails.serviceLabel),
          loadIndex: 1,
          loadCount: 1,
          stages: singleStages,
        },
      ];
    }
  }

  addUniquePhotos(photos, seenPhotos, safeOrder.packagingPhotos);
  addUniquePhotos(photos, seenPhotos, safeOrder.packagingProof?.photos);
  addUniquePhotos(photos, seenPhotos, opsDetails.packagingPhotos);
  addUniquePhotos(photos, seenPhotos, opsDetails.packagingProof?.photos);

  const archivedVideoListCount = Math.max(
    Array.isArray(safeOrder.packagingVideos) ? safeOrder.packagingVideos.length : 0,
    Array.isArray(opsDetails.packagingVideos) ? opsDetails.packagingVideos.length : 0
  );

  const loadCount = Math.max(
    loadTimings.length,
    toFiniteNumber(safeOrder.loadCount) ?? 0,
    toFiniteNumber(opsDetails.loadCount) ?? 0,
    archivedVideoListCount,
    1
  );

  const defaultLabel = buildLoadLabel(1, loadCount, safeOrder.serviceLabel || opsDetails.serviceLabel);
  collectOrderVideos(videos, seenVideos, safeOrder.packagingVideos, defaultOrderId, defaultLabel);
  collectOrderVideos(videos, seenVideos, opsDetails.packagingVideos, defaultOrderId, defaultLabel);
  addUniqueVideo(videos, seenVideos, safeOrder.packagingProof?.videoUrl, defaultOrderId, defaultLabel);
  addUniqueVideo(videos, seenVideos, opsDetails.packagingProof?.videoUrl, defaultOrderId, defaultLabel);

  const totalGarments =
    toFiniteNumber(safeOrder.garmentCount) ??
    toFiniteNumber(opsDetails.garmentCount) ??
    toFiniteNumber(opsDetails.garments?.count);

  const totalBundles =
    toFiniteNumber(safeOrder.packagingProof?.bundles) ??
    toFiniteNumber(opsDetails.packagingProof?.bundles) ??
    toFiniteNumber(safeOrder.bundleCount) ??
    toFiniteNumber(opsDetails.bundleCount);

  return {
    isMultiLoad: loadCount > 1 || loadTimings.length > 1,
    loadCount,
    totalGarments,
    totalBundles,
    photos,
    videos,
    loadTimings,
  };
}
