import { create } from 'zustand';
import { ShiftRole, UserProfile } from '../types';
import { OpsStaffRoster, resolveRoleFromRoster, resolveNameFromRoster } from '../utils/opsRole';
import { Platform } from 'react-native';
import { auth, db } from '../config/firebase';
import { useOpsStaffStore } from './opsStaffStore';
import { 
  signInWithPhoneNumber, 
  ConfirmationResult,
  onAuthStateChanged,
  signOut as firebaseSignOut
} from '../config/firebase';
import { doc, getDoc } from '../config/firebase';
import { clearAssignmentNotifications } from '../utils/systemNotifications';
import { stopAlarm } from '../utils/alerts';
import { useHelperRulesStore } from './helperRulesStore';
import { SpinzoOverlay } from 'spinzo-overlay';

// Helper to get or create verifier (web only)
const getVerifier = () => {
  if (Platform.OS !== 'web') return null;

  try {
    const { RecaptchaVerifier } = require('firebase/auth');
    
    // Clear old instance if it exists to prevent stale widget errors
    if ((window as any).opsRecaptchaVerifier) {
      try {
        (window as any).opsRecaptchaVerifier.clear();
      } catch (e) {
        // Ignore clear errors
      }
    }
    
    // Create fresh instance with normal size to bypass local heuristic blocking
    (window as any).opsRecaptchaVerifier = new RecaptchaVerifier(auth, 'recaptcha-container', {
      size: 'normal',
    });
    
    return (window as any).opsRecaptchaVerifier;
  } catch (e) {
    console.warn("Ops Recaptcha init warning:", e);
    return null;
  }
};

interface AuthState {
  user: UserProfile | null;
  isLoggedIn: boolean;
  activeRole: ShiftRole | null;
  currentStoreId: string | null;
  isLoading: boolean;
  error: string | null;
  authInitialized: boolean;

  confirmationResult: ConfirmationResult | null;

  initializeAuth: () => void;
  requestOTP: (phone: string) => Promise<void>;
  verifyOTP: (otp: string) => Promise<void>;
  setRole: (role: ShiftRole) => void;
  setStoreId: (storeId: string) => void;
  logout: () => Promise<void>;
}

// activeRole is the authoritative role; user.role only satisfies the non-nullable UserProfile field.
const FALLBACK_ROLE: ShiftRole = 'helper';

// A transient read failure returns null, indistinguishable from "not in the roster";
// the caller routes null to the NotInRoster gate. Acceptable for Phase 1 (read-only).
const fetchRoster = async (): Promise<OpsStaffRoster | null> => {
  try {
    const snap = await getDoc(doc(db, 'config', 'opsStaff'));
    if (!snap.exists()) return null;
    return snap.data() as OpsStaffRoster;
  } catch (err) {
    console.error('[auth] roster lookup failed:', err);
    return null;
  }
};

const fetchStaffName = async (uid: string, phone: string, roster: OpsStaffRoster | null): Promise<string> => {
  // 1. Check if name is defined in config/opsStaff roster
  const rosterName = resolveNameFromRoster(phone, roster);
  if (rosterName) return rosterName;

  // 2. Fallback to reading the ops_staff document
  try {
    const snap = await getDoc(doc(db, 'ops_staff', uid));
    if (snap.exists() && snap.data().name) {
      return snap.data().name;
    }
    return 'Admin User';
  } catch (err) {
    console.error('[auth] staff name lookup failed:', err);
    return 'Admin User';
  }
};

const buildUserProfile = (uid: string, phone: string, role: ShiftRole | null, name: string = 'Admin User'): UserProfile => ({
  id: uid,
  phone,
  name,
  role: role || FALLBACK_ROLE,
  isActive: true,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

// Holds the onAuthStateChanged unsubscribe so a remount doesn't accumulate listeners.
let unsubAuth: (() => void) | null = null;

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isLoggedIn: false,
  activeRole: null,
  currentStoreId: null,
  isLoading: false,
  error: null,
  authInitialized: false,
  confirmationResult: null,

  initializeAuth: () => {
    unsubAuth?.();
    unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        const phone = firebaseUser.phoneNumber || '';
        set({ authInitialized: true });
        const roster = await fetchRoster();
        const role = resolveRoleFromRoster(phone, roster);
        const name = await fetchStaffName(firebaseUser.uid, phone, roster);
        set({
          user: buildUserProfile(firebaseUser.uid, phone, role, name),
          isLoggedIn: true,
          activeRole: role,
          error: null,
        });
      } else {
        set({ user: null, isLoggedIn: false, activeRole: null, authInitialized: true });
      }
    });
  },

  requestOTP: async (phone) => {
    // Start clean: drop any stale confirmation result/error so a prior attempt's
    // OTP can't be (mis)used against this request.
    set({ isLoading: true, error: null, confirmationResult: null });
    try {
      // Ensure phone has country code
      const formattedPhone = phone.startsWith('+') ? phone : `+91${phone}`;
      
      let appVerifier = null;
      if (Platform.OS === 'web') {
        appVerifier = getVerifier();
      }

      const confirmationResult = await signInWithPhoneNumber(auth, formattedPhone, appVerifier || undefined);
      set({ confirmationResult, isLoading: false });
    } catch (error: any) {
      console.error("OTP Request Failed", error);
      set({ error: error.message, isLoading: false });
      throw error;
    }
  },

  verifyOTP: async (otp) => {
    set({ isLoading: true, error: null });
    const { confirmationResult } = get();
    
    if (!confirmationResult) {
      set({ error: 'No active OTP request found.', isLoading: false });
      return;
    }

    try {
      const result = await confirmationResult.confirm(otp);
      const user = result.user;
      const roster = await fetchRoster();
      const role = resolveRoleFromRoster(user.phoneNumber || '', roster);
      const name = await fetchStaffName(user.uid, user.phoneNumber || '', roster);

      set({
        user: buildUserProfile(user.uid, user.phoneNumber || '', role, name),
        isLoggedIn: true,
        activeRole: role,
        isLoading: false,
        confirmationResult: null, // clear
      });
    } catch (error: any) {
      console.error("OTP Verification Failed", error);
      // Drop the confirmation result so a failed attempt can't be retried with
      // the same (possibly stale/wrong) code — force a fresh OTP request.
      set({ error: error.message, isLoading: false, confirmationResult: null });
      throw error;
    }
  },

  setRole: (role) => set({ activeRole: role }),
  setStoreId: (storeId) => set({ currentStoreId: storeId }),
  
  logout: async () => {
    try {
      const uid = get().user?.id;
      if (uid) {
        await useOpsStaffStore.getState().goOffShift(uid);
      }
      await firebaseSignOut(auth);
      // Drop live staff/task/process/feed/roster listeners and scheduled timers so nothing leaks past logout.
      useOpsStaffStore.getState().reset();
      const { useOpsProcessStore } = await import('./opsProcessStore');
      useOpsProcessStore.getState().reset();
      const { useOrderFeedStore } = await import('./orderFeedStore');
      useOrderFeedStore.getState().reset();
      const { useStaffRosterStore } = await import('./staffRosterStore');
      useStaffRosterStore.getState().reset();
      const { useStoreResourcesStore } = await import('./storeResourcesStore');
      useStoreResourcesStore.getState().reset();
      const { useAttendanceStore } = await import('./attendanceStore');
      useAttendanceStore.getState().reset();
      useHelperRulesStore.getState().unsubscribe();
      stopAlarm();
      if (Platform.OS === 'android') {
        try {
          (SpinzoOverlay as any).setAppInForeground?.(false);
          SpinzoOverlay.dismissOverlay?.();
        } catch { /* non-fatal */ }
      }
      clearAssignmentNotifications();
      set({ user: null, isLoggedIn: false, activeRole: null, currentStoreId: null });
    } catch (error) {
      console.error("Logout failed", error);
    }
  },
}));
