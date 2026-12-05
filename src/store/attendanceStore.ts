import { create } from 'zustand';
import { Alert, Platform, Vibration } from 'react-native';
import {
  db,
  doc,
  onSnapshot,
  getDoc,
  writeBatch,
  Unsubscribe,
} from '../config/firebase';
import { useAuthStore } from './authStore';
import { syncFCMToken } from './opsStaffStore';
import { primeAlerts, stopAlarm } from '../utils/alerts';
import { cancelAllStageNudgeTimers } from '../utils/systemNotifications';
import { useWasherReminderStore } from './washerReminderStore';
import { SpinzoOverlay } from 'spinzo-overlay';

export type AttendanceStatus = 'off' | 'working' | 'lunch' | 'short_break';

export interface ShortBreak {
  startAt: number;
  endAt: number | null;
}

export interface MissedStartEvent {
  orderId: string;
  processId: string;
  step: 'getting_washed' | 'getting_dried';
  remainingMin: number;
  backdatedMin: number;
  displayPhotoUrl: string;
  fineAmount: number;
  at: number;
}

export interface ShiftDoc {
  staffId: string;
  date: string; // YYYY-MM-DD
  storeId: string;
  loginAt: number;
  logoutAt: number | null;
  status: AttendanceStatus;
  lunch: { startAt: number; endAt: number | null } | null;
  shortBreaks: ShortBreak[];
  totalWorkMs: number;
  totalLunchMs: number;
  // Fines (₹)
  lateFine?: number;       // ₹50 if login after 8:30 AM
  lunchOvertimeFine?: number; // ₹50 if lunch > limit
  earlyLogoutFine?: number;  // ₹50 if logout before 10 PM
  missedStartCount?: number; // count of late-synced washer/dryer starts
  missedStartFine?: number;  // ₹50 per late-synced washer/dryer start
  missedStartEvents?: MissedStartEvent[];
}

const HELPER_LUNCH_LIMIT_MS = 1.5 * 60 * 60 * 1000; // 1.5 hours for helpers
const RIDER_LUNCH_LIMIT_MS = 2 * 60 * 60 * 1000;    // 2 hours for riders
const SHORT_BREAK_LIMIT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_SHORT_BREAKS = 3;

const LATE_LOGIN_CUTOFF = 8 * 60 + 30; // 8:30 AM in minutes from midnight
const EARLY_LOGOUT_CUTOFF = 22 * 60;   // 10:00 PM in minutes from midnight
const FINE_AMOUNT = 50; // ₹50 per rule violation

interface AttendanceState {
  currentShift: ShiftDoc | null;
  status: AttendanceStatus;
  isLoading: boolean;
  lunchOverdue: boolean;
  lunchRemainingMs: number;
  shortBreakRemainingMs: number;
  shortBreakOverdue: boolean;
  shortBreakCount: number;

  initializeListener: (force?: boolean) => void;
  clockIn: (storeId: string) => Promise<void>;
  lunchOut: () => Promise<void>;
  lunchIn: () => Promise<void>;
  shortBreakOut: () => Promise<void>;
  shortBreakIn: () => Promise<void>;
  startLunch: () => Promise<void>;
  endLunch: () => Promise<void>;
  startShortBreak: () => Promise<void>;
  endShortBreak: () => Promise<void>;
  clockOut: () => Promise<void>;
  getLunchLimit: () => number;
  reset: () => void;
}

let unsubShift: Unsubscribe | null = null;
let activeAttendanceKey: string | null = null;
let checkedYesterdayForKey: string | null = null;

const formatDateStr = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const getTodayStr = () => formatDateStr(new Date());

const getYesterdayStr = () => {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return formatDateStr(d);
};

function triggerTapHaptic() {
  if (Platform.OS === 'android') {
    try {
      Vibration.vibrate(15);
    } catch {
      // non-fatal
    }
  }
}

function computeDerivedMetrics(
  shift: ShiftDoc | null,
  lunchLimitMs: number
): Pick<
  AttendanceState,
  'lunchOverdue' | 'lunchRemainingMs' | 'shortBreakRemainingMs' | 'shortBreakOverdue' | 'shortBreakCount'
> {
  if (!shift) {
    return {
      lunchOverdue: false,
      lunchRemainingMs: lunchLimitMs,
      shortBreakRemainingMs: SHORT_BREAK_LIMIT_MS,
      shortBreakOverdue: false,
      shortBreakCount: 0,
    };
  }

  const now = Date.now();
  const breaks = shift.shortBreaks || [];
  const shortBreakCount = breaks.filter((b) => b.endAt !== null).length;

  let shortBreakRemainingMs = SHORT_BREAK_LIMIT_MS;
  let shortBreakOverdue = false;
  if (shift.status === 'short_break') {
    const activeBreak = breaks.find((b) => b.endAt === null);
    if (activeBreak) {
      const remaining = SHORT_BREAK_LIMIT_MS - (now - activeBreak.startAt);
      shortBreakRemainingMs = Math.max(0, remaining);
      shortBreakOverdue = remaining <= 0;
    }
  }

  let lunchRemainingMs = lunchLimitMs;
  let lunchOverdue = false;
  if (shift.status === 'lunch' && shift.lunch && !shift.lunch.endAt) {
    const remaining = lunchLimitMs - (now - shift.lunch.startAt);
    lunchRemainingMs = Math.max(0, remaining);
    lunchOverdue = remaining <= 0;
  }

  return {
    lunchOverdue,
    lunchRemainingMs,
    shortBreakRemainingMs,
    shortBreakOverdue,
    shortBreakCount,
  };
}

function applyBreakSideEffects(isBreak: boolean) {
  if (Platform.OS === 'android') {
    (SpinzoOverlay as any).setOnBreak?.(isBreak);
  }
  if (isBreak) {
    stopAlarm();
    cancelAllStageNudgeTimers();
    useWasherReminderStore.getState().dismissReminder();
    if (Platform.OS === 'android') {
      SpinzoOverlay.dismissOverlay();
    }
  }
}

export const useAttendanceStore = create<AttendanceState>((set, get) => {
  const startLunchImpl = async () => {
    const { currentShift } = get();
    if (!currentShift || currentShift.status !== 'working') return;
    if (currentShift.lunch) return; // Only 1 lunch allowed

    const user = useAuthStore.getState().user;
    if (!user) return;

    const prevShift = currentShift;
    const prevStatus = get().status;
    const now = Date.now();
    const nextLunch = { startAt: now, endAt: null };
    const optimisticShift: ShiftDoc = {
      ...currentShift,
      status: 'lunch',
      lunch: nextLunch,
    };

    triggerTapHaptic();
    applyBreakSideEffects(true);
    set({
      currentShift: optimisticShift,
      status: 'lunch',
      ...computeDerivedMetrics(optimisticShift, get().getLunchLimit()),
    });

    try {
      const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, currentShift.date);
      const staffRef = doc(db, 'ops_staff', user.id);
      const batch = writeBatch(db);
      batch.update(shiftRef, {
        status: 'lunch',
        lunch: nextLunch,
      });
      batch.set(
        staffRef,
        {
          onBreak: true,
          attendanceStatus: 'lunch',
        },
        { merge: true }
      );
      await batch.commit();
    } catch (err) {
      console.error('Failed to start lunch:', err);
      applyBreakSideEffects(false);
      set({
        currentShift: prevShift,
        status: prevStatus,
        ...computeDerivedMetrics(prevShift, get().getLunchLimit()),
      });
    }
  };

  const endLunchImpl = async () => {
    const { currentShift } = get();
    if (!currentShift || currentShift.status !== 'lunch' || !currentShift.lunch) return;

    const user = useAuthStore.getState().user;
    if (!user) return;

    const prevShift = currentShift;
    const prevStatus = get().status;
    const now = Date.now();
    const lunch = { ...currentShift.lunch, endAt: now };
    const duration = lunch.endAt - lunch.startAt;
    const limitMs = get().getLunchLimit();
    const lunchOvertimeFine = duration > limitMs ? FINE_AMOUNT : 0;
    const totalLunchMs = (currentShift.totalLunchMs || 0) + duration;

    const optimisticShift: ShiftDoc = {
      ...currentShift,
      status: 'working',
      lunch,
      totalLunchMs,
      lunchOvertimeFine,
    };

    triggerTapHaptic();
    applyBreakSideEffects(false);
    set({
      currentShift: optimisticShift,
      status: 'working',
      ...computeDerivedMetrics(optimisticShift, limitMs),
    });

    try {
      const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, currentShift.date);
      const staffRef = doc(db, 'ops_staff', user.id);
      const batch = writeBatch(db);
      batch.update(shiftRef, {
        status: 'working',
        lunch,
        totalLunchMs,
        lunchOvertimeFine,
      });
      batch.set(
        staffRef,
        {
          onBreak: false,
          attendanceStatus: 'working',
        },
        { merge: true }
      );
      await batch.commit();

      if (lunchOvertimeFine > 0) {
        Alert.alert('Lunch Overtime', `Your lunch exceeded the time limit. A fine of ₹${lunchOvertimeFine} has been applied.`);
      }
    } catch (err) {
      console.error('Failed to end lunch:', err);
      applyBreakSideEffects(true);
      set({
        currentShift: prevShift,
        status: prevStatus,
        ...computeDerivedMetrics(prevShift, limitMs),
      });
    }
  };

  const startShortBreakImpl = async () => {
    const { currentShift } = get();
    if (!currentShift || currentShift.status !== 'working') return;

    const existingBreaks = currentShift.shortBreaks || [];
    if (existingBreaks.length >= MAX_SHORT_BREAKS) return; // Reached limit

    const user = useAuthStore.getState().user;
    if (!user) return;

    const prevShift = currentShift;
    const prevStatus = get().status;
    const newBreak: ShortBreak = { startAt: Date.now(), endAt: null };
    const updatedBreaks = [...existingBreaks, newBreak];
    const optimisticShift: ShiftDoc = {
      ...currentShift,
      status: 'short_break',
      shortBreaks: updatedBreaks,
    };

    triggerTapHaptic();
    applyBreakSideEffects(true);
    set({
      currentShift: optimisticShift,
      status: 'short_break',
      ...computeDerivedMetrics(optimisticShift, get().getLunchLimit()),
    });

    try {
      const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, currentShift.date);
      const staffRef = doc(db, 'ops_staff', user.id);
      const batch = writeBatch(db);
      batch.update(shiftRef, {
        status: 'short_break',
        shortBreaks: updatedBreaks,
      });
      batch.set(
        staffRef,
        {
          onBreak: true,
          attendanceStatus: 'short_break',
        },
        { merge: true }
      );
      await batch.commit();
    } catch (err) {
      console.error('Failed to start short break:', err);
      applyBreakSideEffects(false);
      set({
        currentShift: prevShift,
        status: prevStatus,
        ...computeDerivedMetrics(prevShift, get().getLunchLimit()),
      });
    }
  };

  const endShortBreakImpl = async () => {
    const { currentShift } = get();
    if (!currentShift || currentShift.status !== 'short_break') return;

    const existingBreaks = currentShift.shortBreaks || [];
    const activeBreakIndex = existingBreaks.findIndex((b) => b.endAt === null);
    if (activeBreakIndex === -1) return;

    const user = useAuthStore.getState().user;
    if (!user) return;

    const prevShift = currentShift;
    const prevStatus = get().status;
    const updatedBreaks = [...existingBreaks];
    updatedBreaks[activeBreakIndex] = {
      ...updatedBreaks[activeBreakIndex],
      endAt: Date.now(),
    };
    const optimisticShift: ShiftDoc = {
      ...currentShift,
      status: 'working',
      shortBreaks: updatedBreaks,
    };

    triggerTapHaptic();
    applyBreakSideEffects(false);
    set({
      currentShift: optimisticShift,
      status: 'working',
      ...computeDerivedMetrics(optimisticShift, get().getLunchLimit()),
    });

    try {
      const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, currentShift.date);
      const staffRef = doc(db, 'ops_staff', user.id);
      const batch = writeBatch(db);
      batch.update(shiftRef, {
        status: 'working',
        shortBreaks: updatedBreaks,
      });
      batch.set(
        staffRef,
        {
          onBreak: false,
          attendanceStatus: 'working',
        },
        { merge: true }
      );
      await batch.commit();
    } catch (err) {
      console.error('Failed to end short break:', err);
      applyBreakSideEffects(true);
      set({
        currentShift: prevShift,
        status: prevStatus,
        ...computeDerivedMetrics(prevShift, get().getLunchLimit()),
      });
    }
  };

  return {
    currentShift: null,
    status: 'off',
    isLoading: false,
    lunchOverdue: false,
    lunchRemainingMs: HELPER_LUNCH_LIMIT_MS, // default; getLunchLimit() resolves per role
    shortBreakRemainingMs: SHORT_BREAK_LIMIT_MS,
    shortBreakOverdue: false,
    shortBreakCount: 0,

    initializeListener: (force?: boolean) => {
      const user = useAuthStore.getState().user;
      if (!user) {
        unsubShift?.();
        unsubShift = null;
        activeAttendanceKey = null;
        checkedYesterdayForKey = null;
        set({
          currentShift: null,
          status: 'off',
          ...computeDerivedMetrics(null, get().getLunchLimit()),
        });
        return;
      }

      const today = getTodayStr();
      const key = `${user.id}_${today}`;
      if (activeAttendanceKey === key && unsubShift && !force) return;

      unsubShift?.();
      activeAttendanceKey = key;
      checkedYesterdayForKey = null;

      const attachShiftSnapshot = (dateKey: string, allowYesterdayFallback: boolean) => {
        unsubShift?.();
        const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, dateKey);
        const currentUnsub = onSnapshot(shiftRef, (snap) => {
          if (unsubShift !== currentUnsub) return;
          const lunchLimitForRole = get().getLunchLimit();
          if (snap.exists()) {
            const raw = snap.data() as ShiftDoc;
            const data: ShiftDoc = {
              ...raw,
              shortBreaks: raw.shortBreaks || [],
            };
            set({
              currentShift: data,
              status: data.status,
              ...computeDerivedMetrics(data, lunchLimitForRole),
            });
          } else {
            set({
              currentShift: null,
              status: 'off',
              ...computeDerivedMetrics(null, lunchLimitForRole),
            });

            // Only if today's shift doc does NOT exist, check yesterday ONCE for an open past-midnight shift.
            // Eliminates the redundant getDoc(todayRef) read on every listener init.
            if (allowYesterdayFallback && checkedYesterdayForKey !== key) {
              checkedYesterdayForKey = key;
              const yesterday = getYesterdayStr();
              const yesterdayRef = doc(db, `ops_attendance/${user.id}/shifts`, yesterday);
              getDoc(yesterdayRef)
                .then((yesterdaySnap) => {
                  if (activeAttendanceKey !== key) return;
                  if (yesterdaySnap.exists()) {
                    const prev = yesterdaySnap.data() as ShiftDoc;
                    if (prev.status !== 'off' && !prev.logoutAt) {
                      attachShiftSnapshot(yesterday, false);
                    }
                  }
                })
                .catch(() => {
                  // Non-fatal: keep listening on today's shift doc
                });
            }
          }
        });
        unsubShift = currentUnsub;
      };

      attachShiftSnapshot(today, true);
    },

    getLunchLimit: () => {
      const role = useAuthStore.getState().activeRole;
      return role === 'rider' ? RIDER_LUNCH_LIMIT_MS : HELPER_LUNCH_LIMIT_MS;
    },

    clockIn: async (storeId) => {
      const user = useAuthStore.getState().user;
      if (!user) {
        Alert.alert('Authentication Error', 'User not found. Please log in again.');
        return;
      }

      const prevShift = get().currentShift;
      const prevStatus = get().status;
      const today = getTodayStr();
      const nowMs = Date.now();
      const nowDate = new Date(nowMs);
      const minutesSinceMidnight = nowDate.getHours() * 60 + nowDate.getMinutes();
      const lateFine = minutesSinceMidnight > LATE_LOGIN_CUTOFF ? FINE_AMOUNT : 0;

      const isSameDayResume = prevShift?.date === today;
      const optimisticShift: ShiftDoc = isSameDayResume
        ? {
            ...prevShift,
            status: 'working',
            logoutAt: null,
            storeId,
            lateFine: prevShift.lateFine ?? lateFine,
          }
        : {
            staffId: user.id,
            date: today,
            storeId,
            loginAt: nowMs,
            logoutAt: null,
            status: 'working',
            lunch: null,
            shortBreaks: [],
            totalWorkMs: 0,
            totalLunchMs: 0,
            lateFine,
          };

      // Instant 0ms optimistic state + native shift flags
      triggerTapHaptic();
      primeAlerts();
      if (Platform.OS === 'android') {
        SpinzoOverlay.setOnShift(true);
        (SpinzoOverlay as any).setOnBreak?.(false);
      }

      const lunchLimitMs = get().getLunchLimit();
      set({
        currentShift: optimisticShift,
        status: 'working',
        ...computeDerivedMetrics(optimisticShift, lunchLimitMs),
      });

      try {
        const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, today);
        const staffRef = doc(db, 'ops_staff', user.id);
        const batch = writeBatch(db);

        if (isSameDayResume) {
          batch.set(
            shiftRef,
            { status: 'working', logoutAt: null, storeId, lateFine: optimisticShift.lateFine },
            { merge: true }
          );
        } else {
          batch.set(shiftRef, optimisticShift, { merge: true });
        }

        batch.set(
          staffRef,
          {
            uid: user.id,
            role: user.role,
            phone: user.phone,
            name: user.name || '',
            onShift: true,
            onBreak: false,
            attendanceStatus: 'working',
            shiftStartAt: nowDate,
            storeId,
          },
          { merge: true }
        );

        await batch.commit();

        // Ensure listener is attached to today's shift (in case previous session stayed on yesterday's past-midnight shift)
        if (activeAttendanceKey !== `${user.id}_${today}` || !unsubShift) {
          get().initializeListener(true);
        }

        // Fire-and-forget FCM token sync (guarded against redundant writes)
        syncFCMToken(user.id).catch(() => {});

        if (lateFine > 0) {
          Alert.alert('Late Login', `You logged in after 8:30 AM. A fine of ₹${lateFine} has been applied.`);
        }
      } catch (err: any) {
        console.error('Failed to clock in:', err);
        if (Platform.OS === 'android') {
          SpinzoOverlay.setOnShift(prevStatus !== 'off');
        }
        set({
          currentShift: prevShift,
          status: prevStatus,
          ...computeDerivedMetrics(prevShift, lunchLimitMs),
        });
        Alert.alert('Clock In Failed', err?.message || 'Failed to update attendance shift. Please check your network and try again.');
      }
    },

    lunchOut: startLunchImpl,
    lunchIn: endLunchImpl,
    shortBreakOut: startShortBreakImpl,
    shortBreakIn: endShortBreakImpl,
    startLunch: startLunchImpl,
    endLunch: endLunchImpl,
    startShortBreak: startShortBreakImpl,
    endShortBreak: endShortBreakImpl,

    clockOut: async () => {
      const { currentShift } = get();
      if (!currentShift) return;

      const user = useAuthStore.getState().user;
      if (!user) return;

      const prevShift = currentShift;
      const prevStatus = get().status;
      const now = Date.now();
      const logoutH = new Date(now).getHours();
      const logoutMin = new Date(now).getMinutes();
      const minutesSinceMidnight = logoutH * 60 + logoutMin;
      const isSameCalendarDay = currentShift.date === getTodayStr();
      const earlyLogoutFine = isSameCalendarDay && minutesSinceMidnight < EARLY_LOGOUT_CUTOFF ? FINE_AMOUNT : 0;

      const updates: Record<string, any> = {
        status: 'off',
        logoutAt: now,
        earlyLogoutFine,
      };

      // If on lunch, end it before clocking out
      if (currentShift.status === 'lunch' && currentShift.lunch && !currentShift.lunch.endAt) {
        updates.lunch = { ...currentShift.lunch, endAt: now };
        updates.totalLunchMs = (currentShift.totalLunchMs || 0) + (now - currentShift.lunch.startAt);
      }

      const optimisticShift: ShiftDoc = {
        ...currentShift,
        ...updates,
      };

      triggerTapHaptic();
      stopAlarm();
      cancelAllStageNudgeTimers();
      useWasherReminderStore.getState().dismissReminder();
      if (Platform.OS === 'android') {
        SpinzoOverlay.setOnShift(false);
        (SpinzoOverlay as any).setOnBreak?.(false);
        SpinzoOverlay.dismissOverlay();
      }

      const lunchLimitMs = get().getLunchLimit();
      set({
        currentShift: optimisticShift,
        status: 'off',
        ...computeDerivedMetrics(optimisticShift, lunchLimitMs),
      });

      try {
        const shiftRef = doc(db, `ops_attendance/${user.id}/shifts`, currentShift.date);
        const staffRef = doc(db, 'ops_staff', user.id);
        const batch = writeBatch(db);
        batch.update(shiftRef, updates);
        batch.set(
          staffRef,
          {
            onShift: false,
            onBreak: false,
            attendanceStatus: 'off',
            shiftEndAt: new Date(now),
          },
          { merge: true }
        );
        await batch.commit();

        if (earlyLogoutFine > 0) {
          Alert.alert('Early Logout', `You logged out before 10 PM. A fine of ₹${earlyLogoutFine} has been applied.`);
        }
      } catch (err) {
        console.error('Failed to clock out:', err);
        if (Platform.OS === 'android') {
          SpinzoOverlay.setOnShift(prevStatus !== 'off');
        }
        set({
          currentShift: prevShift,
          status: prevStatus,
          ...computeDerivedMetrics(prevShift, lunchLimitMs),
        });
      }
    },

    reset: () => {
      unsubShift?.();
      unsubShift = null;
      activeAttendanceKey = null;
      checkedYesterdayForKey = null;
      set({
        currentShift: null,
        status: 'off',
        isLoading: false,
        lunchOverdue: false,
        lunchRemainingMs: HELPER_LUNCH_LIMIT_MS,
        shortBreakRemainingMs: SHORT_BREAK_LIMIT_MS,
        shortBreakOverdue: false,
        shortBreakCount: 0,
      });
    },
  };
});
