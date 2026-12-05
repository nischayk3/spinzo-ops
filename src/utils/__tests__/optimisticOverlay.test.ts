import { describe, it, expect } from 'vitest';
import { OpsProcess, myInProgress } from '../opsProcess';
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
} from '../optimisticOverlay';

function makeProcess(overrides: Partial<OpsProcess> = {}): OpsProcess {
  return {
    id: 'p1',
    orderId: 'o1',
    steps: ['tagging', 'getting_washed', 'getting_dried', 'packaging'],
    currentIndex: 0,
    status: 'tagging',
    stages: {},
    garments: { labels: [], registered: [] },
    ...overrides,
  };
}

describe('optimisticOverlay', () => {
  describe('isIdempotentOpsError', () => {
    it('recognizes idempotent server already-done codes', () => {
      expect(isIdempotentOpsError('already_started')).toBe(true);
      expect(isIdempotentOpsError('already_completed')).toBe(true);
      expect(isIdempotentOpsError('already_claimed')).toBe(true);
      expect(isIdempotentOpsError('already_accepted')).toBe(true);
      expect(isIdempotentOpsError('already_added')).toBe(true);
      expect(isIdempotentOpsError('Stage already started by helper')).toBe(true);
    });

    it('rejects real validation and network errors', () => {
      expect(isIdempotentOpsError('machine_capacity_reached')).toBe(false);
      expect(isIdempotentOpsError('cycle_in_progress')).toBe(false);
      expect(isIdempotentOpsError('unauthorized')).toBe(false);
      expect(isIdempotentOpsError('request_failed')).toBe(false);
      expect(isIdempotentOpsError(null)).toBe(false);
      expect(isIdempotentOpsError(undefined)).toBe(false);
    });
  });

  describe('claim overlay', () => {
    it('creates a synthetic tagging process before the server doc exists and reconciles once server creates it', () => {
      const now = 1_700_000_000_000;
      const overlay = createClaimOverlay({
        opId: 'op1',
        orderId: 'o1',
        processId: 'o1',
        uid: 'h1',
        userName: 'Abdul',
        tokenNumber: '12',
        nowMs: now,
      });

      const rawMap = new Map<string, OpsProcess>();
      const overlays: Record<string, OptimisticProcessPatch> = { o1: overlay };

      const applied = applyProcessOverlays(rawMap, overlays, now + 100);
      expect(applied.processes).toHaveLength(1);
      expect(applied.processById.o1.status).toBe('tagging');
      expect(applied.processById.o1.stages.tagging?.assignee).toBe('h1');
      expect(myInProgress(applied.processById.o1, 'h1')).toBe(true);

      // Not reconciled while server doc hasn't arrived yet
      const rec1 = reconcileProcessOverlays(rawMap, overlays, now + 100);
      expect(rec1.removedIds).toEqual([]);
      expect(rec1.nextOverlays.o1).toBeDefined();

      // Reconciles as soon as server doc appears with tagging assignee
      rawMap.set(
        'o1',
        makeProcess({
          id: 'o1',
          orderId: 'o1',
          stages: { tagging: { assignee: 'h1', acceptedAt: now + 200, startedAt: now + 200 } },
        })
      );
      const rec2 = reconcileProcessOverlays(rawMap, overlays, now + 250);
      expect(rec2.removedIds).toEqual(['o1']);
      expect(Object.keys(rec2.nextOverlays)).toHaveLength(0);
    });
  });

  describe('acceptStep overlay', () => {
    it('sets acceptedAt without startedAt for machine steps, and sets both for hands-on steps', () => {
      const now = 1_700_000_000_000;
      const washProc = makeProcess({
        id: 'p_wash',
        currentIndex: 1,
        status: 'getting_washed',
        isPushedToMe: true,
        stages: {
          getting_washed: { assignee: 'h1', assignedBy: 'system_auto', assignedAt: now - 1000 },
        },
      });
      const washOverlay = createAcceptStepOverlay({
        opId: 'op_w',
        process: washProc,
        uid: 'h1',
        nowMs: now,
      });

      const patchedWash = washOverlay.patch(washProc);
      expect(patchedWash.isPushedToMe).toBe(false);
      expect(patchedWash.stages.getting_washed?.acceptedAt).toBe(now);
      expect(patchedWash.stages.getting_washed?.startedAt).toBeUndefined();

      const packProc = makeProcess({
        id: 'p_pack',
        currentIndex: 3,
        status: 'packaging',
        stages: {},
      });
      const packOverlay = createAcceptStepOverlay({
        opId: 'op_p',
        process: packProc,
        uid: 'h1',
        nowMs: now,
      });
      const patchedPack = packOverlay.patch(packProc);
      expect(patchedPack.stages.packaging?.assignee).toBe('h1');
      expect(patchedPack.stages.packaging?.acceptedAt).toBe(now);
      expect(patchedPack.stages.packaging?.startedAt).toBe(now);

      // Reconciles once server sets acceptedAt
      const rawMap = new Map<string, OpsProcess>([
        [
          'p_wash',
          {
            ...washProc,
            stages: {
              getting_washed: { assignee: 'h1', assignedBy: 'system_auto', acceptedAt: now + 50 },
            },
          },
        ],
      ]);
      const rec = reconcileProcessOverlays(rawMap, { p_wash: washOverlay }, now + 100);
      expect(rec.removedIds).toEqual(['p_wash']);
    });
  });

  describe('startStep overlay', () => {
    it('immediately populates startedAt and reconciles on server confirmation', () => {
      const now = 1_700_000_000_000;
      const washProc = makeProcess({
        id: 'p_wash',
        currentIndex: 1,
        status: 'getting_washed',
        stages: { getting_washed: { assignee: 'h1', acceptedAt: now - 5000 } },
      });
      const overlay = createStartStepOverlay({
        opId: 'op_start',
        process: washProc,
        uid: 'h1',
        nowMs: now,
      });

      const rawMap = new Map<string, OpsProcess>([['p_wash', washProc]]);
      const applied = applyProcessOverlays(rawMap, { p_wash: overlay }, now + 10);
      expect(applied.processById.p_wash.stages.getting_washed?.startedAt).toBe(now);

      // Not yet reconciled while server doc lacks startedAt
      expect(reconcileProcessOverlays(rawMap, { p_wash: overlay }, now + 100).removedIds).toEqual([]);

      // Server confirms startedAt
      rawMap.set('p_wash', {
        ...washProc,
        stages: { getting_washed: { assignee: 'h1', acceptedAt: now - 5000, startedAt: now + 120 } },
      });
      expect(reconcileProcessOverlays(rawMap, { p_wash: overlay }, now + 150).removedIds).toEqual(['p_wash']);
    });
  });

  describe('completeStep overlay', () => {
    it('advances currentIndex & status optimistically and reconciles when server advances or removes done doc', () => {
      const now = 1_700_000_000_000;
      const washProc = makeProcess({
        id: 'p_wash',
        currentIndex: 1,
        status: 'getting_washed',
        stages: { getting_washed: { assignee: 'h1', startedAt: now - 2_000_000 } },
      });
      const overlay = createCompleteStepOverlay({
        opId: 'op_comp',
        process: washProc,
        nowMs: now,
      });

      const patched = overlay.patch(washProc);
      expect(patched.currentIndex).toBe(2);
      expect(patched.status).toBe('getting_dried');
      expect(patched.stages.getting_washed?.completedAt).toBe(now);

      // Reconciles when server advances currentIndex
      const rawMap = new Map<string, OpsProcess>([
        ['p_wash', { ...washProc, currentIndex: 2, status: 'getting_dried' }],
      ]);
      expect(reconcileProcessOverlays(rawMap, { p_wash: overlay }, now + 50).removedIds).toEqual(['p_wash']);

      // Also reconciles when final step doc is removed from `where('status', '!=', 'done')` snapshot
      expect(reconcileProcessOverlays(new Map(), { p_wash: overlay }, now + 50).removedIds).toEqual(['p_wash']);
    });
  });

  describe('markChemicalAdded overlay', () => {
    it('marks detergentAddedAt and softenerAddedAt optimistically and reconciles independently', () => {
      const now = 1_700_000_000_000;
      const washProc = makeProcess({
        id: 'p_wash',
        currentIndex: 1,
        status: 'getting_washed',
        stages: { getting_washed: { assignee: 'h1', startedAt: now - 200_000 } },
      });

      const detOverlay = createMarkChemicalAddedOverlay({
        opId: 'op_det',
        process: washProc,
        chemical: 'detergent',
        nowMs: now,
      });
      expect(detOverlay.patch(washProc).stages.getting_washed?.detergentAddedAt).toBe(now);
      expect(detOverlay.patch(washProc).stages.getting_washed?.softenerAddedAt).toBeUndefined();

      const softOverlay = createMarkChemicalAddedOverlay({
        opId: 'op_soft',
        process: washProc,
        chemical: 'softener',
        nowMs: now,
      });
      expect(softOverlay.patch(washProc).stages.getting_washed?.softenerAddedAt).toBe(now);

      const rawMap = new Map<string, OpsProcess>([
        [
          'p_wash',
          {
            ...washProc,
            stages: { getting_washed: { assignee: 'h1', startedAt: now - 200_000, detergentAddedAt: now + 50 } },
          },
        ],
      ]);
      expect(reconcileProcessOverlays(rawMap, { p_wash: detOverlay }, now + 60).removedIds).toEqual(['p_wash']);
      expect(reconcileProcessOverlays(rawMap, { p_wash: softOverlay }, now + 60).removedIds).toEqual([]);
    });
  });

  describe('submitTagging & completePackaging overlays', () => {
    it('submits tagging optimistically and reconciles on currentIndex advance', () => {
      const now = 1_700_000_000_000;
      const tagProc = makeProcess({
        id: 'p_tag',
        currentIndex: 0,
        status: 'tagging',
        stages: { tagging: { assignee: 'h1', startedAt: now - 10_000 } },
      });
      const overlay = createSubmitTaggingOverlay({ opId: 'op_tag', process: tagProc, nowMs: now });
      const patched = overlay.patch(tagProc);
      expect(patched.currentIndex).toBe(1);
      expect(patched.status).toBe('getting_washed');
      expect(patched.stages.tagging?.completedAt).toBe(now);
      expect(patched.garments.submittedAt).toBe(now);

      const rawMap = new Map<string, OpsProcess>([
        ['p_tag', { ...tagProc, currentIndex: 1, status: 'getting_washed' }],
      ]);
      expect(reconcileProcessOverlays(rawMap, { p_tag: overlay }, now + 50).removedIds).toEqual(['p_tag']);
    });

    it('completes packaging optimistically with bundles and reconciles when doc leaves active snapshot', () => {
      const now = 1_700_000_000_000;
      const packProc = makeProcess({
        id: 'p_pack',
        currentIndex: 3,
        status: 'packaging',
        stages: { packaging: { assignee: 'h1', startedAt: now - 10_000 } },
      });
      const overlay = createCompletePackagingOverlay({
        opId: 'op_pkg',
        process: packProc,
        qualityMedia: { photos: ['https://example.com/a.jpg'] },
        bundles: 2,
        nowMs: now,
      });

      const patched = overlay.patch(packProc);
      expect(patched.status).toBe('done');
      expect(patched.stages.packaging?.completedAt).toBe(now);
      expect(patched.stages.packaging?.qualityProof?.bundles).toBe(2);
      expect(myInProgress(patched, 'h1')).toBe(false);

      // Removed from `where('status', '!=', 'done')` snapshot -> reconciled!
      expect(reconcileProcessOverlays(new Map(), { p_pack: overlay }, now + 100).removedIds).toEqual(['p_pack']);
    });
  });

  describe('TTL expiration', () => {
    it('automatically expires stale overlays after safety TTL and falls back to server truth', () => {
      const now = 1_700_000_000_000;
      const washProc = makeProcess({
        id: 'p_wash',
        currentIndex: 1,
        status: 'getting_washed',
        stages: { getting_washed: { assignee: 'h1', acceptedAt: now - 1000 } },
      });
      const overlay = createStartStepOverlay({
        opId: 'op_ttl',
        process: washProc,
        uid: 'h1',
        nowMs: now,
      });

      const rawMap = new Map<string, OpsProcess>([['p_wash', washProc]]);
      const expiredTime = now + DEFAULT_OPTIMISTIC_TTL_MS + 1;

      // applyProcessOverlays ignores expired overlay immediately
      const applied = applyProcessOverlays(rawMap, { p_wash: overlay }, expiredTime);
      expect(applied.processById.p_wash.stages.getting_washed?.startedAt).toBeUndefined();

      // reconcileProcessOverlays removes expired overlay
      const rec = reconcileProcessOverlays(rawMap, { p_wash: overlay }, expiredTime);
      expect(rec.removedIds).toEqual(['p_wash']);
      expect(Object.keys(rec.nextOverlays)).toHaveLength(0);
    });
  });
});
