import { describe, it, expect } from 'vitest';
import {
  buildFloorWorkloadReport,
  normalizeWorkloadService,
  extractShoeCountFromItem,
} from '../floorWorkload';
import type { FeedOrder } from '../orderFeed';
import type { OpsProcess } from '../opsProcess';

// Helper to create an IST timestamp for YYYY-MM-DD at 10:00 AM IST (+05:30)
const istMs = (dateStr: string, hour = 10): number =>
  Date.parse(`${dateStr}T${String(hour).padStart(2, '0')}:00:00+05:30`);

const makeOrder = (overrides: Partial<FeedOrder> & { id: string }): FeedOrder => ({
  userId: 'u1',
  status: 'processing',
  customerName: 'Test Customer',
  items: [],
  ...overrides,
});

const makeProc = (
  overrides: Partial<OpsProcess> & { id: string; orderId: string }
): OpsProcess => ({
  steps: ['tagging', 'getting_washed', 'getting_dried', 'packaging'],
  currentIndex: 1,
  status: 'getting_washed',
  stages: {
    tagging: { completedAt: istMs('2026-11-27', 10) },
  },
  garments: { count: 15, labels: [], registered: [] },
  ...overrides,
});

describe('floorWorkload', () => {
  it('normalizes all SpinZo service types accurately', () => {
    expect(normalizeWorkloadService('wash_fold')).toBe('wash_fold');
    expect(normalizeWorkloadService('wash_iron')).toBe('wash_iron');
    expect(normalizeWorkloadService('ironing', 'Steam Iron')).toBe('ironing');
    expect(normalizeWorkloadService('premium_laundry')).toBe('premium_laundry');
    expect(normalizeWorkloadService('blanket_wash_double')).toBe('blanket_wash');
    expect(normalizeWorkloadService('shoe_clean')).toBe('shoe_clean');
  });

  it('extracts shoe counts from shoeItems, shoeCount, and fallback quantity', () => {
    expect(
      extractShoeCountFromItem({
        serviceId: 'shoe_clean',
        shoeItems: [
          { type: 'sneaker', name: 'Sneaker', quantity: 2, price: 299 },
          { type: 'leather', name: 'Leather', quantity: 1, price: 399 },
        ],
      })
    ).toBe(3);
    expect(extractShoeCountFromItem({ serviceId: 'shoe_clean', shoeCount: 4 })).toBe(4);
    expect(extractShoeCountFromItem({ serviceId: 'shoe_clean' })).toBe(1);
  });

  it('computes Today vs Pending snapshot matching the supervisor notebook rules', () => {
    const today = '2026-11-27';
    const yesterday = '2026-11-26';
    const twoDaysAgo = '2026-11-25';

    const orders: FeedOrder[] = [
      // 1. Yesterday Wash & Iron (2 loads > 8kg): L1 waiting at ironing (16 pcs), L2 tagged & NOT washed yet (14 pcs)
      makeOrder({
        id: 'ord_wi_yest',
        status: 'processing',
        pickedUpAt: istMs(yesterday, 11),
        customerName: 'Ramesh',
        tokens: { wash_iron__L1: 'B101', wash_iron__L2: 'B102' },
      }),
      // 2. Today Wash & Fold (1 load, 20 pcs): tagged & currently IN WASHER (startedAt set)
      makeOrder({
        id: 'ord_wf_today',
        status: 'processing',
        pickedUpAt: istMs(today, 9),
        customerName: 'Anita',
        tokenNumber: '108',
      }),
      // 3. Today Steam Iron (12 pcs): tagged & already DONE (ready)
      makeOrder({
        id: 'ord_iron_today',
        status: 'ready',
        pickedUpAt: istMs(today, 8),
        customerName: 'Suresh',
        tokenNumber: 'P98',
      }),
      // 4. Today Premium Laundry (10 pcs): tagged & NOT washed yet (counts in both Machine Loads + Ironing Cloth!)
      makeOrder({
        id: 'ord_prem_today',
        status: 'processing',
        pickedUpAt: istMs(today, 10),
        customerName: 'Meera',
        tokenNumber: 'P108',
      }),
      // 5. Two days ago Wash & Fold (18 pcs): already washed & dried, now in packaging (wash done, order still NOT ready!)
      makeOrder({
        id: 'ord_wf_old_pack',
        status: 'processing',
        pickedUpAt: istMs(twoDaysAgo, 14),
        customerName: 'Vikram',
        tokenNumber: 'A50',
      }),
      // 6. Yesterday Shoe Clean (3 pairs): still pending
      makeOrder({
        id: 'ord_shoe_yest',
        status: 'processing',
        pickedUpAt: istMs(yesterday, 15),
        customerName: 'Kiran',
        items: [{ serviceId: 'shoe_clean', quantity: 3 } as any],
      }),
      // 7. Today Shoe Clean (2 pairs): picked up, awaiting tagging (no ops_process yet)
      makeOrder({
        id: 'ord_shoe_today',
        status: 'pickup_completed',
        pickedUpAt: istMs(today, 11),
        customerName: 'Deepa',
        items: [
          {
            serviceId: 'shoe_clean',
            shoeItems: [{ type: 'canvas_sports', name: 'Sports', quantity: 2, price: 249 }],
          } as any,
        ],
      }),
      // 8. Cancelled & unpicked orders MUST be excluded
      makeOrder({
        id: 'ord_cancelled',
        status: 'cancelled',
        pickedUpAt: istMs(today, 9),
      }),
      makeOrder({
        id: 'ord_placed',
        status: 'placed',
        createdAt: istMs(today, 9),
      }),
    ];

    const processes: OpsProcess[] = [
      // ord_wi_yest L1: wash & dry done, sitting at getting_ironed (16 pcs)
      makeProc({
        id: 'ord_wi_yest__wash_iron__L1',
        orderId: 'ord_wi_yest',
        parentOrderId: 'ord_wi_yest',
        serviceType: 'wash_iron',
        serviceLabel: 'Wash & Iron (Load 1/2)',
        loadIndex: 1,
        loadCount: 2,
        tokenNumber: 'B101',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'],
        currentIndex: 3,
        status: 'getting_ironed',
        stages: {
          tagging: { completedAt: istMs(yesterday, 12) },
          getting_washed: { completedAt: istMs(yesterday, 13) },
          getting_dried: { completedAt: istMs(yesterday, 14) },
          getting_ironed: {},
        },
        garments: { count: 16, labels: [], registered: [] },
      }),
      // ord_wi_yest L2: tagged, NOT washed yet (14 pcs)
      makeProc({
        id: 'ord_wi_yest__wash_iron__L2',
        orderId: 'ord_wi_yest',
        parentOrderId: 'ord_wi_yest',
        serviceType: 'wash_iron',
        serviceLabel: 'Wash & Iron (Load 2/2)',
        loadIndex: 2,
        loadCount: 2,
        tokenNumber: 'B102',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'],
        currentIndex: 1,
        status: 'getting_washed',
        stages: {
          tagging: { completedAt: istMs(yesterday, 12) },
          getting_washed: {},
        },
        garments: { count: 14, labels: [], registered: [] },
      }),
      // ord_wf_today: in washer (startedAt set)
      makeProc({
        id: 'ord_wf_today__wash_fold',
        orderId: 'ord_wf_today',
        parentOrderId: 'ord_wf_today',
        serviceType: 'wash_fold',
        serviceLabel: 'Wash & Fold',
        tokenNumber: '108',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'packaging'],
        currentIndex: 1,
        status: 'getting_washed',
        stages: {
          tagging: { completedAt: istMs(today, 9) },
          getting_washed: { startedAt: istMs(today, 10) },
        },
        garments: { count: 20, labels: [], registered: [] },
      }),
      // ord_iron_today: completed
      makeProc({
        id: 'ord_iron_today__ironing',
        orderId: 'ord_iron_today',
        parentOrderId: 'ord_iron_today',
        serviceType: 'ironing',
        serviceLabel: 'Steam Iron',
        tokenNumber: 'P98',
        steps: ['tagging', 'getting_ironed', 'packaging'],
        currentIndex: 2,
        status: 'done',
        stages: {
          tagging: { completedAt: istMs(today, 8) },
          getting_ironed: { completedAt: istMs(today, 9) },
          packaging: { completedAt: istMs(today, 9) },
        },
        garments: { count: 12, labels: [], registered: [] },
      }),
      // ord_prem_today: tagged & NOT washed yet (10 pcs)
      makeProc({
        id: 'ord_prem_today__premium_laundry',
        orderId: 'ord_prem_today',
        parentOrderId: 'ord_prem_today',
        serviceType: 'premium_laundry',
        serviceLabel: 'Premium Laundry',
        tokenNumber: 'P108',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'],
        currentIndex: 1,
        status: 'getting_washed',
        stages: {
          tagging: { completedAt: istMs(today, 10) },
          getting_washed: {},
        },
        garments: { count: 10, labels: [], registered: [] },
      }),
      // ord_wf_old_pack: wash & dry done, sitting at packaging
      makeProc({
        id: 'ord_wf_old_pack__wash_fold',
        orderId: 'ord_wf_old_pack',
        parentOrderId: 'ord_wf_old_pack',
        serviceType: 'wash_fold',
        serviceLabel: 'Wash & Fold',
        tokenNumber: 'A50',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'packaging'],
        currentIndex: 3,
        status: 'packaging',
        stages: {
          tagging: { completedAt: istMs(twoDaysAgo, 15) },
          getting_washed: { completedAt: istMs(twoDaysAgo, 16) },
          getting_dried: { completedAt: istMs(twoDaysAgo, 17) },
          packaging: {},
        },
        garments: { count: 18, labels: [], registered: [] },
      }),
      // ord_shoe_yest: shoe_clean pending
      makeProc({
        id: 'ord_shoe_yest__shoe_clean',
        orderId: 'ord_shoe_yest',
        parentOrderId: 'ord_shoe_yest',
        serviceType: 'shoe_clean',
        serviceLabel: 'Shoe Clean',
        steps: ['tagging', 'packaging'],
        currentIndex: 1,
        status: 'packaging',
        stages: {
          tagging: { completedAt: istMs(yesterday, 16) },
          packaging: {},
        },
        garments: { count: 3, labels: [], registered: [] },
      }),
      // Process belonging to cancelled order MUST be ignored
      makeProc({
        id: 'ord_cancelled__wash_fold',
        orderId: 'ord_cancelled',
        parentOrderId: 'ord_cancelled',
        serviceType: 'wash_fold',
        steps: ['tagging', 'getting_washed', 'getting_dried', 'packaging'],
        currentIndex: 1,
        status: 'getting_washed',
        stages: { tagging: { completedAt: istMs(today, 9) } },
        garments: { count: 99, labels: [], registered: [] },
      }),
    ];

    const report = buildFloorWorkloadReport({
      orders,
      processes,
      startDate: twoDaysAgo,
      endDate: today,
      todayDateKey: today,
      dates: [twoDaysAgo, yesterday, today],
    });

    // === SNAPSHOT: MACHINE LOADS ===
    // Today's machine loads: ord_wf_today (1) + ord_prem_today (1) = 2
    expect(report.snapshot.machineLoads.todayLoads).toBe(2);
    // Pending (not yet washed): ord_wi_yest L2 (older, tagged_not_washed) + ord_wf_today (today, in_washer) + ord_prem_today (today, tagged_not_washed) = 3
    // Note: ord_wf_old_pack is wash-done (in packaging), so NOT counted in Pending Machine Loads!
    expect(report.snapshot.machineLoads.pendingLoads).toBe(3);
    expect(report.snapshot.machineLoads.pendingTodayLoads).toBe(2);
    expect(report.snapshot.machineLoads.pendingOlderLoads).toBe(1);
    expect(report.snapshot.machineLoads.taggedNotWashedLoads).toBe(2); // L2 + prem
    expect(report.snapshot.machineLoads.taggedNotWashedPieces).toBe(24); // 14 + 10
    expect(report.snapshot.machineLoads.inWasherLoads).toBe(1);

    // === SNAPSHOT: IRONING CLOTH ===
    // Today's ironing cloth: ord_iron_today (12) + ord_prem_today (10) = 22 pcs
    expect(report.snapshot.ironingCloth.todayPieces).toBe(22);
    expect(report.snapshot.ironingCloth.todayLoads).toBe(2);
    // Pending ironing cloth: ord_wi_yest L1 (16, ready now) + L2 (14, upstream) + ord_prem_today (10, upstream) = 40 pcs
    expect(report.snapshot.ironingCloth.pendingPieces).toBe(40);
    expect(report.snapshot.ironingCloth.pendingTodayPieces).toBe(10);
    expect(report.snapshot.ironingCloth.pendingOlderPieces).toBe(30);
    expect(report.snapshot.ironingCloth.readyForIronPieces).toBe(16);
    expect(report.snapshot.ironingCloth.upstreamIronPieces).toBe(24);

    // === SNAPSHOT: SHOES ===
    expect(report.snapshot.shoes.todayShoes).toBe(2);
    expect(report.snapshot.shoes.pendingShoes).toBe(5); // 2 today + 3 yesterday
    expect(report.snapshot.shoes.pendingTodayShoes).toBe(2);
    expect(report.snapshot.shoes.pendingOlderShoes).toBe(3);

    // === AWAITING TAGGING ===
    expect(report.snapshot.totalAwaitingTaggingOrders).toBe(1); // ord_shoe_today

    // === DAY-BY-DAY BREAKDOWN (newest first) ===
    expect(report.byDay.map((d) => d.dateKey)).toEqual([today, yesterday, twoDaysAgo]);

    const yestRow = report.byDay.find((d) => d.dateKey === yesterday)!;
    expect(yestRow.machineTotalLoads).toBe(2);
    expect(yestRow.machinePendingLoads).toBe(1);
    expect(yestRow.machineTaggedNotWashedLoads).toBe(1);
    expect(yestRow.ironingTotalPieces).toBe(30);
    expect(yestRow.ironingPendingPieces).toBe(30);
    expect(yestRow.ironingReadyNowPieces).toBe(16);
    expect(yestRow.shoesPending).toBe(3);

    const oldRow = report.byDay.find((d) => d.dateKey === twoDaysAgo)!;
    // Wash is done, but order is STILL not ready (packaging) → clearly surfaced in notReadyLoads/notReadyPieces!
    expect(oldRow.machinePendingLoads).toBe(0);
    expect(oldRow.notReadyLoads).toBe(1);
    expect(oldRow.notReadyPieces).toBe(18);
  });

  it('tracks untagged pickup_completed wash_iron orders without faking 18 pcs', () => {
    const today = '2026-11-27';
    const orders: FeedOrder[] = [
      makeOrder({
        id: 'ord_untagged_wi',
        status: 'pickup_completed',
        pickedUpAt: istMs(today, 11),
        items: [{ serviceType: 'wash_iron', weight: 10, clothesCount: 18 } as any],
      }),
    ];

    const report = buildFloorWorkloadReport({
      orders,
      processes: [],
      startDate: today,
      endDate: today,
      todayDateKey: today,
      dates: [today],
    });

    // 10 kg splits synthetically into 2 machine loads (>8kg)
    expect(report.snapshot.machineLoads.todayLoads).toBe(2);
    expect(report.snapshot.machineLoads.awaitingTagLoads).toBe(2);
    expect(report.snapshot.machineLoads.taggedNotWashedLoads).toBe(0);
    // Exact pieces = 0 until tagged, flagged in awaitingTagOrders!
    expect(report.snapshot.ironingCloth.pendingPieces).toBe(0);
    expect(report.snapshot.ironingCloth.awaitingTagOrders).toBe(1);
    expect(report.snapshot.totalAwaitingTaggingOrders).toBe(1);
  });
});
