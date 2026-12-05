import React, { useEffect, useState, useCallback, useRef } from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useAuthStore } from '../store/authStore';
import { useOpsStaffStore, syncFCMToken } from '../store/opsStaffStore';
import { useOpsProcessStore } from '../store/opsProcessStore';
import { useOrderFeedStore } from '../store/orderFeedStore';
import { useStoreResourcesStore } from '../store/storeResourcesStore';
import { useStaffRosterStore } from '../store/staffRosterStore';
import { useHelperRulesStore } from '../store/helperRulesStore';
import { LoginScreen } from '../screens/Auth/LoginScreen';
import { NotInRosterScreen } from '../screens/Auth/NotInRosterScreen';
import { PermissionsScreen } from '../screens/Auth/PermissionsScreen';
import { FloorBoardScreen } from '../screens/Queue/FloorBoardScreen';
import { PickupsScreen } from '../screens/Rider/PickupsScreen';
import { DashboardScreen } from '../screens/Home/DashboardScreen';
import { SupervisorDashboardScreen } from '../screens/Supervisor/SupervisorDashboardScreen';
import { CustomerDetailScreen } from '../screens/Supervisor/CustomerDetailScreen';
import { OperationsRecordSheet } from '../screens/Supervisor/OperationsRecordSheet';
import { ProcessingScreen } from '../screens/Helper/ProcessingScreen';
import { OrderDetailScreen } from '../screens/Helper/OrderDetailScreen';
import { DeliveriesScreen } from '../screens/Rider/DeliveriesScreen';
import { SettingsScreen } from '../screens/Settings/SettingsScreen';
import { useLifecycleNotifications } from '../utils/lifecycleNotifications';
import { useRiderLocationSync } from '../utils/useRiderLocationSync';
import { setupNotificationChannels, clearAssignmentNotifications } from '../utils/systemNotifications';
import { stopAlarm } from '../utils/alerts';
import { GlobalAssignmentModal } from '../components/GlobalAssignmentModal';
import { HelperAssignmentModal } from '../components/HelperAssignmentModal';
import { StageNudgeModal } from '../components/StageNudgeModal';
import { WasherReminderModal } from '../components/WasherReminderModal';
import { Home, ClipboardList, Settings, Bike, WashingMachine, Package } from 'lucide-react-native';
import { View, ActivityIndicator, Text, Platform, AppState } from 'react-native';
import { SpinzoOverlay } from 'spinzo-overlay';
import { acceptTask } from '../utils/opsPickup';
import { OverlayPermissionBanner } from '../components/OverlayPermissionBanner';

export type RootStackParamList = {
  Auth: undefined;
  Login: undefined;
  NotInRoster: undefined;
  Permissions: undefined;
  Main: undefined;
  OrderDetail: { orderId: string, processId?: string };
  CustomerDetail: { phone: string };
  OperationsRecord: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tab = createBottomTabNavigator();

// Isolated bridge components so RootNavigator never subscribes to orders, processes, or myTasks
const LifecycleNotificationsBridge = React.memo(function LifecycleNotificationsBridge() {
  useLifecycleNotifications();
  return null;
});

const RiderLocationBridge = React.memo(function RiderLocationBridge() {
  useRiderLocationSync();
  return null;
});

// Stable screen component reference for Dashboard tab (avoids inline render function remounts)
const HomeTabScreen = () => {
  const activeRole = useAuthStore(state => state.activeRole);
  return activeRole === 'supervisor' ? <SupervisorDashboardScreen /> : <DashboardScreen />;
};

// Coordinates helper alert modals so two Android <Modal visible={true}> dialogs never stack
const GlobalHelperAlertHost = React.memo(function GlobalHelperAlertHost() {
  const [washerReminderActive, setWasherReminderActive] = useState(false);
  const [stageNudgeActive, setStageNudgeActive] = useState(false);

  return (
    <>
      <WasherReminderModal onActiveChange={setWasherReminderActive} />
      <StageNudgeModal
        suppressed={washerReminderActive}
        onActiveChange={setStageNudgeActive}
      />
      <HelperAssignmentModal suppressed={washerReminderActive || stageNudgeActive} />
    </>
  );
});

const AppTabs = () => {
  const activeRole = useAuthStore(state => state.activeRole);
  const isRider = activeRole === 'rider';
  const pendingPickupsCount = useOpsStaffStore(state => {
    if (!isRider) return 0;
    let count = 0;
    for (const t of state.myTasks) {
      if (t.status === 'pending' || t.status === 'assigned' || t.status === 'in_transit_to_store') count++;
    }
    return count;
  });
  const activeDeliveriesCount = useOpsStaffStore(state => {
    if (!isRider) return 0;
    let count = 0;
    for (const d of state.myDeliveries) {
      if (d.status === 'out_for_delivery' || d.status === 'assigned') count++;
    }
    return count;
  });

  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        freezeOnBlur: true,
        tabBarStyle: {
          backgroundColor: '#fff',
          borderTopColor: '#f1f5f9',
          height: 60,
          paddingBottom: 8,
          paddingTop: 8,
        },
        tabBarActiveTintColor: '#994bff',
        tabBarInactiveTintColor: '#94a3b8',
      }}
    >
      <Tab.Screen
        name="Dashboard"
        component={HomeTabScreen}
        options={{ tabBarLabel: 'Home', tabBarIcon: ({ color }) => <Home color={color} size={24} /> }}
      />

      {(activeRole === 'helper' || activeRole === 'iron' || activeRole === 'supervisor') && (
        <Tab.Screen
          name="Floor"
          component={ProcessingScreen}
          options={{ tabBarIcon: ({ color }) => <WashingMachine color={color} size={24} /> }}
        />
      )}

      {activeRole === 'supervisor' && (
        <Tab.Screen
          name="Orders"
          component={FloorBoardScreen}
          options={{ tabBarIcon: ({ color }) => <ClipboardList color={color} size={24} /> }}
        />
      )}

      {activeRole === 'rider' && (
        <Tab.Screen
          name="Pickups"
          component={PickupsScreen}
          options={{
            tabBarIcon: ({ color }) => <Bike color={color} size={24} />,
            tabBarBadge: pendingPickupsCount > 0 ? pendingPickupsCount : undefined,
          }}
        />
      )}

      {activeRole === 'rider' && (
        <Tab.Screen
          name="Deliveries"
          component={DeliveriesScreen}
          options={{
            tabBarIcon: ({ color }) => <Package color={color} size={24} />,
            tabBarBadge: activeDeliveriesCount > 0 ? activeDeliveriesCount : undefined,
          }}
        />
      )}

      <Tab.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ tabBarIcon: ({ color }) => <Settings color={color} size={24} /> }}
      />
    </Tab.Navigator>
  );
};

export function RootNavigator() {
  const isLoggedIn = useAuthStore(s => s.isLoggedIn);
  const activeRole = useAuthStore(s => s.activeRole);
  const authInitialized = useAuthStore(s => s.authInitialized);
  const initializeAuth = useAuthStore(s => s.initializeAuth);
  const uid = useAuthStore(s => s.user?.id);
  const staffRole = useOpsStaffStore(s => s.staffDoc?.role);
  const [hasGrantedPermissions, setHasGrantedPermissions] = useState(false);
  const [permissionsLoaded, setPermissionsLoaded] = useState(false);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Check permissions: On Android, verify both stored setup and actual OS overlay permission
  const checkPermissionsStatus = useCallback(async () => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const v = window.localStorage.getItem('ops_permissions_granted');
        setHasGrantedPermissions(v === '1');
      } else {
        const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
        const setupDone = (await AsyncStorage.getItem('ops_permissions_granted')) === '1';
        const overlayOk = Platform.OS === 'android' ? SpinzoOverlay.canDrawOverlays() : true;
        setHasGrantedPermissions(setupDone && overlayOk);
      }
    } catch {
      setHasGrantedPermissions(false);
    } finally {
      setPermissionsLoaded(true);
    }
  }, []);

  useEffect(() => {
    checkPermissionsStatus();

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
        // Defer non-critical resume IPC/network sync by ~300ms so unlocking Android never blocks first frame
        resumeTimerRef.current = setTimeout(() => {
          checkPermissionsStatus();
          const currentUid = useAuthStore.getState().user?.id;
          if (currentUid) {
            void syncFCMToken(currentUid);
          }
        }, 300);
      }
    });
    return () => {
      sub.remove();
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
    };
  }, [checkPermissionsStatus]);

  const handlePermissionsComplete = useCallback(() => {
    setHasGrantedPermissions(true);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('ops_permissions_granted', '1');
      } else {
        import('@react-native-async-storage/async-storage').then((m) =>
          m.default.setItem('ops_permissions_granted', '1'));
      }
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => {
    initializeAuth();
    setupNotificationChannels();
    stopAlarm();
    clearAssignmentNotifications();
  }, [initializeAuth]);

  // Handle background accepted orders from the native overlay & track foreground state
  useEffect(() => {
    if (Platform.OS !== 'android') return;

    try {
      (SpinzoOverlay as any).setAppInForeground?.(AppState.currentState === 'active');
    } catch { /* non-fatal */ }

    const checkPendingAccept = async () => {
      try {
        const pending = SpinzoOverlay.getPendingAcceptedOrder();
        if (pending && pending.orderId) {
          SpinzoOverlay.clearPendingAcceptedOrder();
          console.log('[SpinzoOverlay] Processing pending accept from native overlay:', pending);
          if (
            pending.taskType === 'stage_nudge' ||
            pending.taskType === 'step' ||
            pending.taskType === 'helper_step'
          ) {
            // Helper step or stage nudge overlay opened the app; the corresponding React modal handles it
            console.log('[SpinzoOverlay] Helper/nudge overlay opened app for #', pending.orderId, pending.taskType);
          } else {
            await acceptTask(pending.orderId, pending.isDelivery);
          }
        }
      } catch (err) {
        console.warn('[SpinzoOverlay] Failed to accept pending order:', err);
      } finally {
        try {
          SpinzoOverlay.dismissOverlay();
        } catch { /* non-fatal */ }
        clearAssignmentNotifications();
      }
    };

    checkPendingAccept();
    const sub = AppState.addEventListener('change', (nextState) => {
      try {
        (SpinzoOverlay as any).setAppInForeground?.(nextState === 'active');
      } catch { /* non-fatal */ }
      if (nextState === 'active') {
        checkPendingAccept();
      }
    });
    return () => {
      sub.remove();
      try {
        (SpinzoOverlay as any).setAppInForeground?.(false);
      } catch { /* non-fatal */ }
    };
  }, []);

  // Initialize live listeners for all authenticated ops staff so
  // task announcements + shift state + GlobalAssignmentModal work.
  const effectiveRole = activeRole || staffRole;

  useEffect(() => {
    const role = activeRole || staffRole;
    if (uid && role) {
      useOpsStaffStore.getState().initialize(uid, role);
      if (role !== 'rider') {
        useStoreResourcesStore.getState().initialize();
      }
      if (role === 'helper' || role === 'iron') {
        useOrderFeedStore.getState().initialize(role);
        useOpsProcessStore.getState().initialize(uid);
        useStaffRosterStore.getState().initialize();
        useHelperRulesStore.getState().subscribe();
      }
      if (role === 'supervisor' || role === 'admin') {
        useOrderFeedStore.getState().initialize(role);
        useStaffRosterStore.getState().initialize();
        useOpsProcessStore.getState().initialize(uid || '');
        useHelperRulesStore.getState().subscribe();
      }
    }
  }, [uid, activeRole, staffRole]);

  // Dynamic shift hours (6 AM – 1 AM+): staff stay logged in until they explicitly clock out / log out.

  // Loading safety escape: never keep staff stuck on black screen if network hangs
  const [initTimeoutPassed, setInitTimeoutPassed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setInitTimeoutPassed(true), 3500);
    return () => clearTimeout(timer);
  }, []);

  if (!authInitialized && !initTimeoutPassed) {
    return (
      <View style={{ flex: 1, backgroundColor: '#0F172A', justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator size="large" color="#3B82F6" />
      </View>
    );
  }

  return (
    <>
      {isLoggedIn && <LifecycleNotificationsBridge />}
      {isLoggedIn && effectiveRole === 'rider' && <RiderLocationBridge />}
      {isLoggedIn && hasGrantedPermissions && <OverlayPermissionBanner />}
      <Stack.Navigator screenOptions={{ headerShown: false, freezeOnBlur: true }}>
        {!isLoggedIn ? (
          <Stack.Screen name="Login" component={LoginScreen} />
        ) : !activeRole ? (
          <Stack.Screen name="NotInRoster" component={NotInRosterScreen} />
        ) : (!permissionsLoaded && !initTimeoutPassed) ? (
          <Stack.Screen name="Permissions">
            {() => (
              <View style={{ flex: 1, backgroundColor: '#0F172A', justifyContent: 'center', alignItems: 'center' }}>
                <ActivityIndicator size="large" color="#3B82F6" />
              </View>
            )}
          </Stack.Screen>
        ) : !hasGrantedPermissions ? (
          <Stack.Screen name="Permissions">
            {() => <PermissionsScreen onComplete={handlePermissionsComplete} />}
          </Stack.Screen>
        ) : (
          <Stack.Screen name="Main" component={AppTabs} />
        )}
        <Stack.Screen
          name="OrderDetail"
          component={OrderDetailScreen}
          options={{ presentation: 'modal' }}
        />
        <Stack.Screen
          name="CustomerDetail"
          component={CustomerDetailScreen}
        />
        <Stack.Screen
          name="OperationsRecord"
          component={OperationsRecordSheet}
        />
      </Stack.Navigator>
      {isLoggedIn && effectiveRole === 'rider' && <GlobalAssignmentModal />}
      {isLoggedIn && (effectiveRole === 'helper' || effectiveRole === 'iron') && <GlobalHelperAlertHost />}
    </>
  );
}
