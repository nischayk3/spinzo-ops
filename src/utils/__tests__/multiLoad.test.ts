import { describe, it, expect } from 'vitest';
import {
  aggregateMultiLoadOrder,
  buildMultiLoadPipelines,
  buildPipelinesFromOrderTimings,
  formatLoadBadge,
  resolveParentOrderId,
  sortSplitProcesses,
} from '../multiLoad';
import type { OpsProcess } from '../opsProcess';

describe('aggregateMultiLoadOrder', () => {
  it('handles a single-load live order', () => {
    const order = {
      id: 'ord_100',
      serviceLabel: 'Wash & Fold',
    };
    const processes = [
      {
        id: 'ord_100',
        orderId: 'ord_100',
        loadIndex: 1,
        loadCount: 1,
        serviceLabel: 'Wash & Fold',
        garments: { count: 12 },
        stages: {
          tagging: { startedAt: 1000, completedAt: 2000 },
          packaging: {
            startedAt: 3000,
            completedAt: 4000,
            qualityProof: {
              photos: ['https://cdn/p1.jpg', 'https://cdn/p2.jpg'],
              videoUrl: 'https://cdn/v1.mp4',
              bundles: 2,
            },
          },
        },
      },
    ];

    const res = aggregateMultiLoadOrder(order, processes);
    expect(res.isMultiLoad).toBe(false);
    expect(res.loadCount).toBe(1);
    expect(res.totalGarments).toBe(12);
    expect(res.totalBundles).toBe(2);
    expect(res.photos).toEqual(['https://cdn/p1.jpg', 'https://cdn/p2.jpg']);
    expect(res.videos).toEqual([
      { url: 'https://cdn/v1.mp4', processId: 'ord_100', label: 'Wash & Fold' },
    ]);
    expect(res.loadTimings).toHaveLength(1);
    expect(res.loadTimings[0].loadIndex).toBe(1);
    expect(res.loadTimings[0].stages.tagging).toBeDefined();
  });

  it('aggregates a 2-load order across sibling processes and sorts timings by loadIndex', () => {
    const order = {
      id: 'ord_200',
      packagingPhotos: ['https://cdn/shared.jpg', 'https://cdn/p1.jpg'],
    };
    // Intentionally pass out-of-order sibling processes
    const processes = [
      {
        id: 'ord_200__2',
        orderId: 'ord_200',
        loadIndex: 2,
        loadCount: 2,
        serviceLabel: 'Wash & Iron',
        garments: { count: 8 },
        stages: {
          getting_washed: { startedAt: 2000, completedAt: 3000 },
          packaging: {
            qualityProof: {
              photos: ['https://cdn/p2.jpg'],
              videoUrl: 'https://cdn/v2.mp4',
              bundles: 1,
            },
          },
        },
      },
      {
        id: 'ord_200__1',
        orderId: 'ord_200',
        loadIndex: 1,
        loadCount: 2,
        serviceLabel: 'Wash & Fold',
        garments: { count: 14 },
        stages: {
          getting_washed: { startedAt: 1000, completedAt: 1500 },
          packaging: {
            qualityProof: {
              photos: ['https://cdn/p1.jpg'],
              videoUrl: 'https://cdn/v1.mp4',
              bundles: 2,
            },
          },
        },
      },
    ];

    const res = aggregateMultiLoadOrder(order, processes);
    expect(res.isMultiLoad).toBe(true);
    expect(res.loadCount).toBe(2);
    expect(res.totalGarments).toBe(22);
    expect(res.totalBundles).toBe(3);
    // Deduplicated photos preserving order
    expect(res.photos).toEqual(['https://cdn/p1.jpg', 'https://cdn/p2.jpg', 'https://cdn/shared.jpg']);
    expect(res.videos).toEqual([
      { url: 'https://cdn/v1.mp4', processId: 'ord_200__1', label: 'Load 1/2 · Wash & Fold' },
      { url: 'https://cdn/v2.mp4', processId: 'ord_200__2', label: 'Load 2/2 · Wash & Iron' },
    ]);
    expect(res.loadTimings).toHaveLength(2);
    expect(res.loadTimings[0].processId).toBe('ord_200__1');
    expect(res.loadTimings[0].loadIndex).toBe(1);
    expect(res.loadTimings[1].processId).toBe('ord_200__2');
    expect(res.loadTimings[1].loadIndex).toBe(2);
  });

  it('aggregates a 3-load order producing 3 separate load timing sections', () => {
    const order = { id: 'ord_300' };
    const processes = [
      {
        id: 'ord_300__3',
        orderId: 'ord_300',
        garments: { count: 5 },
        stages: {
          packaging: { qualityProof: { photos: ['https://cdn/3.jpg'], videoUrl: 'https://cdn/v3.mp4', bundles: 1 } },
        },
      },
      {
        id: 'ord_300__1',
        orderId: 'ord_300',
        garments: { count: 10 },
        stages: {
          packaging: { qualityProof: { photos: ['https://cdn/1.jpg'], videoUrl: 'https://cdn/v1.mp4', bundles: 2 } },
        },
      },
      {
        id: 'ord_300__2',
        orderId: 'ord_300',
        garments: { count: 7 },
        stages: {
          packaging: { qualityProof: { photos: ['https://cdn/2.jpg'], videoUrl: 'https://cdn/v2.mp4', bundles: 1 } },
        },
      },
    ];

    const res = aggregateMultiLoadOrder(order, processes);
    expect(res.isMultiLoad).toBe(true);
    expect(res.loadCount).toBe(3);
    expect(res.totalGarments).toBe(22);
    expect(res.totalBundles).toBe(4);
    expect(res.videos.map((v) => v.label)).toEqual(['Load 1/3', 'Load 2/3', 'Load 3/3']);
    expect(res.loadTimings).toHaveLength(3);
    expect(res.loadTimings.map((t) => t.loadIndex)).toEqual([1, 2, 3]);
  });

  it('falls back to archived order fields when orderProcesses is empty', () => {
    const archivedOrder = {
      id: 'ord_arch',
      garmentCount: 18,
      packagingPhotos: ['https://cdn/a1.jpg', 'https://cdn/a2.jpg'],
      opsDetails: {
        packagingPhotos: ['https://cdn/a2.jpg', 'https://cdn/a3.jpg'],
        packagingProof: {
          bundles: 3,
          videoUrl: 'https://cdn/fallback.mp4',
        },
        packagingVideos: [
          { url: 'https://cdn/load1.mp4', processId: 'ord_arch__1', label: 'Load 1/2' },
          { url: 'https://cdn/load2.mp4', processId: 'ord_arch__2', label: 'Load 2/2' },
        ],
        loadTimings: [
          { processId: 'ord_arch__2', label: 'Load 2/2', loadIndex: 2, loadCount: 2, stages: { tagging: { completedAt: 2 } } },
          { processId: 'ord_arch__1', label: 'Load 1/2', loadIndex: 1, loadCount: 2, stages: { tagging: { completedAt: 1 } } },
        ],
      },
    };

    const res = aggregateMultiLoadOrder(archivedOrder, []);
    expect(res.isMultiLoad).toBe(true);
    expect(res.loadCount).toBe(2);
    expect(res.totalGarments).toBe(18);
    expect(res.totalBundles).toBe(3);
    expect(res.photos).toEqual(['https://cdn/a1.jpg', 'https://cdn/a2.jpg', 'https://cdn/a3.jpg']);
    expect(res.videos).toHaveLength(3);
    expect(res.videos[0]).toEqual({ url: 'https://cdn/load1.mp4', processId: 'ord_arch__1', label: 'Load 1/2' });
    expect(res.videos[1]).toEqual({ url: 'https://cdn/load2.mp4', processId: 'ord_arch__2', label: 'Load 2/2' });
    expect(res.loadTimings).toHaveLength(2);
    expect(res.loadTimings[0].loadIndex).toBe(1);
    expect(res.loadTimings[1].loadIndex).toBe(2);
  });

  it('handles empty archived single-load order gracefully', () => {
    const res = aggregateMultiLoadOrder({ id: 'ord_empty' }, []);
    expect(res.isMultiLoad).toBe(false);
    expect(res.loadCount).toBe(1);
    expect(res.totalGarments).toBeNull();
    expect(res.totalBundles).toBeNull();
    expect(res.photos).toEqual([]);
    expect(res.videos).toEqual([]);
    expect(res.loadTimings).toEqual([]);
  });

  it('detects multi-load delivered orders from Firestore object-map loadTimings with 0 live processes', () => {
    const deliveredOrder = {
      id: 'ord_deliv_map',
      status: 'delivered',
      garmentCount: 24,
      opsDetails: {
        loadTimings: {
          ord_deliv_map__load_3: {
            label: 'Wash & Fold',
            serviceType: 'wash_fold',
            loadIndex: 3,
            loadCount: 3,
            garmentCount: 8,
            stages: {
              tagging: { assigneeName: 'Ravi', completedAt: 1000 },
              packaging: { assigneeName: 'Amit', completedAt: 5000 },
            },
          },
          ord_deliv_map__load_1: {
            label: 'Wash & Fold',
            serviceType: 'wash_fold',
            loadIndex: 1,
            loadCount: 3,
            garmentCount: 8,
            stages: {
              tagging: { assigneeName: 'Ravi', completedAt: 900 },
              packaging: { assigneeName: 'Sita', completedAt: 4500 },
            },
          },
          ord_deliv_map__load_2: {
            label: 'Wash & Fold',
            serviceType: 'wash_fold',
            loadIndex: 2,
            loadCount: 3,
            garmentCount: 8,
            stages: {
              tagging: { assigneeName: 'Ravi', completedAt: 950 },
              packaging: { assigneeName: 'Sita', completedAt: 4800 },
            },
          },
        },
      },
    };

    const res = aggregateMultiLoadOrder(deliveredOrder, []);
    expect(res.isMultiLoad).toBe(true);
    expect(res.loadCount).toBe(3);
    expect(res.totalGarments).toBe(24);
    expect(res.loadTimings.map((t) => t.loadIndex)).toEqual([1, 2, 3]);
    expect(res.loadTimings[0].label).toBe('Load 1/3 · Wash & Fold');
  });
});

describe('multiLoad pipeline helpers', () => {
  it('resolves parentOrderId before orderId and id prefix', () => {
    expect(resolveParentOrderId({ id: 'ord1__wash__2', orderId: 'ord1__wash__2', parentOrderId: 'ord1' })).toBe('ord1');
    expect(resolveParentOrderId({ id: 'ord2__load_1', orderId: 'ord2' })).toBe('ord2');
    expect(resolveParentOrderId({ id: 'ord3__load_2' })).toBe('ord3');
    expect(resolveParentOrderId(null)).toBe('');
  });

  it('sorts split processes by loadIndex ascending and formats badges', () => {
    const sorted = sortSplitProcesses([
      { id: 'o__3', loadIndex: 3 },
      { id: 'o__1', loadIndex: 1 },
      { id: 'o__2', loadIndex: 2 },
    ]);
    expect(sorted.map(p => p.id)).toEqual(['o__1', 'o__2', 'o__3']);
    expect(formatLoadBadge(2, 3, 'Wash & Iron')).toBe('Load 2/3 · Wash & Iron');
    expect(formatLoadBadge(1, 3)).toBe('Load 1/3');
  });

  it('builds full stage pipelines for all 3 split loads with state, assignee, machine, and timings', () => {
    const steps = ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'];
    const procs: OpsProcess[] = [
      {
        id: 'ord_18kg__load_3',
        orderId: 'ord_18kg',
        parentOrderId: 'ord_18kg',
        serviceType: 'wash_iron',
        serviceLabel: 'Wash & Iron',
        steps,
        currentIndex: 0,
        status: 'tagging',
        loadIndex: 3,
        loadCount: 3,
        siblingCount: 3,
        stages: {
          tagging: { queuedAt: 1000 },
        },
        garments: { count: 6 },
      },
      {
        id: 'ord_18kg__load_1',
        orderId: 'ord_18kg',
        parentOrderId: 'ord_18kg',
        serviceType: 'wash_iron',
        serviceLabel: 'Wash & Iron',
        steps,
        currentIndex: 5,
        status: 'done',
        loadIndex: 1,
        loadCount: 3,
        siblingCount: 3,
        stages: {
          tagging: { assigneeName: 'Ravi', completedAt: 2000, acceptToCompleteMin: 4 },
          getting_washed: { assigneeName: 'Ravi', machineName: 'Washer 1', completedAt: 3000, startToCompleteMin: 36 },
          getting_dried: { assigneeName: 'Amit', machineName: 'Dryer 1', completedAt: 4000, startToCompleteMin: 40 },
          getting_ironed: { assigneeName: 'Sita', completedAt: 5000, acceptToCompleteMin: 15 },
          packaging: { assigneeName: 'Ravi', completedAt: 6000, acceptToCompleteMin: 5 },
        },
        garments: { count: 8 },
      },
      {
        id: 'ord_18kg__load_2',
        orderId: 'ord_18kg',
        parentOrderId: 'ord_18kg',
        serviceType: 'wash_iron',
        serviceLabel: 'Wash & Iron',
        steps,
        currentIndex: 1,
        status: 'getting_washed',
        loadIndex: 2,
        loadCount: 3,
        siblingCount: 3,
        stages: {
          tagging: { assigneeName: 'Ravi', completedAt: 2100, acceptToCompleteMin: 5 },
          getting_washed: { assigneeName: 'Amit', machineName: 'Washer 2', startedAt: 2500 },
        },
        garments: { count: 7 },
      },
    ];

    const pipelines = buildMultiLoadPipelines(procs);
    expect(pipelines).toHaveLength(3);
    expect(pipelines.map(p => p.loadTag)).toEqual(['Load 1/3', 'Load 2/3', 'Load 3/3']);

    // Load 1: all 5 stages done
    expect(pipelines[0].isDone).toBe(true);
    expect(pipelines[0].currentStepLabel).toBe('Done');
    expect(pipelines[0].stages).toHaveLength(5);
    expect(pipelines[0].stages.every(s => s.state === 'done')).toBe(true);

    // Load 2: tagging done, washing active (Washer 2, Amit), drying/ironing/packaging pending
    expect(pipelines[1].isDone).toBe(false);
    expect(pipelines[1].currentStep).toBe('getting_washed');
    expect(pipelines[1].currentStepLabel).toBe('Washing');
    expect(pipelines[1].currentAssigneeName).toBe('Amit');
    expect(pipelines[1].currentMachineName).toBe('Washer 2');
    expect(pipelines[1].stages.map(s => s.state)).toEqual([
      'done',
      'active',
      'pending',
      'pending',
      'pending',
    ]);

    // Load 3: tagging active (unassigned), remaining 4 stages pending
    expect(pipelines[2].currentStep).toBe('tagging');
    expect(pipelines[2].currentStepLabel).toBe('Tagging');
    expect(pipelines[2].stages.map(s => s.state)).toEqual([
      'active',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
  });
});

describe('buildPipelinesFromOrderTimings', () => {
  it('reconstructs sorted 3-load pipelines from Firestore object-map order.loadTimings with durations & assignees', () => {
    const t0 = 1_700_000_000_000;
    const deliveredOrder = {
      id: 'ord_hist_3',
      status: 'delivered',
      loadTimings: {
        ord_hist_3__load_2: {
          label: 'Wash & Iron',
          serviceType: 'wash_iron',
          loadIndex: 2,
          loadCount: 3,
          garmentCount: 9,
          stages: {
            tagging: { assigneeName: 'Ravi', startedAt: t0, completedAt: t0 + 4 * 60_000 },
            getting_washed: {
              assigneeName: 'Amit',
              machineName: 'Washer 2',
              acceptedAt: t0 + 5 * 60_000,
              startedAt: t0 + 7 * 60_000,
              completedAt: t0 + 43 * 60_000,
            },
            packaging: { assigneeName: 'Sita', completedAt: t0 + 90 * 60_000, acceptToCompleteMin: 6 },
          },
        },
        ord_hist_3__load_1: {
          label: 'Wash & Iron',
          serviceType: 'wash_iron',
          loadIndex: 1,
          loadCount: 3,
          garmentCount: 10,
          stages: {
            tagging: { assigneeName: 'Ravi', completedAt: t0 + 3 * 60_000, acceptToCompleteMin: 3 },
            getting_washed: {
              assigneeName: 'Ravi',
              machineName: 'Washer 1',
              completedAt: t0 + 40 * 60_000,
              startToCompleteMin: 35,
            },
            getting_dried: {
              assigneeName: 'Amit',
              machineName: 'Dryer 1',
              completedAt: t0 + 82 * 60_000,
              startToCompleteMin: 40,
            },
            packaging: { assigneeName: 'Sita', completedAt: t0 + 88 * 60_000, acceptToCompleteMin: 5 },
          },
        },
        ord_hist_3__load_3: {
          label: 'Wash & Iron',
          serviceType: 'wash_iron',
          loadIndex: 3,
          loadCount: 3,
          garmentCount: 7,
          stages: {
            tagging: { assigneeName: 'Ravi', completedAt: t0 + 5 * 60_000 },
            packaging: { assigneeName: 'Sita', completedAt: t0 + 95 * 60_000 },
          },
        },
      },
    };

    const pipelines = buildPipelinesFromOrderTimings(deliveredOrder);
    expect(pipelines).toHaveLength(3);
    expect(pipelines.map((p) => p.loadTag)).toEqual(['Load 1/3', 'Load 2/3', 'Load 3/3']);
    expect(pipelines.every((p) => p.isDone)).toBe(true);
    expect(pipelines.every((p) => p.currentStepLabel === 'Done')).toBe(true);

    // Load 1 stages preserve canonical order and who-did-what
    expect(pipelines[0].stages.map((s) => s.step)).toEqual([
      'tagging',
      'getting_washed',
      'getting_dried',
      'packaging',
    ]);
    expect(pipelines[0].stages[1].assigneeName).toBe('Ravi');
    expect(pipelines[0].stages[1].machineName).toBe('Washer 1');
    expect(pipelines[0].stages[1].startToCompleteMin).toBe(35);
    expect(pipelines[0].garmentCount).toBe(10);

    // Load 2 computes durationMs, startToCompleteMin, and acceptToCompleteMin from timestamps
    const wash2 = pipelines[1].stages.find((s) => s.step === 'getting_washed');
    expect(wash2?.assigneeName).toBe('Amit');
    expect(wash2?.machineName).toBe('Washer 2');
    expect(wash2?.durationMs).toBe(36 * 60_000);
    expect(wash2?.startToCompleteMin).toBe(36);
    expect(wash2?.acceptToCompleteMin).toBe(38);
  });

  it('reconstructs pipelines from array opsDetails.loadTimings', () => {
    const order = {
      id: 'ord_arr_2',
      status: 'ready',
      opsDetails: {
        loadTimings: [
          {
            processId: 'ord_arr_2__2',
            label: 'Load 2/2 · Wash & Fold',
            loadIndex: 2,
            loadCount: 2,
            stages: {
              tagging: { assigneeName: 'Kiran', completedAt: 2000 },
              packaging: { assigneeName: 'Kiran', completedAt: 6000 },
            },
          },
          {
            processId: 'ord_arr_2__1',
            label: 'Load 1/2 · Wash & Fold',
            loadIndex: 1,
            loadCount: 2,
            stages: {
              tagging: { assigneeName: 'Ravi', completedAt: 1000 },
              packaging: { assigneeName: 'Ravi', completedAt: 5000 },
            },
          },
        ],
      },
    };

    const pipelines = buildPipelinesFromOrderTimings(order);
    expect(pipelines).toHaveLength(2);
    expect(pipelines.map((p) => p.loadTag)).toEqual(['Load 1/2', 'Load 2/2']);
    expect(pipelines[0].stages[0].assigneeName).toBe('Ravi');
    expect(pipelines[1].stages[0].assigneeName).toBe('Kiran');
  });

  it('falls back to single-load stageTimings and normalizes legacy step aliases', () => {
    const order = {
      id: 'ord_single_hist',
      status: 'delivered',
      garmentCount: 11,
      opsDetails: {
        stageTimings: {
          tagging: { assigneeName: 'Ravi', completedAt: 1000, acceptToCompleteMin: 4 },
          wash: { assigneeName: 'Amit', machineName: 'Washer 1', completedAt: 3000, startToCompleteMin: 35 },
          drying: { assigneeName: 'Amit', machineName: 'Dryer 2', completedAt: 5000, startToCompleteMin: 40 },
          ironing: { assigneeName: 'Sita', completedAt: 7000, acceptToCompleteMin: 18 },
          packaging: { assigneeName: 'Sita', completedAt: 8000, acceptToCompleteMin: 5 },
        },
      },
    };

    const pipelines = buildPipelinesFromOrderTimings(order);
    expect(pipelines).toHaveLength(1);
    expect(pipelines[0].loadTag).toBe('Load 1/1');
    expect(pipelines[0].isDone).toBe(true);
    expect(pipelines[0].garmentCount).toBe(11);
    expect(pipelines[0].stages.map((s) => s.step)).toEqual([
      'tagging',
      'getting_washed',
      'getting_dried',
      'getting_ironed',
      'packaging',
    ]);
    expect(pipelines[0].stages[1].machineName).toBe('Washer 1');
    expect(pipelines[0].stages[3].assigneeName).toBe('Sita');
  });

  it('returns empty array when order has no timing records', () => {
    expect(buildPipelinesFromOrderTimings(null)).toEqual([]);
    expect(buildPipelinesFromOrderTimings({ id: 'ord_none', status: 'delivered' })).toEqual([]);
  });
});
