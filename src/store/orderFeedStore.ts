import { create } from 'zustand';
import {
  collectionGroup,
  db,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  Timestamp,
  where,
} from '../config/firebase';
import { FeedOrder, sortNewestFirst } from '../utils/orderFeed';

const HELPER_ACTIVE_STATUSES = ['pickup_completed', 'processing', 'ready'];
const SUPERVISOR_ACTIVE_STATUSES = [
  'placed',
  'confirmed',
  'in_transit_to_store',
  'pickup_completed',
  'processing',
  'ready',
  'out_for_delivery',
];
const COMPLETED_STATUSES = ['delivered', 'cancelled'];

type FeedScope = 'floor' | 'supervisor';

interface OrderFeedState {
  orders: FeedOrder[];
  orderById: Record<string, FeedOrder>;
  historicalOrders: FeedOrder[];
  historicalLoading: boolean;
  isLoading: boolean;
  error: string | null;
  initialize: (roleOrForce?: string | boolean, force?: boolean) => void;
  fetchRecentCompletedOrders: (limitCount?: number) => Promise<FeedOrder[]>;
  fetchHistoricalOrdersByDateRange: (startMs: number, endMs: number) => Promise<FeedOrder[]>;
  reset: () => void;
}

const orderFromDoc = (d: any): FeedOrder => {
  const data = d.data() as any;
  // For vendor-mirror docs the path parent is the vendor id, so this fallback is best-effort.
  const userId = data.userId || (d.ref.parent?.parent as any)?.id || '';
  const rawPickup = data.pickupDetails || data.pickupSlot || data.pickup || (data.slot ? { scheduledTime: data.slot } : undefined);
  const isInstant = Boolean(
    rawPickup?.isInstant ||
    rawPickup?.type === 'instant' ||
    data.isInstant ||
    (typeof rawPickup?.scheduledTime === 'string' && rawPickup.scheduledTime.toLowerCase().includes('instant')) ||
    (typeof rawPickup?.slot === 'string' && rawPickup.slot.toLowerCase().includes('instant')) ||
    (typeof data.slot === 'string' && data.slot.toLowerCase().includes('instant'))
  );
  const pickupDetails = rawPickup ? {
    ...rawPickup,
    isInstant: isInstant || Boolean(rawPickup.isInstant),
  } : (isInstant ? { isInstant: true } : undefined);
  const isExpress = Boolean(
    data.isExpress ||
    data.turnaroundMode === 'express_6_8h' ||
    rawPickup?.isExpress ||
    data.billDetails?.isExpress ||
    (Array.isArray(data.items) && data.items.some((i: any) => i?.isExpress))
  );

  return {
    id: d.id,
    userId,
    vendorId: data.vendorId,
    status: data.status,
    customerName: data.customerName || data.userName,
    customerPhone: data.customerPhone || data.userPhone,
    pickupDetails,
    pickupSlot: rawPickup,
    pickupDate: data.pickupDate || rawPickup?.scheduledDate || rawPickup?.date,
    pickupTime: data.pickupTime || rawPickup?.scheduledTime || rawPickup?.time || rawPickup?.slot,
    slot: data.slot || rawPickup?.scheduledTime || rawPickup?.slot,
    isInstant,
    isExpress,
    turnaroundMode: data.turnaroundMode || (isExpress ? 'express_6_8h' : undefined),
    riderName: data.riderName || data.assignedRiderName,
    items: data.items || [],
    totalAmount: data.totalAmount || data.billDetails?.total || data.cartTotal,
    billDetails: data.billDetails,
    paymentStatus: data.paymentStatus || data.paymentMethod,
    paymentMode: data.paymentMode || data.paymentMethod,
    notes: data.notes || data.instruction,
    tokenNumber: data.tokenNumber,
    tokens: data.tokens,
    pickupOTP: data.pickupOTP,
    storeOTP: data.storeOTP,
    address: data.address,
    latitude: data.latitude,
    longitude: data.longitude,
    processingStep: data.processingStep,
    deliveryDate: data.deliveryDate,
    deliveryTime: data.deliveryTime,
    deliveryOTP: data.deliveryOTP,
    riderId: data.riderId,
    deliveryRiderId: data.deliveryRiderId || data.riderId,
    deliveredAt: data.deliveredAt || data.deliveryCompletedAt || data.opsDetails?.deliveredAt || (data.status === 'delivered' ? (data.updatedAt || data.createdAt) : undefined),
    pickedUpAt: data.pickedUpAt || data.pickupCompletedAt || data.pickupVerifiedAt || data.opsDetails?.pickedUpAt,
    readyAt: data.readyAt || data.opsDetails?.readyAt,
    outForDeliveryAt: data.outForDeliveryAt || data.opsDetails?.outForDeliveryAt,
    updatedAt: data.updatedAt,
    createdAt: data.createdAt,
    isUrgent: data.opsMeta?.isUrgent ?? data.isUrgent ?? false,
    pickupNote: data.opsMeta?.pickupNote ?? data.pickupNote ?? '',
    opsMeta: data.opsMeta,
    garmentCount: data.opsDetails?.garmentCount ?? data.garmentCount,
    qualityPhotos: data.opsDetails?.qualityPhotos ?? data.qualityPhotos ?? data.qualityProof ?? data.packagingPhotos,
    packagingPhotos: data.opsDetails?.packagingPhotos ?? data.packagingPhotos ?? data.qualityProof,
    packagingVideos: data.opsDetails?.packagingVideos ?? data.packagingVideos,
    packagingProof: data.opsDetails?.packagingProof ?? data.packagingProof,
    proofUrl: data.proofUrl || data.deliveryProofUrl,
    loadCount: data.loadCount ?? data.opsDetails?.loadCount,
    loadTimings: data.opsDetails?.loadTimings ?? data.loadTimings,
    stageTimings: data.opsDetails?.stageTimings ?? data.stageTimings,
    opsDetails: data.opsDetails,
  };
};

let unsubscribe: (() => void) | null = null;
let activeScope: FeedScope | null = null;
const activeOrderMap = new Map<string, FeedOrder>();
const historicalOrderMap = new Map<string, FeedOrder>();
let recentCompletedFetchedLimit = 0;
const rangeFetchCache = new Map<string, { fetchedAt: number; orders: FeedOrder[] }>();
const RANGE_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes session cache per range key

function resolveScope(role?: string): FeedScope {
  return role === 'helper' || role === 'iron' ? 'floor' : 'supervisor';
}

function buildOrderById(): Record<string, FeedOrder> {
  const map: Record<string, FeedOrder> = {};
  for (const [id, ord] of historicalOrderMap.entries()) {
    map[id] = ord;
  }
  // Active snapshot always takes precedence over cached historical entries
  for (const [id, ord] of activeOrderMap.entries()) {
    map[id] = ord;
  }
  return map;
}

function getSortedHistoricalOrders(): FeedOrder[] {
  return sortNewestFirst(Array.from(historicalOrderMap.values()));
}

export const useOrderFeedStore = create<OrderFeedState>((set) => ({
  orders: [],
  orderById: {},
  historicalOrders: [],
  historicalLoading: false,
  // Start as loading so consumers that key logic off the first snapshot (e.g. the
  // Intake "new order" announce baseline) don't see an empty-but-idle state first.
  isLoading: true,
  error: null,

  initialize: (roleOrForce?: string | boolean, forceArg?: boolean) => {
    const role = typeof roleOrForce === 'string' ? roleOrForce : 'supervisor';
    const force = typeof roleOrForce === 'boolean' ? roleOrForce : Boolean(forceArg);
    const nextScope = resolveScope(role);

    if (unsubscribe && activeScope === nextScope && !force) return;
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }

    activeScope = nextScope;
    activeOrderMap.clear();
    set({ isLoading: true, error: null });

    const statuses = nextScope === 'floor' ? HELPER_ACTIVE_STATUSES : SUPERVISOR_ACTIVE_STATUSES;
    // Include orderBy('createdAt', 'desc') so this collectionGroup query always hits the
    // live READY composite index (status ASC, createdAt DESC) with zero missing-index risk.
    const q = query(
      collectionGroup(db, 'orders'),
      where('status', 'in', statuses),
      orderBy('createdAt', 'desc')
    );

    let isFirstSnapshot = true;
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        if (unsubscribe !== unsub) return;
        let changed = false;

        if (typeof snapshot.docChanges === 'function') {
          const changes = snapshot.docChanges();
          for (const change of changes) {
            const d = change.doc;
            // Only process documents from the users collection tree to prevent
            // ghost orders or vendor mirror documents from overwriting the feed.
            if (!d.ref.path.startsWith('users/')) continue;

            if (change.type === 'removed') {
              if (activeOrderMap.delete(d.id)) {
                changed = true;
              }
            } else {
              activeOrderMap.set(d.id, orderFromDoc(d));
              changed = true;
            }
          }
        } else {
          // Safe fallback if a test mock omits docChanges()
          activeOrderMap.clear();
          snapshot.forEach((d) => {
            if (!d.ref.path.startsWith('users/')) return;
            activeOrderMap.set(d.id, orderFromDoc(d));
          });
          changed = true;
        }

        if (!changed && !isFirstSnapshot) return;
        isFirstSnapshot = false;

        const sortedActive = sortNewestFirst(Array.from(activeOrderMap.values()));
        set({
          orders: sortedActive,
          orderById: buildOrderById(),
          isLoading: false,
        });
      },
      (err) => {
        if (unsubscribe !== unsub) return;
        console.error('[orderFeed] snapshot error:', err);
        set({ isLoading: false, error: String(err) });
      },
    );
    unsubscribe = unsub;
  },

  fetchRecentCompletedOrders: async (limitCount?: number) => {
    const targetLimit = Math.max(1, limitCount ?? 50);
    if (recentCompletedFetchedLimit >= targetLimit && historicalOrderMap.size > 0) {
      return getSortedHistoricalOrders();
    }

    set({ historicalLoading: true });
    // Fetch 2x because collectionGroup('orders') can include vendors/*/orders mirrors
    // before client-side users/ path filtering.
    const queryLimit = Math.min(800, targetLimit * 2);

    try {
      let snap;
      try {
        const indexedQuery = query(
          collectionGroup(db, 'orders'),
          where('status', 'in', COMPLETED_STATUSES),
          orderBy('updatedAt', 'desc'),
          limit(queryLimit)
        );
        snap = await getDocs(indexedQuery);
      } catch (indexErr: any) {
        console.warn('[orderFeed] fetchRecentCompletedOrders index fallback:', indexErr?.message || indexErr);
        const fallbackQuery = query(
          collectionGroup(db, 'orders'),
          where('status', 'in', COMPLETED_STATUSES),
          limit(queryLimit)
        );
        snap = await getDocs(fallbackQuery);
      }

      snap.forEach((d) => {
        if (!d.ref.path.startsWith('users/')) return;
        historicalOrderMap.set(d.id, orderFromDoc(d));
      });

      recentCompletedFetchedLimit = Math.max(recentCompletedFetchedLimit, targetLimit);
      const merged = getSortedHistoricalOrders();
      set({
        historicalOrders: merged,
        orderById: buildOrderById(),
        historicalLoading: false,
      });
      return merged;
    } catch (err) {
      console.warn('[orderFeed] fetchRecentCompletedOrders failed:', err);
      set({ historicalLoading: false });
      return getSortedHistoricalOrders();
    }
  },

  fetchHistoricalOrdersByDateRange: async (startMs: number, endMs: number) => {
    const safeStart = Math.max(0, Math.floor(startMs));
    const safeEnd = Math.max(safeStart, Math.floor(endMs));
    const rangeKey = `${Math.floor(safeStart / 60000)}_${Math.floor(safeEnd / 60000)}`;
    const now = Date.now();
    const cached = rangeFetchCache.get(rangeKey);
    if (cached && now - cached.fetchedAt < RANGE_CACHE_TTL_MS) {
      return getSortedHistoricalOrders();
    }

    set({ historicalLoading: true });
    // Bound upper `updatedAt` with a +7d delivery turnaround buffer (capped at now + 60s skew)
    // so historical ranges (e.g. 2–4 weeks ago) aren't truncated by newest orders under limit(400),
    // while orders picked up near `safeEnd` and delivered a few days later are still captured.
    const upperBoundMs = Math.min(Date.now() + 60_000, safeEnd + 7 * 24 * 60 * 60 * 1000);
    try {
      let snap;
      try {
        const indexedQuery = query(
          collectionGroup(db, 'orders'),
          where('status', 'in', COMPLETED_STATUSES),
          where('updatedAt', '>=', Timestamp.fromMillis(safeStart)),
          where('updatedAt', '<=', Timestamp.fromMillis(upperBoundMs)),
          orderBy('updatedAt', 'desc'),
          limit(400)
        );
        snap = await getDocs(indexedQuery);
      } catch (indexErr: any) {
        console.warn('[orderFeed] fetchHistoricalOrdersByDateRange index fallback:', indexErr?.message || indexErr);
        const fallbackQuery = query(
          collectionGroup(db, 'orders'),
          where('status', 'in', COMPLETED_STATUSES),
          limit(400)
        );
        snap = await getDocs(fallbackQuery);
      }

      snap.forEach((d) => {
        if (!d.ref.path.startsWith('users/')) return;
        historicalOrderMap.set(d.id, orderFromDoc(d));
      });

      const merged = getSortedHistoricalOrders();
      rangeFetchCache.set(rangeKey, { fetchedAt: Date.now(), orders: merged });
      set({
        historicalOrders: merged,
        orderById: buildOrderById(),
        historicalLoading: false,
      });
      return merged;
    } catch (err) {
      console.warn('[orderFeed] fetchHistoricalOrdersByDateRange failed:', err);
      set({ historicalLoading: false });
      return getSortedHistoricalOrders();
    }
  },

  reset: () => {
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    activeScope = null;
    activeOrderMap.clear();
    historicalOrderMap.clear();
    rangeFetchCache.clear();
    recentCompletedFetchedLimit = 0;
    set({
      orders: [],
      orderById: {},
      historicalOrders: [],
      historicalLoading: false,
      isLoading: false,
      error: null,
    });
  },
}));
