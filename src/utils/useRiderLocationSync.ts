import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import { doc, updateDoc, db } from '../config/firebase';
import { useAuthStore } from '../store/authStore';
import { useOpsStaffStore } from '../store/opsStaffStore';
import { haversineMeters, LatLng } from './storeGeo';

// Emit live GPS every 15s (or when moved >= 15m) while rider is en route to pickup.
const MIN_THROTTLE_MS = 15 * 1000;
const FALLBACK_POLL_MS = 30 * 1000;
const MIN_DISTANCE_METERS = 15;

const isEnRoutePickup = (status?: string) =>
  status === 'pending' || status === 'assigned' || status === 'accepted';

export function useRiderLocationSync() {
  const user = useAuthStore(state => state.user);
  const activeRole = useAuthStore(state => state.activeRole);
  const myTasks = useOpsStaffStore(state => state.myTasks);

  const isSyncingRef = useRef(false);
  const lastSyncTimeRef = useRef(0);
  const lastCoordsRef = useRef<LatLng | null>(null);
  const seededOrdersRef = useRef<Set<string>>(new Set());
  const myTasksRef = useRef(myTasks);
  myTasksRef.current = myTasks;

  // Stable primitive key that changes when en-route pickups are added, removed, or resolve userId/status.
  const activeTasksKey = myTasks
    .filter(t => isEnRoutePickup(t.status))
    .map(t => `${t.orderId || t.id}:${t.userId || ''}:${t.status}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!user?.id || activeRole !== 'rider') {
      lastCoordsRef.current = null;
      seededOrdersRef.current.clear();
      return;
    }

    const enRoutePickups = myTasksRef.current.filter(t => isEnRoutePickup(t.status));
    if (enRoutePickups.length === 0) {
      lastCoordsRef.current = null;
      seededOrdersRef.current.clear();
      return;
    }

    // Prune completed/removed orders from seeded set
    const activeIds = new Set(enRoutePickups.map(t => t.orderId || t.id));
    seededOrdersRef.current.forEach(oid => {
      if (!activeIds.has(oid)) seededOrdersRef.current.delete(oid);
    });

    let cancelled = false;
    let watchSub: Location.LocationSubscription | null = null;

    const pushCoords = async (coords: LatLng, force = false) => {
      if (cancelled || isSyncingRef.current) return;

      const currentEnRoute = myTasksRef.current.filter(
        t => isEnRoutePickup(t.status) && Boolean(t.userId) && Boolean(t.orderId || t.id)
      );
      if (currentEnRoute.length === 0) return;

      const now = Date.now();
      const unseededTasks = currentEnRoute.filter(
        t => !seededOrdersRef.current.has(t.orderId || t.id)
      );
      const hasUnseeded = unseededTasks.length > 0;

      // Throttle routine updates unless forced or a newly assigned order needs its first GPS point
      if (!force && !hasUnseeded && lastSyncTimeRef.current !== 0 && now - lastSyncTimeRef.current < MIN_THROTTLE_MS) {
        return;
      }

      const movedEnough =
        !lastCoordsRef.current ||
        haversineMeters(lastCoordsRef.current, coords) >= MIN_DISTANCE_METERS;

      if (!force && !hasUnseeded && !movedEnough) {
        return;
      }

      // If rider hasn't moved enough, only seed newly assigned orders; otherwise update all active orders.
      const targets = movedEnough || force ? currentEnRoute : unseededTasks;

      isSyncingRef.current = true;
      try {
        const locPayload = {
          latitude: coords.latitude,
          longitude: coords.longitude,
          updatedAt: now,
        };

        const results = await Promise.allSettled(
          targets.map(async (task) => {
            const oid = task.orderId || task.id;
            await updateDoc(doc(db, 'users', task.userId!, 'orders', oid), {
              riderLocation: locPayload,
            });
            return oid;
          })
        );

        let anySucceeded = false;
        results.forEach((res, idx) => {
          if (res.status === 'fulfilled') {
            anySucceeded = true;
            seededOrdersRef.current.add(res.value);
          } else {
            const oid = targets[idx]?.orderId || targets[idx]?.id;
            console.warn(`[riderLocationSync] Failed to update order ${oid}:`, res.reason);
          }
        });

        // Only advance throttle & cached coords after at least one write succeeded
        if (anySucceeded) {
          lastCoordsRef.current = coords;
          lastSyncTimeRef.current = now;
        }
      } finally {
        isSyncingRef.current = false;
      }
    };

    const fetchAndPushOnce = async (force = false) => {
      if (cancelled) return;
      try {
        const { status } = await Location.getForegroundPermissionsAsync();
        if (status !== 'granted') return;

        const position = await Promise.race([
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
        ]).then(async (pos) => {
          if (pos) return pos;
          return await Location.getLastKnownPositionAsync();
        });

        if (!position?.coords || cancelled) return;
        await pushCoords(
          { latitude: position.coords.latitude, longitude: position.coords.longitude },
          force
        );
      } catch (err) {
        console.warn('[riderLocationSync] GPS fetch failed:', err);
      }
    };

    const startWatching = async () => {
      try {
        const { status } = await Location.getForegroundPermissionsAsync();
        if (status !== 'granted' || cancelled) return;

        // Immediate initial fix so customer stops seeing static Hub right away
        void fetchAndPushOnce(true);

        // Keep GPS warm and stream movement updates while foregrounded
        const sub = await Location.watchPositionAsync(
          {
            accuracy: Platform.OS === 'web' ? Location.Accuracy.Balanced : Location.Accuracy.High,
            timeInterval: MIN_THROTTLE_MS,
            distanceInterval: MIN_DISTANCE_METERS,
          },
          (position) => {
            if (!position?.coords || cancelled) return;
            void pushCoords({
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
            });
          }
        );
        if (cancelled) {
          sub.remove();
        } else {
          watchSub = sub;
        }
      } catch (err) {
        console.warn('[riderLocationSync] watchPositionAsync unavailable, using poll fallback:', err);
        void fetchAndPushOnce(true);
      }
    };

    void startWatching();

    // Backup poll in case watchPositionAsync stalls on certain Android ROMs
    const intervalId = setInterval(() => {
      if (Date.now() - lastSyncTimeRef.current >= FALLBACK_POLL_MS) {
        void fetchAndPushOnce(false);
      }
    }, FALLBACK_POLL_MS);

    // Push immediately when rider returns from Google Maps or unlocks phone
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void fetchAndPushOnce(true);
      }
    });

    return () => {
      cancelled = true;
      watchSub?.remove();
      clearInterval(intervalId);
      appStateSub.remove();
    };
  }, [user?.id, activeRole, activeTasksKey]);
}
