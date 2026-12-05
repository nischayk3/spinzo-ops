import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useOpsProcessStore } from '../store/opsProcessStore';
import { useOrderFeedStore } from '../store/orderFeedStore';
import { useAuthStore } from '../store/authStore';
import { useOpsStaffStore } from '../store/opsStaffStore';
import { announceStageTransition, announceNewOrder, announceWasherMilestone } from './alerts';
import { stepLabel, currentStep } from './opsProcess';
import { useWasherReminderStore } from '../store/washerReminderStore';
import { useStaffRosterStore } from '../store/staffRosterStore';

const seenStates: Record<string, number> = {};
let hasHydratedProcesses = false;
const seenOrders = new Set<string>();
let hasHydratedOrders = false;
const announcedMilestones = new Set<string>();
const EMPTY_PROCESSES: any[] = [];
const EMPTY_ORDERS: any[] = [];

export function useLifecycleNotifications() {
  const activeRole = useAuthStore(s => s.activeRole);
  const staffDoc = useOpsStaffStore(s => s.staffDoc);
  const isRider = (activeRole || staffDoc?.role) === 'rider';

  const isSupervisorOrAdmin = activeRole === 'supervisor' || activeRole === 'admin' || staffDoc?.role === 'supervisor' || staffDoc?.role === 'admin';
  const processes = useOpsProcessStore(s => (isRider ? EMPTY_PROCESSES : s.processes));
  const isProcessesLoading = useOpsProcessStore(s => (isRider ? false : s.isLoading));
  // Only supervisors/admins announce new orders; helpers/ironers never need to re-run on order updates
  const orders = useOrderFeedStore(s => (isSupervisorOrAdmin ? s.orders : EMPTY_ORDERS));
  const isOrdersLoading = useOrderFeedStore(s => (isSupervisorOrAdmin ? s.isLoading : false));
  const myUid = staffDoc?.uid;

  // 1. Announce Stage Transitions (Supervisors and admins only — subtle chime, never on initial reload)
  useEffect(() => {
    if (!isSupervisorOrAdmin) return;
    if (isProcessesLoading) return;

    // Seed all existing processes on first hydrated snapshot (keyed by process.id, NOT orderId,
    // so multi-load sibling docs sharing an orderId never collide and false-trigger on reload).
    if (!hasHydratedProcesses) {
      if (processes.length > 0) {
        processes.forEach(p => {
          seenStates[p.id] = p.currentIndex;
        });
        hasHydratedProcesses = true;
      }
      return;
    }

    processes.forEach(p => {
      const prevIndex = seenStates[p.id];
      if (prevIndex === undefined) {
        // Brand-new process doc appeared — record baseline without false transition alert
        seenStates[p.id] = p.currentIndex;
        return;
      }
      if (p.currentIndex > prevIndex) {
        seenStates[p.id] = p.currentIndex;
        announceStageTransition(p.orderId, stepLabel(p.status));
      }
    });
  }, [processes, isProcessesLoading, isSupervisorOrAdmin]);

  // 2. Announce New Orders (Supervisors and admins only; delivery partners get alerted strictly on order assignment)
  useEffect(() => {
    if (!isSupervisorOrAdmin) return;
    if (isOrdersLoading) return; // Wait until initial load is done

    // On the first render after loading, silently seed all existing orders so reload is 100% silent.
    if (!hasHydratedOrders) {
      orders.forEach(o => seenOrders.add(o.id));
      hasHydratedOrders = true;
      return;
    }

    // Now look for brand new orders
    orders.forEach(o => {
      if (!seenOrders.has(o.id)) {
        seenOrders.add(o.id);
        if (o.status === 'placed' || o.status === 'confirmed') {
          announceNewOrder();
        }
      }
    });
  }, [orders, isOrdersLoading, isSupervisorOrAdmin]);

  // 3. Washing Machine Chemical Alarms (3m Detergent, 21m Softener, 36m Complete) - Active Working Helper ONLY
  const rosterHelpers = useStaffRosterStore(s => s.roster.helpers);
  const isOnShift = staffDoc?.onShift === true;
  const isOnBreak = Boolean(
    staffDoc?.onBreak ||
    staffDoc?.attendanceStatus === 'lunch' ||
    staffDoc?.attendanceStatus === 'short_break'
  );

  useEffect(() => {
    // Supervisors, admins, clocked-out staff, and on-break staff must NEVER receive machine reminders
    if (isSupervisorOrAdmin || !myUid || !isOnShift || isOnBreak) {
      useWasherReminderStore.getState().dismissReminder();
      return;
    }

    const checkWasherMilestones = () => {
      const now = Date.now();
      const workingHelperIds = new Set(
        rosterHelpers
          .filter(
            h =>
              (h.role === 'helper' || h.role === 'iron') &&
              h.onShift === true &&
              !h.onBreak &&
              h.attendanceStatus !== 'lunch' &&
              h.attendanceStatus !== 'short_break' &&
              h.attendanceStatus !== 'off'
          )
          .map(h => h.uid)
      );
      workingHelperIds.add(myUid);

      processes.forEach(p => {
        const cur = currentStep(p);
        if (cur !== 'getting_washed') return;
        const stage = p.stages?.getting_washed;
        if (!stage || !stage.startedAt || stage.completedAt) return;

        // Alert the assigned helper, OR a working floor helper if the original assignee went on break / clocked out
        const isMyTask = stage.assignee === myUid;
        const isCoveringBreak =
          typeof stage.assignee === 'string' &&
          stage.assignee.length > 0 &&
          stage.assignee !== myUid &&
          !workingHelperIds.has(stage.assignee);
        if (!isMyTask && !isCoveringBreak) return;

        const startMs = typeof (stage.startedAt as any).toMillis === 'function'
          ? (stage.startedAt as any).toMillis()
          : (stage.startedAt as any).seconds
          ? (stage.startedAt as any).seconds * 1000
          : new Date(stage.startedAt as any).getTime();

        if (!startMs || isNaN(startMs)) return;
        const elapsedMinutes = (now - startMs) / (60 * 1000);

        // Milestone 1: Detergent at 3 minutes (WasherReminderModal owns audio/voice — no duplicate speech)
        if (elapsedMinutes >= 3 && !stage.detergentAddedAt) {
          useWasherReminderStore.getState().showReminder({
            orderId: p.orderId,
            processId: p.id,
            milestone: 'detergent',
            elapsedMinutes: Math.round(elapsedMinutes),
          });
        }

        // Milestone 2: Softener at 21 minutes
        if (elapsedMinutes >= 21 && !stage.softenerAddedAt) {
          useWasherReminderStore.getState().showReminder({
            orderId: p.orderId,
            processId: p.id,
            milestone: 'softener',
            elapsedMinutes: Math.round(elapsedMinutes),
          });
        }

        // Milestone 3: Cycle Complete at 36 minutes
        if (elapsedMinutes >= 36) {
          useWasherReminderStore.getState().showReminder({
            orderId: p.orderId,
            processId: p.id,
            milestone: 'complete',
            elapsedMinutes: Math.round(elapsedMinutes),
          });
        }
      });
    };

    // Check immediately when foreground active and poll every 5s ONLY while foregrounded
    let interval: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      if (interval) return;
      checkWasherMilestones();
      interval = setInterval(checkWasherMilestones, 5000);
    };
    const stopPolling = () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    if (AppState.currentState === 'active') {
      startPolling();
    }

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        startPolling();
      } else {
        stopPolling();
      }
    });

    return () => {
      stopPolling();
      appStateSub.remove();
    };
  }, [processes, activeRole, myUid, isSupervisorOrAdmin, isOnShift, isOnBreak, rosterHelpers]);
}
