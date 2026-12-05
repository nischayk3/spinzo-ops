import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PACKAGING_DRAFT_TTL_MS,
  addDraftPhoto,
  addScannedSeq,
  createEmptyPackagingDraft,
  hasPackagingDraftProgress,
  mergePackagingDraftPatch,
  packagingDraftKey,
  pruneStalePackagingDrafts,
  sanitizePackagingDraft,
  toggleScannedSeq,
} from '../packagingDraft';

describe('packagingDraft utilities', () => {
  it('scopes draft keys by processId when present and falls back to orderId', () => {
    expect(packagingDraftKey('ord-1', 'ord-1__wash_fold__2')).toBe('ord-1__wash_fold__2');
    expect(packagingDraftKey('ord-1', '  ord-1__load_1  ')).toBe('ord-1__load_1');
    expect(packagingDraftKey('ord-1', '')).toBe('ord-1');
    expect(packagingDraftKey('ord-1', undefined)).toBe('ord-1');
    expect(packagingDraftKey('ord-1', null)).toBe('ord-1');
  });

  it('detects progress accurately across untagging, media, bundles, step, and notes', () => {
    expect(hasPackagingDraftProgress(null)).toBe(false);
    expect(hasPackagingDraftProgress(createEmptyPackagingDraft(1000))).toBe(false);
    expect(hasPackagingDraftProgress({ scannedSeqs: [1] })).toBe(true);
    expect(hasPackagingDraftProgress({ photos: ['https://storage.example/p1.jpg'] })).toBe(true);
    expect(hasPackagingDraftProgress({ videoUrl: 'https://storage.example/v1.mp4' })).toBe(true);
    expect(hasPackagingDraftProgress({ bundles: 2 })).toBe(true);
    expect(hasPackagingDraftProgress({ step: 'evidence' })).toBe(true);
    expect(hasPackagingDraftProgress({ notes: 'Delicate silk' })).toBe(true);
    expect(hasPackagingDraftProgress({ photos: ['  '], videoUrl: ' ', bundles: 0, step: 'scan' })).toBe(false);
  });

  it('sanitizes scanned garment numbers, dedupes remote photo URLs, and clamps bundles', () => {
    const clean = sanitizePackagingDraft(
      {
        step: 'evidence',
        scannedSeqs: [3, 1, 1, 99, 0, -2, 2],
        photos: [' https://cdn/1.jpg ', 'https://cdn/1.jpg', '', 'https://cdn/2.jpg'],
        videoUrl: ' https://cdn/v.mp4 ',
        bundles: -5,
        updatedAt: 12345,
      },
      5
    );
    expect(clean.step).toBe('evidence');
    expect(clean.scannedSeqs).toEqual([1, 2, 3]);
    expect(clean.photos).toEqual(['https://cdn/1.jpg', 'https://cdn/2.jpg']);
    expect(clean.videoUrl).toBe('https://cdn/v.mp4');
    expect(clean.bundles).toBe(0);
    expect(clean.updatedAt).toBe(12345);
  });

  it('merges partial draft patches without losing previously saved untagging or uploaded URLs', () => {
    const step1 = mergePackagingDraftPatch(undefined, { scannedSeqs: [1, 2, 3], step: 'evidence' }, 100);
    const step2 = mergePackagingDraftPatch(
      step1,
      { photos: ['https://cdn/photo1.jpg'], videoUrl: 'https://cdn/video.mp4' },
      200
    );
    const step3 = mergePackagingDraftPatch(step2, { step: 'finalize', bundles: 3 }, 300);

    expect(step3).toEqual({
      step: 'finalize',
      scannedSeqs: [1, 2, 3],
      photos: ['https://cdn/photo1.jpg'],
      videoUrl: 'https://cdn/video.mp4',
      bundles: 3,
      updatedAt: 300,
    });
  });

  it('adds and toggles scanned sequences cleanly within garment bounds', () => {
    expect(addScannedSeq([1, 3], 2, 4)).toEqual([1, 2, 3]);
    expect(addScannedSeq([1, 3], 3, 4)).toEqual([1, 3]);
    expect(addScannedSeq([1, 3], 9, 4)).toEqual([1, 3]);
    expect(toggleScannedSeq([1, 2, 3], 2, 4)).toEqual([1, 3]);
    expect(toggleScannedSeq([1, 3], 2, 4)).toEqual([1, 2, 3]);
  });

  it('dedupes remote photo URLs on addDraftPhoto so uploaded media is never duplicated', () => {
    const first = addDraftPhoto([], 'https://cdn/a.jpg');
    const dup = addDraftPhoto(first, 'https://cdn/a.jpg');
    const second = addDraftPhoto(dup, 'https://cdn/b.jpg');
    expect(second).toEqual(['https://cdn/a.jpg', 'https://cdn/b.jpg']);
  });

  it('prunes stale or empty drafts while keeping active recent drafts', () => {
    const now = 1_000_000_000;
    const pruned = pruneStalePackagingDrafts(
      {
        fresh: {
          step: 'evidence',
          scannedSeqs: [1, 2],
          photos: ['https://cdn/a.jpg'],
          videoUrl: null,
          bundles: 0,
          updatedAt: now - 1000,
        },
        stale: {
          step: 'finalize',
          scannedSeqs: [1],
          photos: ['https://cdn/old.jpg'],
          videoUrl: 'https://cdn/old.mp4',
          bundles: 1,
          updatedAt: now - DEFAULT_PACKAGING_DRAFT_TTL_MS - 1,
        },
        empty: createEmptyPackagingDraft(now - 500),
      },
      now
    );

    expect(Object.keys(pruned)).toEqual(['fresh']);
  });
});
