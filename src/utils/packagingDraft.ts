export type PackagingWizardStep = 'scan' | 'evidence' | 'finalize' | 'print';

export interface PackagingDraft {
  step: PackagingWizardStep;
  scannedSeqs: number[];
  photos: string[];
  videoUrl: string | null;
  bundles: number;
  notes?: string;
  updatedAt: number;
}

const VALID_STEPS: ReadonlySet<PackagingWizardStep> = new Set([
  'scan',
  'evidence',
  'finalize',
  'print',
]);

export const DEFAULT_PACKAGING_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Stable draft storage key scoped per load (processId) when available,
 * falling back to orderId for single-process orders.
 */
export function packagingDraftKey(orderId: string, processId?: string | null): string {
  const proc = typeof processId === 'string' ? processId.trim() : '';
  if (proc) return proc;
  return typeof orderId === 'string' ? orderId.trim() : '';
}

export function createEmptyPackagingDraft(now: number = Date.now()): PackagingDraft {
  return {
    step: 'scan',
    scannedSeqs: [],
    photos: [],
    videoUrl: null,
    bundles: 0,
    updatedAt: now,
  };
}

function normalizeScannedSeqs(seqs: unknown, totalGarments?: number): number[] {
  if (!Array.isArray(seqs)) return [];
  const max =
    typeof totalGarments === 'number' && Number.isFinite(totalGarments) && totalGarments > 0
      ? Math.floor(totalGarments)
      : null;
  const unique = new Set<number>();
  for (const val of seqs) {
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    const n = Math.floor(val);
    if (n < 1) continue;
    if (max !== null && n > max) continue;
    unique.add(n);
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function normalizePhotos(photos: unknown): string[] {
  if (!Array.isArray(photos)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of photos) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeVideoUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed ? trimmed : null;
}

function normalizeBundles(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  return Math.max(0, Math.floor(val));
}

export function sanitizePackagingDraft(
  draft: Partial<PackagingDraft> | null | undefined,
  totalGarments?: number
): PackagingDraft {
  if (!draft || typeof draft !== 'object') {
    return createEmptyPackagingDraft(0);
  }
  const step: PackagingWizardStep =
    draft.step && VALID_STEPS.has(draft.step) ? draft.step : 'scan';
  const scannedSeqs = normalizeScannedSeqs(draft.scannedSeqs, totalGarments);
  const photos = normalizePhotos(draft.photos);
  const videoUrl = normalizeVideoUrl(draft.videoUrl);
  const bundles = normalizeBundles(draft.bundles);
  const notes = typeof draft.notes === 'string' && draft.notes.trim() ? draft.notes : undefined;
  const updatedAt =
    typeof draft.updatedAt === 'number' && Number.isFinite(draft.updatedAt)
      ? draft.updatedAt
      : 0;

  return {
    step,
    scannedSeqs,
    photos,
    videoUrl,
    bundles,
    ...(notes !== undefined ? { notes } : {}),
    updatedAt,
  };
}

export function hasPackagingDraftProgress(
  draft: Partial<PackagingDraft> | null | undefined
): boolean {
  if (!draft || typeof draft !== 'object') return false;
  if (Array.isArray(draft.scannedSeqs) && draft.scannedSeqs.length > 0) return true;
  if (Array.isArray(draft.photos) && draft.photos.some(p => typeof p === 'string' && p.trim().length > 0)) {
    return true;
  }
  if (typeof draft.videoUrl === 'string' && draft.videoUrl.trim().length > 0) return true;
  if (typeof draft.bundles === 'number' && Number.isFinite(draft.bundles) && draft.bundles > 0) return true;
  if (typeof draft.notes === 'string' && draft.notes.trim().length > 0) return true;
  if (draft.step && draft.step !== 'scan' && VALID_STEPS.has(draft.step)) return true;
  return false;
}

export function mergePackagingDraftPatch(
  prev: PackagingDraft | undefined,
  patch: Partial<PackagingDraft>,
  now: number = Date.now()
): PackagingDraft {
  const base = prev ? sanitizePackagingDraft(prev) : createEmptyPackagingDraft(now);
  return sanitizePackagingDraft(
    {
      ...base,
      ...patch,
      updatedAt: patch.updatedAt ?? now,
    },
    undefined
  );
}

export function addScannedSeq(
  scannedSeqs: number[],
  seq: number,
  totalGarments: number
): number[] {
  const max = Math.max(0, Math.floor(totalGarments));
  const n = Math.floor(seq);
  if (!Number.isFinite(n) || n < 1 || (max > 0 && n > max)) {
    return normalizeScannedSeqs(scannedSeqs, max || undefined);
  }
  return normalizeScannedSeqs([...scannedSeqs, n], max || undefined);
}

export function toggleScannedSeq(
  scannedSeqs: number[],
  seq: number,
  totalGarments: number
): number[] {
  const normalized = normalizeScannedSeqs(scannedSeqs, totalGarments > 0 ? totalGarments : undefined);
  const n = Math.floor(seq);
  if (normalized.includes(n)) {
    return normalized.filter(x => x !== n);
  }
  return addScannedSeq(normalized, n, totalGarments);
}

export function addDraftPhoto(photos: string[], url: string): string[] {
  return normalizePhotos([...photos, url]);
}

export function pruneStalePackagingDrafts(
  drafts: Record<string, PackagingDraft>,
  now: number = Date.now(),
  maxAgeMs: number = DEFAULT_PACKAGING_DRAFT_TTL_MS
): Record<string, PackagingDraft> {
  const next: Record<string, PackagingDraft> = {};
  for (const [key, draft] of Object.entries(drafts || {})) {
    if (!key || !draft || typeof draft !== 'object') continue;
    const age = now - (typeof draft.updatedAt === 'number' ? draft.updatedAt : 0);
    if (age <= maxAgeMs && hasPackagingDraftProgress(draft)) {
      next[key] = sanitizePackagingDraft(draft);
    }
  }
  return next;
}
