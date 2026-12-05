import React, { useMemo, useState, useEffect, useRef } from 'react';
import { View, Text, ScrollView, TouchableOpacity, TextInput, ActivityIndicator, KeyboardAvoidingView, Platform, Modal, Image } from 'react-native';
import { X, Play, AlertCircle, AlertTriangle, MoreHorizontal, Calendar, Phone, MapPin, MessageCircle, UserPlus, Navigation, Undo2, Droplets, Sun, Check, Shirt, Camera, Clock, CheckCircle2, Eye, Lock, Pencil, Wind, ChevronDown, ChevronUp, Zap, Truck, KeyRound, Video, RefreshCw } from 'lucide-react-native';
import { Linking, Alert } from 'react-native';
import { QRScanner } from '../../components/QRScanner';
import { EditOrderModal } from '../../components/EditOrderModal';
import { DamageReportModal } from '../../components/DamageReportModal';
import { CancelOrderModal } from '../../components/Supervisor/CancelOrderModal';
import { RescheduleModal } from '../../components/Supervisor/RescheduleModal';
import { AssignRiderModal } from '../../components/Supervisor/AssignRiderModal';
import { AssignHelperModal } from '../../components/Supervisor/AssignHelperModal';
import { ReturnDeliveryModal, ReturnDeliveryOptions } from '../../components/Supervisor/ReturnDeliveryModal';
import { EmergencyOverrideModal } from '../../components/Supervisor/EmergencyOverrideModal';
import { ResetMachineCycleModal } from '../../components/Supervisor/ResetMachineCycleModal';
import { MachineTimerSyncModal } from '../../components/MachineTimerSyncModal';
import {
  formatLateSyncBadge,
  LATE_START_FINE_AMOUNT,
  MachineSyncStep,
} from '../../utils/machineSync';
import { useAuthStore } from '../../store/authStore';
import { useOpsProcessStore, OpsProcessingResult } from '../../store/opsProcessStore';
import { useOpsStaffStore } from '../../store/opsStaffStore';
import { useOrderFeedStore } from '../../store/orderFeedStore';
import { useStaffRosterStore } from '../../store/staffRosterStore';
import { serviceSummary, orderTotal, parseOrderTokens, formatItemSummary, slotLabel, getPickupInfo, formatDateTime, computePickupBenchmark, computeDeliveryBenchmark, isExpressOrder } from '../../utils/orderFeed';
import { computeOrderUrgency, getOrderTimestamps, formatCompactDateTime, formatCompactDuration, toEpochMs } from '../../utils/orderUrgency';
import { currentStep, isDone, stage, stepLabel, GarmentsRecord, OpsProcess } from '../../utils/opsProcess';
import { opsTimeline } from '../../utils/opsTimeline';
import {
  aggregateMultiLoadOrder,
  buildMultiLoadPipelines,
  buildPipelinesFromOrderTimings,
  resolveParentOrderId,
  sortSplitProcesses,
} from '../../utils/multiLoad';
import {
  hasPackagingDraftProgress,
  packagingDraftKey,
} from '../../utils/packagingDraft';
import { usePackagingDraftStore } from '../../store/packagingDraftStore';
import { MultiLoadPipelineCard } from '../../components/MultiLoadPipelineCard';
import { printGarmentLabels } from '../../utils/labelPrint';
import { verifyStoreOTP } from '../../utils/opsPickup';
import { canStartStage } from './ProcessingScreen';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { PackagingVerification } from '../../components/PackagingVerification';
import { WorkflowSteps } from '../../components/WorkflowSteps';
import { useStoreResourcesStore } from '../../store/storeResourcesStore';
import { useHelperRulesStore } from '../../store/helperRulesStore';
import { isHelperAllowedForStage } from '../../utils/helperEligibility';
import { useResponsive } from '../../utils/useResponsive';
import { stopAlarm, isAlertActive } from '../../utils/alerts';
import { clearAssignmentNotifications } from '../../utils/systemNotifications';
import { SpinzoOverlay } from 'spinzo-overlay';
import { useShallow } from 'zustand/react/shallow';

const silenceActiveAlerts = () => {
  if (!isAlertActive()) return;
  stopAlarm();
  clearAssignmentNotifications();
  if (Platform.OS === 'android') {
    try {
      SpinzoOverlay.dismissOverlay();
    } catch { /* non-fatal */ }
  }
};

type Props = NativeStackScreenProps<RootStackParamList, 'OrderDetail'>;

const friendlyScanError = (code: string): string => {
  const map: Record<string, string> = {
    not_this_order: 'This label belongs to a different order.',
    already_registered: 'This garment is already registered.',
    not_in_count: "Label number is outside this order's garment count.",
    already_submitted: 'Tagging was already submitted for this order.',
    unauthorized: 'Only the helper who claimed this order can scan labels.',
    not_found: 'Order not found.',
  };
  return map[code] || code || 'Scan failed. Try again.';
};

const friendlyActionError = (code: string): string => {
  const map: Record<string, string> = {
    payment_required: 'This order is unpaid. The customer must pay in the SpinZo app before completing delivery.',
    already_claimed: 'This order is already claimed.',
    invalid_state: "This order isn't in a state that allows that action.",
    unauthorized: "You're not assigned to this stage.",
    already_started: 'This stage is already started.',
    already_completed: 'This stage is already complete.',
    not_found: 'Order not found.',
    not_all_registered: 'Scan every garment before submitting.',
    use_submit: 'Use Submit Tagged Garments to finish tagging.',
  };
  return map[code] || code || 'Request failed.';
};

const fmtDT = (v: any): string => {
  if (!v) return '—';
  let ms: number;
  if (typeof v === 'number') ms = v;
  else if (typeof v.toMillis === 'function') ms = v.toMillis();
  else if (typeof v.seconds === 'number') ms = v.seconds * 1000;
  else ms = new Date(v).getTime();
  if (!ms || Number.isNaN(ms)) return '—';
  return new Date(ms).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

function WasherCycleMonitor({
  startedAt,
  detergentAddedAt,
  softenerAddedAt,
  onAddDetergent,
  onAddSoftener,
}: {
  startedAt: any;
  detergentAddedAt?: any;
  softenerAddedAt?: any;
  onAddDetergent: () => Promise<void>;
  onAddSoftener: () => Promise<void>;
}) {
  const [now, setNow] = useState(Date.now());
  const [addingDetergent, setAddingDetergent] = useState(false);
  const [addingSoftener, setAddingSoftener] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const startMs = typeof startedAt?.toMillis === 'function'
    ? startedAt.toMillis()
    : startedAt?.seconds
    ? startedAt.seconds * 1000
    : new Date(startedAt).getTime();

  const elapsedMs = Math.max(0, now - startMs);
  const elapsedSec = Math.floor(elapsedMs / 1000);
  const totalSec = 36 * 60; // 2160 seconds
  const progressPercent = Math.min(100, Math.round((elapsedSec / totalSec) * 100));

  const formatMinSec = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const isDetergentDue = elapsedSec >= 180 && !detergentAddedAt;
  const isSoftenerDue = elapsedSec >= 1260 && !softenerAddedAt;
  const isWashComplete = elapsedSec >= 2160;

  const handleDetergent = () => {
    // Optimistic markChemicalAdded updates detergentAddedAt immediately (0ms!)
    void onAddDetergent();
  };

  const handleSoftener = () => {
    // Optimistic markChemicalAdded updates softenerAddedAt immediately (0ms!)
    void onAddSoftener();
  };

  return (
    <View className="mb-4 bg-purple-50/60 rounded-2xl p-4 border border-purple-100 shadow-sm">
      <View className="flex-row items-center justify-between mb-3">
        <View className="flex-row items-center gap-2">
          <Droplets size={18} color="#994bff" />
          <Text className="text-gray-900 font-bold text-sm">36-Min Wash Cycle</Text>
        </View>
        <Text className="text-[#994bff] font-black text-base">{formatMinSec(elapsedSec)} / 36:00</Text>
      </View>

      {/* Progress Bar */}
      <View className="h-2.5 bg-gray-200 rounded-full overflow-hidden mb-4">
        <View
          className="h-full bg-[#994bff] rounded-full"
          style={{ width: `${progressPercent}%` }}
        />
      </View>

      {/* Milestones Info Grid */}
      <View className="gap-2.5">
        {/* Detergent milestone @ 3 min */}
        <View className={`p-3 rounded-xl border ${isDetergentDue ? 'bg-amber-50 border-amber-300 shadow-sm' : detergentAddedAt ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-gray-100'}`}>
          <View className="flex-row items-center justify-between">
            <View className="flex-row items-center gap-2 flex-1 mr-2">
              <View className={`w-7 h-7 rounded-full items-center justify-center ${detergentAddedAt ? 'bg-emerald-100' : isDetergentDue ? 'bg-amber-100' : 'bg-gray-100'}`}>
                <Text className="text-xs font-bold text-gray-700">3m</Text>
              </View>
              <View className="flex-1">
                <Text className="text-gray-900 font-bold text-xs">Detergent (3 Min)</Text>
                <Text className="text-gray-500 text-[11px]">
                  {detergentAddedAt
                    ? 'Added to washer'
                    : isDetergentDue
                    ? 'Due right now! Add detergent'
                    : `Due in ${Math.max(1, Math.ceil((180 - elapsedSec) / 60))} min`}
                </Text>
              </View>
            </View>

            {detergentAddedAt ? (
              <View className="bg-emerald-100 px-2.5 py-1 rounded-full flex-row items-center gap-1">
                <Check size={12} color="#059669" />
                <Text className="text-emerald-700 font-bold text-xs">Added</Text>
              </View>
            ) : isDetergentDue ? (
              <TouchableOpacity
                onPress={handleDetergent}
                disabled={addingDetergent}
                className="bg-amber-500 px-3 py-1.5 rounded-lg active:scale-95"
              >
                {addingDetergent ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-white font-bold text-xs">Mark Added ✓</Text>
                )}
              </TouchableOpacity>
            ) : (
              <Text className="text-gray-400 text-xs font-medium">Pending</Text>
            )}
          </View>
        </View>

        {/* Softener milestone @ 21 min (15m left on 36m wash) */}
        <View className={`p-3 rounded-xl border ${isSoftenerDue ? 'bg-purple-50 border-purple-300 shadow-sm' : softenerAddedAt ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-gray-100'}`}>
          <View className="flex-row items-center justify-between">
            <View className="flex-row items-center gap-2 flex-1 mr-2">
              <View className={`w-7 h-7 rounded-full items-center justify-center ${softenerAddedAt ? 'bg-emerald-100' : isSoftenerDue ? 'bg-purple-100' : 'bg-gray-100'}`}>
                <Text className="text-xs font-bold text-gray-700">21m</Text>
              </View>
              <View className="flex-1">
                <Text className="text-gray-900 font-bold text-xs">Fabric Softener (21 Min · 15m left)</Text>
                <Text className="text-gray-500 text-[11px]">
                  {softenerAddedAt
                    ? 'Added to washer'
                    : isSoftenerDue
                    ? 'Due right now! Add softener'
                    : `Due in ${Math.max(1, Math.ceil((1260 - elapsedSec) / 60))} min`}
                </Text>
              </View>
            </View>

            {softenerAddedAt ? (
              <View className="bg-emerald-100 px-2.5 py-1 rounded-full flex-row items-center gap-1">
                <Check size={12} color="#059669" />
                <Text className="text-emerald-700 font-bold text-xs">Added</Text>
              </View>
            ) : isSoftenerDue ? (
              <TouchableOpacity
                onPress={handleSoftener}
                disabled={addingSoftener}
                className="bg-[#994bff] px-3 py-1.5 rounded-lg active:scale-95"
              >
                {addingSoftener ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text className="text-white font-bold text-xs">Mark Added ✓</Text>
                )}
              </TouchableOpacity>
            ) : (
              <Text className="text-gray-400 text-xs font-medium">Pending</Text>
            )}
          </View>
        </View>

        {/* Cycle completion banner @ 36 min */}
        {isWashComplete && (
          <View className="bg-emerald-50 border border-emerald-300 p-3 rounded-xl flex-row items-center gap-2">
            <Check size={16} color="#059669" />
            <Text className="text-emerald-800 font-bold text-xs flex-1">
              36-minute wash cycle completed! Ready to unload and move to dryer.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

function DryerCycleMonitor({
  startedAt,
}: {
  startedAt: any;
}) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const startMs = typeof startedAt?.toMillis === 'function'
    ? startedAt.toMillis()
    : startedAt?.seconds
    ? startedAt.seconds * 1000
    : new Date(startedAt).getTime();

  const elapsedMs = Math.max(0, now - startMs);
  const elapsedSec = Math.floor(elapsedMs / 1000);
  const totalSec = 40 * 60; // 2400 seconds (standard 40-min drying cycle)
  const progressPercent = Math.min(100, Math.round((elapsedSec / totalSec) * 100));

  const formatMinSec = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const isCycleDone = elapsedSec >= 2400;
  const isMinLocked = elapsedSec < 1800; // 30-min minimum accidental-completion lock
  const lockMinutesLeft = Math.max(1, Math.ceil((1800 - elapsedSec) / 60));
  const cycleMinutesLeft = Math.max(1, Math.ceil((2400 - elapsedSec) / 60));

  return (
    <View className={`mb-4 rounded-2xl p-4 border shadow-sm ${isCycleDone ? 'bg-emerald-50/70 border-emerald-200' : 'bg-purple-50/60 border-purple-100'}`}>
      <View className="flex-row items-center justify-between mb-3">
        <View className="flex-row items-center gap-2">
          <Wind size={18} color={isCycleDone ? '#059669' : '#994bff'} />
          <Text className="text-gray-900 font-bold text-sm">40-Min Drying Cycle</Text>
        </View>
        <Text className={`font-black text-base ${isCycleDone ? 'text-emerald-700' : 'text-[#994bff]'}`}>
          {formatMinSec(elapsedSec)} / 40:00
        </Text>
      </View>

      {/* Progress Bar */}
      <View className="h-2.5 bg-gray-200 rounded-full overflow-hidden mb-3">
        <View
          className={`h-full rounded-full ${isCycleDone ? 'bg-emerald-500' : 'bg-[#994bff]'}`}
          style={{ width: `${progressPercent}%` }}
        />
      </View>

      {/* Status banner */}
      {isCycleDone ? (
        <View className="bg-emerald-100/80 border border-emerald-300 p-3 rounded-xl flex-row items-center gap-2.5">
          <CheckCircle2 size={18} color="#059669" />
          <View className="flex-1">
            <Text className="text-emerald-900 font-extrabold text-xs uppercase tracking-wider">
              Drying Cycle Complete
            </Text>
            <Text className="text-emerald-800 text-xs mt-0.5">
              40-minute drying cycle finished. Clothes are dry and ready to unload.
            </Text>
          </View>
        </View>
      ) : (
        <View className="bg-amber-50/90 border border-amber-200 p-3 rounded-xl flex-row items-center gap-2.5">
          <Lock size={16} color="#d97706" />
          <View className="flex-1">
            <View className="flex-row items-center justify-between flex-wrap gap-1">
              <Text className="text-amber-900 font-bold text-xs uppercase tracking-wider">
                Machine Running · Tumble & Heat
              </Text>
              <Text className="text-amber-800 font-black text-xs">
                {isMinLocked ? `${lockMinutesLeft}m lock left` : `${cycleMinutesLeft}m to 40m`}
              </Text>
            </View>
            <Text className="text-amber-700 text-[11px] mt-0.5">
              {isMinLocked
                ? `30m safety lock active · ${cycleMinutesLeft}m remaining in 40-min cycle.`
                : `Safety lock passed · ${cycleMinutesLeft}m left for full 40-min drying cycle.`}
            </Text>
          </View>
        </View>
      )}
    </View>
  );
}

export function OrderDetailScreen({ route, navigation }: Props) {
  const { orderId, processId: initialProcessId } = route.params;
  const user = useAuthStore(s => s.user);
  const activeRole = useAuthStore(s => s.activeRole);
  const order = useOrderFeedStore(s => s.orderById?.[orderId]);
  const liveOrderProcesses = useOpsProcessStore(
    useShallow(s => sortSplitProcesses(s.processes.filter(p => resolveParentOrderId(p) === orderId)))
  );
  const fetchedOrderProcesses = useOpsProcessStore(s => s.completedProcessesByOrderId[orderId]);
  const fetchProcessesForOrder = useOpsProcessStore(s => s.fetchProcessesForOrder);
  const orderProcesses = useMemo(() => {
    if (!fetchedOrderProcesses || fetchedOrderProcesses.length === 0) return liveOrderProcesses;
    const merged = new Map<string, OpsProcess>();
    for (const p of fetchedOrderProcesses) merged.set(p.id, p);
    for (const p of liveOrderProcesses) merged.set(p.id, p);
    return sortSplitProcesses(Array.from(merged.values()));
  }, [liveOrderProcesses, fetchedOrderProcesses]);
  const claim = useOpsProcessStore(s => s.claim);
  const startStep = useOpsProcessStore(s => s.startStep);
  const completeStep = useOpsProcessStore(s => s.completeStep);
  const printLabels = useOpsProcessStore(s => s.printLabels);
  const scanGarment = useOpsProcessStore(s => s.scanGarment);
  const scanGarmentsBatch = useOpsProcessStore(s => s.scanGarmentsBatch);
  const tagAllGarments = useOpsProcessStore(s => s.tagAllGarments);
  const unregisterGarment = useOpsProcessStore(s => s.unregisterGarment);
  const submitTagging = useOpsProcessStore(s => s.submitTagging);
  const cancelOrder = useOpsProcessStore(s => s.cancelOrder);
  const reschedulePickup = useOpsProcessStore(s => s.reschedulePickup);
  const scheduleDelivery = useOpsProcessStore(s => s.scheduleDelivery);
  const markOutForDelivery = useOpsProcessStore(s => s.markOutForDelivery);
  const verifyDeliveryOTP = useOpsProcessStore(s => s.verifyDeliveryOTP);
  const clearActiveHelperTask = useOpsStaffStore(s => s.clearActiveHelperTask);
  const staffRole = useOpsStaffStore(s => s.staffDoc?.role);
  const staffPhone = useOpsStaffStore(s => s.staffDoc?.phone);
  const resources = useStoreResourcesStore(s => s.resources);
  const helperRules = useHelperRulesStore(s => s.rules);
  const { isDesktop, modalContainerStyle } = useResponsive();

  const [countText, setCountText] = useState('');
  const [printError, setPrintError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [otp, setOtp] = useState('');
  const [scannerVisible, setScannerVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showQualityVerification, setShowQualityVerification] = useState(false);

  const [machineStartedLocal, setMachineStartedLocal] = useState(false);
  
  // Track selected process ID
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(null);

  // Initialize selected process on load
  useEffect(() => {
    if (orderProcesses.length > 0 && !selectedProcessId) {
      setSelectedProcessId(initialProcessId || orderProcesses[0].id);
    }
  }, [orderProcesses, selectedProcessId, initialProcessId]);

  // The active process
  const process = useMemo(() => orderProcesses.find(p => p.id === selectedProcessId) || null, [orderProcesses, selectedProcessId]);

  const cur = process ? currentStep(process) : null;
  const curStage = cur ? stage(process!, cur) : undefined;
  const isSupervisor = activeRole === 'supervisor' || activeRole === 'admin' || staffRole === 'supervisor' || staffRole === 'admin';

  // On-demand session-cached fetch of completed ('done') ops_process docs when viewing
  // ready / out_for_delivery / delivered / cancelled orders or partially-completed multi-load orders.
  const refreshedTerminalRef = useRef<string | null>(null);
  useEffect(() => {
    if (!orderId) return;
    const statusLower = String(order?.status || '').toLowerCase();
    const isCompletedOrTerminal =
      statusLower === 'ready' ||
      statusLower === 'out_for_delivery' ||
      statusLower === 'delivered' ||
      statusLower === 'cancelled';

    const expectedLoadCount = Math.max(
      liveOrderProcesses.reduce((m, p) => Math.max(m, p.loadCount || p.siblingCount || 0), 0),
      Number(order?.loadCount || order?.opsDetails?.loadCount || 0)
    );
    const hasMissingDoneLoads = isSupervisor && expectedLoadCount > liveOrderProcesses.length;
    const shouldFetch =
      isCompletedOrTerminal ||
      hasMissingDoneLoads ||
      (isSupervisor && statusLower === 'processing' && liveOrderProcesses.length === 0);

    if (!shouldFetch) return;

    const refreshKey = `${orderId}:${statusLower}`;
    const hasStaleCachedInProgress =
      isCompletedOrTerminal &&
      Array.isArray(fetchedOrderProcesses) &&
      fetchedOrderProcesses.some(p => !isDone(p)) &&
      refreshedTerminalRef.current !== refreshKey;

    if (hasStaleCachedInProgress) {
      refreshedTerminalRef.current = refreshKey;
      void fetchProcessesForOrder(orderId, true);
    } else if (fetchedOrderProcesses === undefined) {
      void fetchProcessesForOrder(orderId);
    }
  }, [
    orderId,
    order?.status,
    order?.loadCount,
    order?.opsDetails?.loadCount,
    isSupervisor,
    liveOrderProcesses,
    fetchedOrderProcesses,
    fetchProcessesForOrder,
  ]);

  // Granular machine-capacity subscription: only returns primitive counts/orderIds for the current machine step
  const machineCapacityState = useOpsProcessStore(
    useShallow(s => {
      if (!cur || (cur !== 'getting_washed' && cur !== 'getting_dried' && cur !== 'getting_ironed')) {
        return { runningOtherCount: 0, runningOrderIds: '' };
      }
      const running = s.processes
        .filter(p => currentStep(p) === cur && !!p.stages?.[cur]?.startedAt && !p.stages?.[cur]?.completedAt)
        .sort((a, b) => (toEpochMs(a.stages?.[cur]?.startedAt) ?? 0) - (toEpochMs(b.stages?.[cur]?.startedAt) ?? 0));
      const runningOtherCount = running.filter(p => p.orderId !== orderId).length;
      const runningOrderIds = running.map(p => p.orderId).join(',');
      return { runningOtherCount, runningOrderIds };
    })
  );

  const roster = useStaffRosterStore(s => s.roster);
  const assignedRider = order?.riderId ? roster.riders.find(r => r.uid === order.riderId) : null;
  const assignedRiderName = assignedRider?.name || order?.riderName;
  const pickupInfo = useMemo(() => getPickupInfo(order), [order]);
  const isAssignee = isSupervisor || (curStage?.assignee === user?.id);

  // If the stage is changed/completed, reset the local state
  useEffect(() => {
    setMachineStartedLocal(false);
  }, [cur]);

  const [showPackagingVerification, setShowPackagingVerification] = useState(false);

  const activePackagingDraftKey = useMemo(
    () => packagingDraftKey(orderId, process?.id),
    [orderId, process?.id]
  );
  const hasSavedPackagingDraft = usePackagingDraftStore(s =>
    hasPackagingDraftProgress(s.drafts[activePackagingDraftKey])
  );

  useEffect(() => {
    setShowPackagingVerification(false);
  }, [orderId, selectedProcessId]);
  
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [showRescheduleModal, setShowRescheduleModal] = useState(false);
  const [showAssignRiderModal, setShowAssignRiderModal] = useState(false);
  const [showAssignHelperModal, setShowAssignHelperModal] = useState(false);
  const [showReturnDeliveryModal, setShowReturnDeliveryModal] = useState(false);
  const [showEmergencyOverrideModal, setShowEmergencyOverrideModal] = useState(false);
  const [showResetMachineModal, setShowResetMachineModal] = useState(false);
  const [showMachineSyncModal, setShowMachineSyncModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDamageModal, setShowDamageModal] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const isTaggingState = useMemo(() => {
    if (!order) return false;
    const preProcessing = ['placed', 'confirmed', 'in_transit_to_store', 'pickup_completed'];
    if (preProcessing.includes(order.status)) return true;
    if (order.status === 'processing') {
      return cur === 'tagging' || !process?.stages?.tagging?.completedAt;
    }
    return false;
  }, [order?.status, cur, process?.stages?.tagging?.completedAt]);

  const [previewImage, setPreviewImage] = useState<string | null>(null);

  const done = process ? isDone(process) : false;
  const garments: GarmentsRecord = process?.garments || {};
  const registered = garments?.registered;
  const registeredKey = useMemo(() => {
    if (!registered || !Array.isArray(registered)) return '';
    return registered.map((r: any) => (typeof r === 'number' ? r : r.seq)).sort((a, b) => a - b).join(',');
  }, [registered]);

  const registeredSeqs = useMemo(() => {
    if (!registered || !Array.isArray(registered)) return [];
    return registered.map((r: any) => (typeof r === 'number' ? r : r.seq));
  }, [registeredKey]);

  const [optimisticSeqs, setOptimisticSeqs] = useState<number[]>([]);
  const optimisticSeqsRef = useRef<number[]>([]);

  useEffect(() => {
    setOptimisticSeqs(prev => {
      const hasNew = registeredSeqs.some(s => !prev.includes(s));
      if (!hasNew) {
        return prev; // Prevents re-render and infinite update depth loop
      }
      const merged = Array.from(new Set([...registeredSeqs, ...prev]));
      optimisticSeqsRef.current = merged;
      return merged;
    });
  }, [registeredKey]);

  const effectiveRegisteredSeqsSet = useMemo(() => new Set([...registeredSeqs, ...optimisticSeqs]), [registeredKey, optimisticSeqs]);
  const effectiveCount = effectiveRegisteredSeqsSet.size;
  const registeredCount = effectiveCount;

  const customerInitials = useMemo(() => {
    if (!order?.customerName) return 'C';
    const parts = order.customerName.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }, [order?.customerName]);

  const isCurrentMachineStep = cur === 'getting_washed' || cur === 'getting_dried';
  const cycleStartedAtMs = curStage?.startedAt
    ? (typeof (curStage.startedAt as any).toMillis === 'function'
        ? (curStage.startedAt as any).toMillis()
        : new Date((curStage.startedAt as any)).getTime())
    : 0;
  const machineElapsedSec = cycleStartedAtMs > 0 ? Math.floor((Date.now() - cycleStartedAtMs) / 1000) : 0;
  const isCycleLocked = isCurrentMachineStep && machineElapsedSec < 1800;
  const cycleLockMinLeft = Math.max(1, Math.ceil((1800 - machineElapsedSec) / 60));

  const aggregated = useMemo(() => aggregateMultiLoadOrder(order, orderProcesses), [order, orderProcesses]);

  const packagingPhotos = useMemo(() => {
    const list: string[] = [...aggregated.photos];
    const fromOrder = order?.qualityPhotos || order?.opsDetails?.qualityPhotos;
    if (Array.isArray(fromOrder)) {
      fromOrder.forEach(p => {
        if (typeof p === 'string' && p.trim() && !list.includes(p.trim())) list.push(p.trim());
      });
    } else if (typeof fromOrder === 'string' && fromOrder.trim() && !list.includes(fromOrder.trim())) {
      list.push(fromOrder.trim());
    }
    const fromProofUrl = order?.proofUrl;
    if (typeof fromProofUrl === 'string' && fromProofUrl.trim() && !list.includes(fromProofUrl.trim())) {
      list.push(fromProofUrl.trim());
    }
    return list;
  }, [aggregated.photos, order]);

  const packagingVideos = aggregated.videos;
  const bundlesCount = aggregated.totalBundles ?? order?.opsDetails?.packagingProof?.bundles ?? order?.packagingProof?.bundles ?? process?.stages?.packaging?.qualityProof?.bundles;
  const pickupBenchmark = useMemo(() => order ? computePickupBenchmark(order) : null, [order]);
  const deliveryBenchmark = useMemo(() => order ? computeDeliveryBenchmark(order) : null, [order]);
  const garmentCountDisplay = aggregated.totalGarments ?? process?.garments?.count ?? order?.garmentCount ?? order?.opsDetails?.garmentCount;
  const timestamps = useMemo(() => getOrderTimestamps(order), [order]);
  const urgency = useMemo(() => computeOrderUrgency(order), [order]);

  const stageTelemetry = useMemo(() => {
    const stageName = cur && !done
      ? stepLabel(cur)
      : done
      ? (order?.status === 'delivered' ? 'Delivered' : order?.status === 'out_for_delivery' ? 'Out for Delivery' : 'Ready')
      : order?.status
      ? order.status.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase())
      : 'Active';

    const stageAnchorMs =
      toEpochMs(curStage?.assignedAt) ??
      toEpochMs(curStage?.startedAt) ??
      toEpochMs(curStage?.acceptedAt) ??
      toEpochMs(curStage?.queuedAt);

    const isTerminal = done || order?.status === 'delivered' || order?.status === 'cancelled';
    const dwellStr = !isTerminal && stageAnchorMs !== null
      ? formatCompactDuration(Math.max(0, Date.now() - stageAnchorMs))
      : null;

    const directWeight = Number((order as any)?.totalWeight ?? (order as any)?.weight ?? (order as any)?.opsDetails?.weight);
    let weightKg: number | null = Number.isFinite(directWeight) && directWeight > 0 ? Math.round(directWeight * 10) / 10 : null;
    if (weightKg === null && Array.isArray(order?.items)) {
      const sum = order.items.reduce((acc: number, it: any) => {
        const w = Number(it?.weight ?? it?.kg ?? it?.quantityKg ?? 0);
        return acc + (Number.isFinite(w) && w > 0 ? w : 0);
      }, 0);
      if (sum > 0) weightKg = Math.round(sum * 10) / 10;
    }

    const loadParts: string[] = [];
    if (weightKg !== null) loadParts.push(`${weightKg} kg`);
    if (garmentCountDisplay) loadParts.push(`${garmentCountDisplay} pcs`);

    return {
      title: dwellStr ? `${stageName} · ${dwellStr}` : stageName,
      subtext: loadParts.length > 0
        ? loadParts.join(' · ')
        : (curStage?.assigneeName ? curStage.assigneeName : 'Awaiting count'),
    };
  }, [cur, done, order, curStage?.assignedAt, curStage?.startedAt, curStage?.acceptedAt, curStage?.queuedAt, curStage?.assigneeName, garmentCountDisplay]);
  const isTaggingDone = (process?.currentIndex ?? 0) > 0 || process?.status === 'done' || (order?.status !== 'placed' && order?.status !== 'confirmed' && order?.status !== 'in_transit_to_store');

  const damageReports = useMemo(() => {
    const raw: any[] = [];
    const fromOrder = (order as any)?.damageReports;
    if (Array.isArray(fromOrder)) raw.push(...fromOrder);
    const fromOpsDetails = (order as any)?.opsDetails?.damageReports;
    if (Array.isArray(fromOpsDetails)) raw.push(...fromOpsDetails);
    for (const p of orderProcesses) {
      const fromProc = (p as any)?.damageReports;
      if (Array.isArray(fromProc)) raw.push(...fromProc);
    }
    const seen = new Set<string>();
    const deduped: any[] = [];
    for (const r of raw) {
      if (!r || typeof r !== 'object') continue;
      const key = String(r.id || `${r.processId || ''}_${r.reportedAt || ''}_${Array.isArray(r.photos) ? r.photos.join(',') : ''}`);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(r);
    }
    return deduped;
  }, [order, orderProcesses]);

  const buildStageEvents = (stagesMap: Record<string, any> | undefined) => {
    if (!stagesMap || typeof stagesMap !== 'object') return [];
    const CANONICAL_ORDER = ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'];
    const normalized: Record<string, any> = {};
    Object.entries(stagesMap).forEach(([k, val]) => {
      if (!val || typeof val !== 'object') return;
      const canonicalKey = k === 'drying' ? 'getting_dried' : (k === 'ironing' ? 'getting_ironed' : (k === 'wash' ? 'getting_washed' : k));
      normalized[canonicalKey] = { ...(normalized[canonicalKey] || {}), ...val };
    });

    const presentKeys = Object.keys(normalized).filter(k => {
      const s = normalized[k];
      return !!(s?.startedAt || s?.completedAt || s?.queuedAt || s?.acceptedAt);
    });
    const orderedSteps = CANONICAL_ORDER.filter(s => presentKeys.includes(s));
    presentKeys.forEach(k => {
      if (!orderedSteps.includes(k)) orderedSteps.push(k);
    });

    return orderedSteps.map(step => {
      const s = normalized[step] || {};
      const computedRunMin =
        typeof s.startToCompleteMin === 'number'
          ? s.startToCompleteMin
          : typeof s.durationMs === 'number' && s.durationMs > 0
          ? Math.round(s.durationMs / 60000)
          : undefined;
      return {
        step,
        label: stepLabel(step),
        assigneeName: s.assigneeName,
        machineName: s.machineName,
        queuedAt: s.queuedAt,
        acceptedAt: s.acceptedAt,
        startedAt: s.startedAt,
        completedAt: s.completedAt,
        durationMs: s.durationMs,
        acceptToCompleteMin: s.acceptToCompleteMin,
        startToCompleteMin: computedRunMin,
        detergentAddedAt: s.detergentAddedAt,
        softenerAddedAt: s.softenerAddedAt,
        lateStartSync: s.lateStartSync,
        skipped: false,
        reached: true,
      };
    });
  };

  const timelineEvents = useMemo(() => {
    if (process) {
      const raw = opsTimeline(process);
      const activeOrDone = raw
        .filter(e => e.startedAt || e.completedAt || e.queuedAt || e.acceptedAt || e.assigneeName)
        .map(e => {
          const st = stage(process, e.step);
          return {
            ...e,
            machineName: st?.machineName,
            detergentAddedAt: st?.detergentAddedAt,
            softenerAddedAt: st?.softenerAddedAt,
            lateStartSync: st?.lateStartSync,
          };
        });
      if (activeOrDone.length > 0) return activeOrDone;
    }
    const timings =
      order?.stageTimings ||
      order?.opsDetails?.stageTimings ||
      order?.opsDetails?.stages ||
      (order as any)?.stages;
    return buildStageEvents(timings);
  }, [process, order]);

  const multiLoadPipelines = useMemo(() => {
    if (orderProcesses.length > 0) {
      return buildMultiLoadPipelines(orderProcesses);
    }
    return buildPipelinesFromOrderTimings(order);
  }, [orderProcesses, order]);

  const multiLoadTimings = useMemo(() => {
    if (aggregated.loadTimings.length <= 1) return [];
    return aggregated.loadTimings.map(loadSec => ({
      ...loadSec,
      events: buildStageEvents(loadSec.stages),
    }));
  }, [aggregated.loadTimings]);


  const runAction = async (fn: () => Promise<OpsProcessingResult>, onSuccess?: () => void) => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await fn();
      if (!res.ok) setActionError(friendlyActionError(res.error));
      else if (onSuccess) onSuccess();
    } finally {
      setBusy(false);
    }
  };

  const handleClaim = () => {
    silenceActiveAlerts();
    setActionError(null);
    // Optimistic 0ms patch runs synchronously in opsProcessStore.claim — don't block UI
    claim(orderId, order?.tokenNumber || '', order?.userId, order?.vendorId).then(res => {
      if (!res.ok && res.error !== 'already_claimed') {
        setActionError(friendlyActionError(res.error));
      }
    }).catch(() => {
      setActionError('Connection error. Please try again.');
    });
  };
  const handleStart = () => {
    silenceActiveAlerts();
    setActionError(null);
    clearActiveHelperTask();
    // Optimistic 0ms patch runs synchronously in opsProcessStore.startStep — don't block UI
    startStep(orderId, process?.id).then(res => {
      if (!res.ok && res.error !== 'already_started') {
        setActionError(friendlyActionError(res.error));
      }
    }).catch(() => {
      setActionError('Connection error. Please try again.');
    });
  };
  const handleComplete = () => {
    // Quality and Packaging verification required for packaging step
    silenceActiveAlerts();
    if (cur === 'packaging' && !showPackagingVerification) {
      setShowPackagingVerification(true);
      return;
    }
    setActionError(null);
    clearActiveHelperTask();
    // Optimistic 0ms patch runs synchronously in opsProcessStore.completeStep — navigate back immediately
    const promise = completeStep(orderId, process?.id);
    navigation.goBack();
    promise.then(res => {
      if (!res.ok && res.error !== 'already_completed' && res.error !== 'invalid_state') {
        Alert.alert('Update Failed', friendlyActionError(res.error));
      }
    }).catch(() => {
      Alert.alert('Connection Error', 'Failed to sync completion. Please check the floor board.');
    });
  };

  const handlePrint = async () => {
    const n = Number(countText.trim());
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      setPrintError('Enter a whole number of garments (1–500).');
      return;
    }
    setBusy(true);
    setPrintError(null);
    setActionError(null);
    try {
      const res = await printLabels(orderId, n, process?.id);
      if (res.ok) {
        // Physical label printing popup disabled per user request so scanning starts immediately
      } else if (!res.ok) {
        setPrintError(friendlyActionError(res.error));
      } else {
        setPrintError('No labels returned. Try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleScan = async (data: string) => {
    setScanError(null);
    setActionError(null);

    const totalCount = garments?.count || 0;
    if (totalCount === 0) return;

    const currentAssigned = optimisticSeqsRef.current;
    if (currentAssigned.length >= totalCount) {
      setScannerVisible(false);
      return;
    }

    let targetSeq: number | undefined;
    if (typeof data === 'string' && data.startsWith(`SPNZ:${orderId}:`)) {
      const parts = data.split(':');
      const parsed = parseInt(parts[2], 10);
      if (!isNaN(parsed) && parsed >= 1 && parsed <= totalCount) {
        if (!currentAssigned.includes(parsed)) {
          targetSeq = parsed;
        } else {
          return;
        }
      }
    }

    // Dummy QR fallback: pick the first un-assigned sequence number
    if (!targetSeq) {
      targetSeq = Array.from({ length: totalCount })
        .map((_, i) => i + 1)
        .find(seq => !currentAssigned.includes(seq));
    }

    if (!targetSeq) {
      setScannerVisible(false);
      return;
    }

    // Optimistically update immediately
    const nextAssigned = [...currentAssigned, targetSeq];
    optimisticSeqsRef.current = nextAssigned;
    setOptimisticSeqs(nextAssigned);

    if (nextAssigned.length >= totalCount) {
      setTimeout(() => setScannerVisible(false), 500);
    }

    // Dispatch scanGarment in background without blocking camera frame rate
    const expectedQr = `SPNZ:${orderId}:${targetSeq}`;
    scanGarment(orderId, expectedQr, process?.id).then(res => {
      if (!res.ok && res.error !== 'already_registered') {
        optimisticSeqsRef.current = optimisticSeqsRef.current.filter((s: number) => s !== targetSeq);
        setOptimisticSeqs(optimisticSeqsRef.current);
        setScanError(friendlyScanError(res.error));
      }
    }).catch(err => {
      console.warn('scanGarment error:', err);
    });
  };

  const handleTagAll = async () => {
    const totalCount = garments?.count || 0;
    if (totalCount === 0) return;
    const all = Array.from({ length: totalCount }, (_, i) => i + 1);
    optimisticSeqsRef.current = all;
    setOptimisticSeqs(all);
    setScannerVisible(false);

    try {
      const res = await tagAllGarments(orderId, process?.id);
      if (!res.ok) {
        const regSet = new Set(registeredSeqs);
        const missingQrs = all
          .filter((s: number) => !regSet.has(s))
          .map((seq: number) => `SPNZ:${orderId}:${seq}`);
        if (missingQrs.length > 0) {
          await scanGarmentsBatch(process?.id || orderId, missingQrs);
        }
      }
    } catch (e) {
      console.warn('tagAllGarments failed', e);
    }
  };

  const handleToggleGarment = async (seq: number) => {
    if (effectiveRegisteredSeqsSet.has(seq)) {
      optimisticSeqsRef.current = optimisticSeqsRef.current.filter((s: number) => s !== seq);
      setOptimisticSeqs(optimisticSeqsRef.current);
      await unregisterGarment(orderId, seq, process?.id);
    } else {
      const nextAssigned = [...optimisticSeqsRef.current, seq];
      optimisticSeqsRef.current = nextAssigned;
      setOptimisticSeqs(nextAssigned);
      await scanGarment(orderId, `SPNZ:${orderId}:${seq}`, process?.id);
    }
  };

  const handleSubmitTagging = () => {
    silenceActiveAlerts();
    setActionError(null);
    clearActiveHelperTask();
    const promise = submitTagging(orderId, process?.id);
    navigation.goBack();
    promise.then(res => {
      if (!res.ok && res.error !== 'already_submitted') {
        Alert.alert('Tagging Failed', friendlyActionError(res.error));
      }
    }).catch(() => {
      Alert.alert('Connection Error', 'Failed to submit tagging. Please check the floor board.');
    });
  };

  const handleCancelOrder = async (reason: string, note: string) => {
    if (!order) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await cancelOrder(orderId, order.userId, reason, note);
      if (!res.ok) setActionError(friendlyActionError(res.error));
      else {
        setActionSuccess("Order cancelled successfully.");
        setTimeout(() => setActionSuccess(null), 5000);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReschedule = async (dateStr: string, slot: string) => {
    if (!order) return;
    setBusy(true);
    setActionError(null);
    try {
      const isDelivery = order.status === 'ready';
      const res = isDelivery 
        ? await scheduleDelivery(orderId, order.userId, dateStr, slot)
        : await reschedulePickup(orderId, order.userId, dateStr, slot);
        
      if (!res.ok) setActionError(friendlyActionError(res.error));
      else {
        setActionSuccess(`${isDelivery ? 'Delivery' : 'Pickup'} rescheduled successfully.`);
        setTimeout(() => setActionSuccess(null), 5000);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleMarkOutForDelivery = async () => {
    if (!order) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await markOutForDelivery(orderId, order.userId);
      if (!res.ok) setActionError(friendlyActionError(res.error));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyDeliveryOTP = async () => {
    if (!order || !otp) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await verifyDeliveryOTP(orderId, order.userId, otp);
      if (!res.ok) setActionError(friendlyActionError(res.error));
      else {
        setActionSuccess("Delivery verified successfully.");
        setTimeout(() => setActionSuccess(null), 5000);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmStoreHandover = async () => {
    if (!order?.storeOTP) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await verifyStoreOTP(orderId, order.storeOTP);
      if (!res.ok) {
        setActionError(friendlyActionError(res.error || 'Failed to verify handover'));
      } else {
        setActionSuccess("Store handover verified successfully.");
        setTimeout(() => setActionSuccess(null), 5000);
      }
    } catch (err: any) {
      setActionError(friendlyActionError(err?.message || 'Handover verification failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleUnassignPickup = async () => {
    setBusy(true);
    try {
      const res = await useOpsProcessStore.getState().unassignPickup(orderId, order?.userId || '');
      setBusy(false);
      if (!res.ok) setActionError(friendlyActionError(res.error || 'unknown'));
    } catch (e: any) {
      setBusy(false);
      setActionError(friendlyActionError(e?.message || 'request_failed'));
    }
  };

  const handleUnassignDelivery = () => {
    setShowReturnDeliveryModal(true);
  };

  const handleConfirmReturnDelivery = async (options: ReturnDeliveryOptions) => {
    setBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const targetUserId = order?.userId || orderProcesses[0]?.userId || '';
      const res = await useOpsProcessStore.getState().unassignDelivery(orderId, targetUserId, options);
      setBusy(false);
      if (!res.ok) {
        const msg = friendlyActionError(res.error || 'unknown');
        setActionError(msg);
        throw new Error(msg);
      } else {
        const successMsg = options.resetSlot
          ? 'Order unassigned and returned to Store Ready Rack (slot reset for reschedule).'
          : 'Order unassigned and returned to Store Ready Rack.';
        setActionSuccess(successMsg);
        setTimeout(() => setActionSuccess(null), 5000);
      }
    } catch (e: any) {
      setBusy(false);
      const msg = friendlyActionError(e?.message || 'request_failed');
      setActionError(msg);
      throw new Error(msg);
    }
  };

  const handleUnassignHelper = async (clearStartedAt = false) => {
    if (!process || !order) return;
    setBusy(true);
    try {
      const res = await useOpsProcessStore.getState().unassignStep(order.id, process.id, order.userId || '', clearStartedAt);
      setBusy(false);
      if (!res.ok) setActionError(friendlyActionError(res.error || 'unknown'));
    } catch (e: any) {
      setBusy(false);
      setActionError(friendlyActionError(e?.message || 'request_failed'));
    }
  };

  const handleUndoMachineStart = () => {
    if (!process || !order) return;
    setShowResetMachineModal(true);
  };

  const handleConfirmResetMachine = async () => {
    await handleUnassignHelper(true);
    setActionSuccess('Machine cycle reset. Order moved back to queue.');
    setTimeout(() => setActionSuccess(null), 5000);
  };

  const handleConfirmEmergencyOverride = async (reason: string) => {
    await handleComplete();
    setActionSuccess(`Emergency override executed (${reason}). Cycle completed.`);
    setTimeout(() => setActionSuccess(null), 5000);
  };

  const handleWhatsApp = () => {
    if (!order || !order.customerPhone) return;
    const phone = order.customerPhone.replace(/\D/g, '');
    const finalPhone = phone.startsWith('91') ? phone : `91${phone}`;
    let message = `Hi ${order.customerName || 'Customer'},\n\nI'm reaching out from *SpinZo* regarding your order *#${orderId.slice(-6).toUpperCase()}*.`;
    if (order.status === 'ready') {
      message += `\n\nYour order is *Packed & Ready*! 🧺\nPlease schedule your delivery slot in the app to receive your fresh clothes.`;
    }
    const url = `whatsapp://send?text=${encodeURIComponent(message)}&phone=${finalPhone}`;
    Linking.openURL(url).catch(() => {
      Linking.openURL(`https://wa.me/${finalPhone}?text=${encodeURIComponent(message)}`);
    });
  };

  const started = !!curStage?.startedAt;
  const completed = !!curStage?.completedAt;

  const isMachineCapacityFull = useMemo(() => {
    if (!cur || (cur !== 'getting_washed' && cur !== 'getting_dried' && cur !== 'getting_ironed')) return false;
    const isWash = cur === 'getting_washed';
    const isDry = cur === 'getting_dried';
    const maxCapacity = isWash ? resources.washers : isDry ? resources.dryers : resources.ironingStations;
    return machineCapacityState.runningOtherCount >= maxCapacity;
  }, [cur, machineCapacityState.runningOtherCount, resources.washers, resources.dryers, resources.ironingStations]);

  const machineBadge = useMemo(() => {
    if (curStage?.machineName) return curStage.machineName;
    if (!cur || (cur !== 'getting_washed' && cur !== 'getting_dried')) return null;
    const isWash = cur === 'getting_washed';
    const names = isWash
      ? (resources.washerNames || ['Washer 1', 'Washer 2'])
      : (resources.dryerNames || ['Dryer 1', 'Dryer 2']);

    const runningIds = machineCapacityState.runningOrderIds
      ? machineCapacityState.runningOrderIds.split(',')
      : [];

    if (started) {
      const idx = runningIds.indexOf(orderId);
      const assignedName = names[idx >= 0 ? idx : 0] || (isWash ? 'Washer' : 'Dryer');
      return assignedName;
    } else {
      const freeIdx = runningIds.length;
      if (freeIdx >= names.length) {
        return 'All in Use';
      }
      const nextMachine = names[freeIdx] || names[0];
      return nextMachine;
    }
  }, [cur, curStage?.machineName, started, machineCapacityState.runningOrderIds, orderId, resources.washerNames, resources.dryerNames]);

  const statusLabel = !process
    ? order?.status === 'pickup_completed' ? 'Ready to tag' : (order?.status?.replace('_', ' ') || 'Pending')
    : done ? 'Complete' : cur ? stepLabel(cur) : 'No steps';

  const stepArr = process?.steps || [];
  const currentIndex = cur ? stepArr.indexOf(cur) : (done ? stepArr.length : 0);

  // View sections based on stage
  const renderTagging = () => {
    if (garments?.count == null) {
      return (
        <View className="bg-white rounded-xl p-5 mb-4 shadow-sm border border-gray-100">
          <View className="flex-row items-center justify-between gap-2 mb-4">
            <Text className="text-gray-900 font-bold text-lg flex-1" numberOfLines={1}>Garment Registration</Text>
            <View className="flex-row items-center gap-1.5 shrink-0">
              {process && (
                <TouchableOpacity
                  onPress={() => setShowDamageModal(true)}
                  className="flex-row items-center bg-amber-50 border border-amber-300 px-2.5 py-1 rounded-lg active:opacity-70"
                >
                  <AlertTriangle size={12} color="#d97706" />
                  <Text className="text-amber-700 text-xs font-bold ml-1">Report</Text>
                </TouchableOpacity>
              )}
              {isTaggingState && (
                <TouchableOpacity
                  onPress={() => setShowEditModal(true)}
                  className="flex-row items-center bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-lg active:opacity-70"
                >
                  <Pencil size={12} color="#2563eb" />
                  <Text className="text-blue-600 text-xs font-bold ml-1">Edit Order</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
          <Text className="text-gray-500 mb-2">How many garments are in this order?</Text>
          <View className="flex-row gap-3">
            <TextInput
              className="flex-1 bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-lg font-bold text-gray-900"
              keyboardType="number-pad"
              value={countText}
              onChangeText={setCountText}
              placeholder="e.g. 5"
              editable={!busy}
            />
            <TouchableOpacity
              onPress={handlePrint}
              disabled={busy || !countText.trim()}
              className={`px-6 rounded-xl justify-center ${busy || !countText.trim() ? 'bg-gray-200' : 'bg-[#994bff]'}`}
            >
              {busy ? <ActivityIndicator color="#fff" /> : <Text className="text-white font-bold">Save & Start Scan</Text>}
            </TouchableOpacity>
          </View>
          {printError && <Text className="text-red-500 text-sm mt-2 font-medium">{printError}</Text>}
        </View>
      );
    }

    const allRegistered = (garments?.count || 0) > 0 && effectiveCount >= (garments?.count || 0);

    return (
      <View className="bg-white rounded-xl p-5 mb-4 shadow-sm border border-gray-100">
        <View className="flex-row items-center justify-between gap-2 mb-4">
          <Text className="text-gray-900 font-bold text-lg flex-1" numberOfLines={1}>Garment Scanning</Text>
          <View className="flex-row items-center gap-1.5 shrink-0">
            {process && (
              <TouchableOpacity
                onPress={() => setShowDamageModal(true)}
                className="flex-row items-center bg-amber-50 border border-amber-300 px-2.5 py-1 rounded-lg active:opacity-70"
              >
                <AlertTriangle size={12} color="#d97706" />
                <Text className="text-amber-700 text-xs font-bold ml-1">Report</Text>
              </TouchableOpacity>
            )}
            {isTaggingState && (
              <TouchableOpacity
                onPress={() => setShowEditModal(true)}
                className="flex-row items-center bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-lg active:opacity-70"
              >
                <Pencil size={12} color="#2563eb" />
                <Text className="text-blue-600 text-xs font-bold ml-1">Edit Order</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
        
        <View className="flex-row items-center justify-between mb-4 bg-gray-50 p-4 rounded-xl border border-gray-100">
          <View>
            <Text className="text-gray-900 font-bold text-2xl">{effectiveCount} / {garments?.count ?? 0}</Text>
            <Text className="text-gray-500 text-xs uppercase tracking-wider">Garments Scanned</Text>
          </View>
          <View className="flex-row items-center gap-2">
            {!allRegistered && (
              <TouchableOpacity
                onPress={handleTagAll}
                disabled={busy}
                className="px-3 py-2.5 rounded-xl bg-purple-50 border border-purple-200 active:bg-purple-100"
              >
                <Text className="text-purple-700 font-bold text-xs">⚡ Tag All</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={() => setScannerVisible(true)}
              disabled={busy || allRegistered}
              className={`w-12 h-12 rounded-full items-center justify-center ${allRegistered ? 'bg-green-100' : 'bg-[#994bff]'}`}
            >
              <Play size={20} color={allRegistered ? '#22c55e' : '#fff'} />
            </TouchableOpacity>
          </View>
        </View>

        {scanError && <Text className="text-red-500 text-sm mb-4 font-medium">{scanError}</Text>}

        <View className="flex-row flex-wrap gap-2 mb-6">
          {Array.from({ length: garments?.count || 0 }).map((_, i) => {
            const seq = i + 1;
            const isScanned = effectiveRegisteredSeqsSet.has(seq);
            return (
              <TouchableOpacity 
                key={seq} 
                onPress={() => handleToggleGarment(seq)}
                disabled={busy}
                className={`w-12 h-12 rounded-xl items-center justify-center border-2 active:opacity-75 ${isScanned ? 'bg-green-50 border-green-500' : 'bg-gray-50 border-gray-200'}`}
              >
                <Text className={`font-bold ${isScanned ? 'text-green-700' : 'text-gray-400'}`}>{seq}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <TouchableOpacity
          onPress={handleSubmitTagging}
          disabled={busy || !allRegistered}
          className={`h-14 rounded-xl items-center justify-center ${allRegistered && !busy ? 'bg-green-500' : 'bg-gray-200'}`}
        >
          {busy ? <ActivityIndicator color="#fff" /> : <Text className={`font-bold text-lg ${allRegistered ? 'text-white' : 'text-gray-400'}`}>Submit Tagging</Text>}
        </TouchableOpacity>
      </View>
    );
  };

  const renderActionState = () => {
    if (!process && order?.status === 'pickup_completed') {
      const canSelfClaimTagging =
        isSupervisor ||
        isHelperAllowedForStage(staffPhone || user?.phone, 'tagging', helperRules);
      return (
        <View className="bg-white rounded-xl p-5 mb-4 shadow-sm border border-gray-100">
          <View className="flex-row items-center justify-between mb-3">
            <Text className="text-gray-900 font-bold text-base">Ready for Tagging</Text>
            {isTaggingState && (
              <TouchableOpacity
                onPress={() => setShowEditModal(true)}
                className="flex-row items-center bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-lg active:opacity-70"
              >
                <Pencil size={12} color="#2563eb" />
                <Text className="text-blue-600 text-xs font-bold ml-1">Edit Order</Text>
              </TouchableOpacity>
            )}
          </View>
          <View className="flex-col gap-3">
            {canSelfClaimTagging ? (
              <TouchableOpacity
                onPress={handleClaim}
                disabled={busy}
                className={`h-14 rounded-xl items-center justify-center flex-row ${busy ? 'bg-gray-200' : 'bg-[#994bff]'}`}
              >
                {busy ? <ActivityIndicator color="#fff" /> : <Text className="text-white font-bold text-lg">Claim & Start Tagging</Text>}
              </TouchableOpacity>
            ) : (
              <View className="bg-gray-50 rounded-xl p-4 border border-gray-200 items-center">
                <Text className="text-gray-500 font-bold text-sm">Tagging is not enabled for your profile.</Text>
                <Text className="text-gray-400 text-xs mt-1">Ask a supervisor to assign this order.</Text>
              </View>
            )}
            {isSupervisor && (
              <TouchableOpacity
                onPress={() => setShowAssignHelperModal(true)}
                disabled={busy}
                className="h-12 rounded-xl items-center justify-center flex-row border border-[#994bff] bg-purple-50"
              >
                <UserPlus size={18} color="#994bff" className="mr-2" />
                <Text className="text-[#994bff] font-bold text-base">Assign to Helper</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      );
    }

    // Supervisor controls for assigning / unassigning
    const renderSupervisorControls = () => {
      if (activeRole !== 'supervisor') return null;
      if (!cur) return null;
      
      const hasAssignee = !!curStage?.assignee;
      const isMachine = cur === 'getting_washed' || cur === 'getting_dried' || cur === 'getting_ironed';
      
      return (
        <View className="mb-4 bg-gray-50 p-3 rounded-lg border border-gray-200">
          <Text className="text-gray-500 font-bold mb-2 text-xs uppercase tracking-widest">Supervisor Action</Text>
          {hasAssignee ? (
            <View className="flex-row items-center justify-between flex-wrap gap-2">
              <Text className="text-gray-700 font-bold text-sm">Assigned to: {curStage.assigneeName}</Text>
              <View className="flex-row items-center gap-2">
                {started && isMachine && (
                  <TouchableOpacity onPress={handleUndoMachineStart} className="bg-amber-50 border border-amber-300 px-2.5 py-1.5 rounded flex-row items-center">
                    <Undo2 size={12} color="#d97706" className="mr-1" />
                    <Text className="text-amber-800 font-bold text-xs">Reset / Outside Machine</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity onPress={() => handleUnassignHelper(started)} className="bg-red-50 border border-red-200 px-3 py-1.5 rounded">
                  <Text className="text-red-700 font-bold text-xs">Unassign</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setShowAssignHelperModal(true)} className="bg-purple-50 border border-purple-200 px-3 py-1.5 rounded">
                  <Text className="text-purple-700 font-bold text-xs">Re-assign</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <View className="flex-row items-center justify-between">
              <TouchableOpacity onPress={() => setShowAssignHelperModal(true)} className="bg-purple-50 border border-purple-200 py-2 px-3 rounded items-center flex-row justify-center flex-1 mr-2">
                <UserPlus size={16} color="#994bff" className="mr-2" />
                <Text className="text-purple-700 font-bold text-sm">Assign Step to Helper</Text>
              </TouchableOpacity>
              {started && isMachine && (
                <TouchableOpacity onPress={handleUndoMachineStart} className="bg-amber-50 border border-amber-300 px-3 py-2 rounded flex-row items-center">
                  <Undo2 size={14} color="#d97706" className="mr-1" />
                  <Text className="text-amber-800 font-bold text-xs">Reset / Outside Machine</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>
      );
    };

    // If someone else has claimed it and we aren't supervisor, show waiting
    if (cur && curStage?.assignee && !isAssignee) {
      return (
        <View className="bg-gray-50 rounded-xl p-5 mb-4 border border-gray-200 items-center">
          <Text className="text-gray-500 font-bold">In progress by {curStage.assigneeName || 'another worker'}</Text>
        </View>
      );
    }

    if (cur === 'tagging' && (!curStage?.assignee || isAssignee)) {
      const isAssignedToMe = Boolean(user?.id && curStage?.assignee === user.id);
      const allowedByRules =
        isSupervisor ||
        isAssignedToMe ||
        isHelperAllowedForStage(staffPhone || user?.phone, cur, helperRules);
      if (
        !isSupervisor &&
        (!allowedByRules || (activeRole && !canStartStage(activeRole as any, cur)))
      ) {
        return (
          <View className="bg-gray-50 rounded-xl p-5 mb-4 border border-gray-200 items-center">
            {renderSupervisorControls()}
            <Text className="text-gray-500 font-bold">Ready for {stepLabel(cur)}.</Text>
            <Text className="text-gray-400 text-xs mt-1">
              {!allowedByRules
                ? 'This stage is not enabled for your profile. Ask a supervisor to assign it.'
                : 'Please switch to the appropriate role to process.'}
            </Text>
          </View>
        );
      }
      return (
        <View>
          {renderSupervisorControls()}
          {renderTagging()}
        </View>
      );
    }

    if (cur && (!curStage?.assignee || isAssignee)) {
      const isAssignedToMe = Boolean(user?.id && curStage?.assignee === user.id);
      const allowedByRules =
        isSupervisor ||
        isAssignedToMe ||
        isHelperAllowedForStage(staffPhone || user?.phone, cur, helperRules);
      if (
        !isSupervisor &&
        (!allowedByRules || (activeRole && !canStartStage(activeRole as any, cur)))
      ) {
        return (
          <View className="bg-gray-50 rounded-xl p-5 mb-4 border border-gray-200 items-center">
            {renderSupervisorControls()}
            <Text className="text-gray-500 font-bold">Ready for {stepLabel(cur)}.</Text>
            <Text className="text-gray-400 text-xs mt-1">
              {!allowedByRules
                ? 'This stage is not enabled for your profile. Ask a supervisor to assign it.'
                : 'Please switch to the appropriate role to process.'}
            </Text>
          </View>
        );
      }

      // Packaging Verification Flow
      if (cur === 'packaging' && started && (showPackagingVerification || hasSavedPackagingDraft)) {
        const currentDraftKey = activePackagingDraftKey;
        return (
          <PackagingVerification
            key={currentDraftKey}
            orderId={orderId}
            processId={process?.id}
            totalGarments={garments?.count || 0}
            onComplete={(payload) => {
              silenceActiveAlerts();
              setShowPackagingVerification(false);
              clearActiveHelperTask();
              // Single callable with bundles folded into completePackaging (optimistic 0ms overlay)
              const promise = useOpsProcessStore.getState().completePackaging(orderId, payload, process?.id, payload.bundles);
              navigation.goBack();
              promise.then(res => {
                if (res.ok || res.error === 'already_completed') {
                  usePackagingDraftStore.getState().clearDraft(currentDraftKey);
                } else {
                  Alert.alert('Packaging Failed', friendlyActionError(res.error));
                }
              }).catch(() => {
                Alert.alert('Connection Error', 'Failed to complete packaging. Please check the floor board.');
              });
            }}
          />
        );
      }

      const isMachineStep = cur === 'getting_washed' || cur === 'getting_dried';
      const MachineIcon = cur === 'getting_washed' ? Droplets : Wind;

      return (
        <View className="bg-white rounded-xl p-5 mb-4 shadow-sm border border-gray-100">
          {renderSupervisorControls()}
          <View className="flex-row items-center justify-between mb-4">
            <Text className="text-gray-900 font-bold text-base">{stepLabel(cur)}</Text>
            {isMachineStep && machineBadge && (
              <View className="bg-purple-50 border border-purple-200 px-3 py-1 rounded-full">
                <Text className="text-[#994bff] font-extrabold text-xs uppercase tracking-wider">
                  {started ? `In ${machineBadge}` : `Assign to: ${machineBadge}`}
                </Text>
              </View>
            )}
          </View>
          {!started ? (
            <View>
              {isMachineCapacityFull ? (
                <View>
                  <TouchableOpacity
                    onPress={() => {
                      const stepTitle = cur === 'getting_washed' ? `${resources.washers} Washers` : cur === 'getting_dried' ? `${resources.dryers} Dryers` : `${resources.ironingStations} Irons`;
                      setActionError(`All ${stepTitle} are currently running in the store. Please wait for an active cycle to finish and unload before starting this order.`);
                    }}
                    className="h-14 rounded-xl items-center justify-center flex-row bg-gray-100 border border-gray-300"
                  >
                    <Lock size={18} color="#64748b" className="mr-2" />
                    <Text className="text-gray-600 font-bold text-base">
                      All {cur === 'getting_washed' ? 'Washers' : cur === 'getting_dried' ? 'Dryers' : 'Irons'} in Use ({cur === 'getting_washed' ? resources.washers : cur === 'getting_dried' ? resources.dryers : resources.ironingStations} Running)
                    </Text>
                  </TouchableOpacity>
                  <Text className="text-gray-400 text-xs text-center mt-2">
                    This order is waiting outside the machine. Unload a finished machine first.
                  </Text>
                </View>
              ) : (
                <View>
                  <TouchableOpacity
                    onPress={handleStart}
                    disabled={busy}
                    className={`h-14 rounded-xl items-center justify-center flex-row ${busy ? 'bg-gray-200' : 'bg-orange-500'}`}
                  >
                    {busy ? <ActivityIndicator color="#fff" /> : (
                      <View className="flex-row items-center gap-2">
                        {isMachineStep && <MachineIcon size={20} color="#fff" />}
                        <Text className="text-white font-bold text-lg">
                          {isMachineStep && machineBadge ? `Start ${stepLabel(cur)} (${machineBadge})` : `Start ${stepLabel(cur)}`}
                        </Text>
                      </View>
                    )}
                  </TouchableOpacity>
                  {isMachineStep && (
                    <TouchableOpacity
                      onPress={() => {
                        silenceActiveAlerts();
                        setShowMachineSyncModal(true);
                      }}
                      disabled={busy}
                      className="mt-2.5 h-11 rounded-xl border border-amber-300 bg-amber-50 items-center justify-center flex-row gap-1.5"
                    >
                      <RefreshCw size={15} color="#b45309" />
                      <Text className="text-amber-800 font-bold text-xs">
                        Already Running? Sync Machine Timer (₹{LATE_START_FINE_AMOUNT} fine)
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>
              )}
            </View>
          ) : (
            <View>
              {isMachineStep && curStage?.lateStartSync && (
                <View className="bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 mb-3 flex-row items-center justify-between gap-2">
                  <View className="flex-row items-center gap-1.5 flex-1">
                    <AlertTriangle size={14} color="#e11d48" />
                    <Text className="text-rose-800 font-bold text-xs flex-1">
                      {formatLateSyncBadge(curStage.lateStartSync)}
                    </Text>
                  </View>
                  {curStage.lateStartSync.displayPhotoUrl ? (
                    <TouchableOpacity
                      onPress={() => setPreviewImage(curStage.lateStartSync!.displayPhotoUrl)}
                      className="bg-white border border-rose-200 px-2 py-1 rounded-lg flex-row items-center gap-1"
                    >
                      <Camera size={12} color="#e11d48" />
                      <Text className="text-rose-700 font-bold text-[11px]">Display</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              )}
              {cur === 'getting_washed' ? (
                <WasherCycleMonitor
                  startedAt={curStage?.startedAt}
                  detergentAddedAt={curStage?.detergentAddedAt}
                  softenerAddedAt={curStage?.softenerAddedAt}
                  onAddDetergent={async () => {
                    if (order && process) {
                      silenceActiveAlerts();
                      await useOpsProcessStore.getState().markChemicalAdded(order.id, process.id, 'detergent');
                    }
                  }}
                  onAddSoftener={async () => {
                    if (order && process) {
                      silenceActiveAlerts();
                      await useOpsProcessStore.getState().markChemicalAdded(order.id, process.id, 'softener');
                    }
                  }}
                />
              ) : cur === 'getting_dried' ? (
                <DryerCycleMonitor
                  startedAt={curStage?.startedAt}
                />
              ) : isMachineStep ? (
                <View className="bg-orange-50 border border-orange-200 rounded-lg p-3 mb-4 items-center flex-row justify-center">
                  <ActivityIndicator color="#f97316" size="small" className="mr-2" />
                  <Text className="text-orange-700 font-bold">Machine Running</Text>
                </View>
              ) : null}

              {(() => {
                const cycleStartedAtMs = curStage?.startedAt
                  ? (typeof (curStage.startedAt as any).toMillis === 'function'
                      ? (curStage.startedAt as any).toMillis()
                      : new Date((curStage.startedAt as any)).getTime())
                  : 0;
                const machineElapsedSec = cycleStartedAtMs > 0 ? Math.floor((Date.now() - cycleStartedAtMs) / 1000) : 0;
                const elapsedMin = Math.floor(machineElapsedSec / 60);
                const isCycleLocked = isMachineStep && machineElapsedSec < 1800;

                return (
                  <View>
                    <TouchableOpacity
                      onPress={() => {
                        if (isCycleLocked) {
                          const stdCycleMin = cur === 'getting_washed' ? 36 : 40;
                          Alert.alert(
                            'Cycle in Progress',
                            `The machine has only run for ${elapsedMin} minutes (30m safety lock; standard ${stdCycleMin}m cycle). Are you sure clothes are ready to unload?`,
                            [
                              { text: 'Wait for Cycle', style: 'cancel' },
                              { text: 'Yes, Unload Now', style: 'destructive', onPress: handleComplete }
                            ]
                          );
                        } else {
                          handleComplete();
                        }
                      }}
                      disabled={busy}
                      className={`h-14 rounded-xl items-center justify-center flex-row mb-2 ${busy ? 'bg-gray-200' : isCycleLocked ? 'bg-amber-600' : 'bg-green-500'} active:opacity-90 shadow-sm`}
                    >
                      {busy ? <ActivityIndicator color="#fff" /> : (
                        <View className="flex-row items-center gap-2">
                          {isMachineStep && (isCycleLocked ? <Lock size={20} color="#fff" /> : <Check size={20} color="#fff" />)}
                          <Text className="text-white font-bold text-lg">
                            {isMachineStep ? `Unload & Complete (${elapsedMin}m run)` : `Complete ${stepLabel(cur)}`}
                          </Text>
                        </View>
                      )}
                    </TouchableOpacity>

                    {(activeRole === 'supervisor' || activeRole === 'admin') && isMachineStep && (
                      <TouchableOpacity
                        onPress={() => setShowEmergencyOverrideModal(true)}
                        className="py-2.5 items-center active:opacity-75"
                      >
                        <Text className="text-red-500 font-semibold text-xs">Supervisor Emergency Override</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })()}
            </View>
          )}
        </View>
      );
    }
    
    if (order?.status === 'ready' && isSupervisor) {
      return (
        <View className="bg-white rounded-xl p-5 mb-4 border border-gray-200">
          <Text className="text-gray-900 font-bold mb-4">Delivery Dispatch</Text>
          {!order.deliveryDate || !order.deliveryTime ? (
            <Text className="text-gray-500 mb-4 text-sm">Order is ready for delivery.</Text>
          ) : (
            <Text className="text-gray-600 mb-4 text-sm font-medium">Scheduled for {order.deliveryDate}, {order.deliveryTime}</Text>
          )}
          <View className="flex-row gap-3">
            <TouchableOpacity
              onPress={() => setShowAssignRiderModal(true)}
              disabled={busy}
              className="flex-1 h-14 rounded-xl items-center justify-center bg-blue-50 border border-blue-200"
            >
              <Text className="font-bold text-sm text-blue-700">Assign Rider</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleMarkOutForDelivery}
              disabled={busy}
              className="flex-1 h-14 rounded-xl items-center justify-center bg-orange-500"
            >
              {busy ? <ActivityIndicator color="#fff" /> : <Text className="text-white font-bold text-sm text-center">Auto-Assign & Dispatch</Text>}
            </TouchableOpacity>
          </View>
        </View>
      );
    }

    // Handle out_for_delivery state directly (independent of process existence)
    if (order?.status === 'out_for_delivery') {
      if (isSupervisor) {
        return (
          <View className="bg-white rounded-xl p-5 mb-4 border border-gray-200">
            <View className="flex-row items-center justify-between mb-2">
              <Text className="text-gray-900 font-bold text-base">Out for Delivery</Text>
              <View className="bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-full">
                <Text className="text-blue-700 text-xs font-bold">Rider Dispatched</Text>
              </View>
            </View>
            
            <Text className="text-gray-500 text-xs mb-3">
              Order is currently out for delivery. You can reassign to another rider or unassign and return order to ready status.
            </Text>

            <View className="flex-row gap-2 mb-4">
              <TouchableOpacity
                onPress={() => setShowAssignRiderModal(true)}
                disabled={busy}
                className="flex-1 h-11 rounded-xl items-center justify-center bg-blue-50 border border-blue-200"
              >
                <Text className="font-bold text-xs text-blue-700">Reassign Rider</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleUnassignDelivery}
                disabled={busy}
                className="flex-1 h-11 rounded-xl items-center justify-center bg-amber-50 border border-amber-200"
              >
                <Text className="font-bold text-xs text-amber-700">Unassign / Return</Text>
              </TouchableOpacity>
            </View>

            <View className="border-t border-gray-100 pt-3">
              <View className="flex-row items-center justify-between mb-2">
                <Text className="text-gray-900 font-bold text-sm">Verify Delivery OTP</Text>
                {order.deliveryOTP ? (
                  <View className="bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-lg flex-row items-center gap-1">
                    <KeyRound size={11} color="#047857" />
                    <Text className="text-emerald-700 text-xs font-bold">Code: {order.deliveryOTP}</Text>
                  </View>
                ) : null}
              </View>
              <TextInput
                value={otp}
                onChangeText={(t) => setOtp(t.replace(/[^0-9]/g, '').slice(0, 4))}
                keyboardType="number-pad"
                maxLength={4}
                placeholder="••••"
                placeholderTextColor="#94a3b8"
                className="bg-gray-50 border border-gray-200 rounded-xl h-14 px-4 text-center text-xl tracking-[0.5em] text-gray-900 font-bold mb-4"
              />
              <TouchableOpacity
                onPress={handleVerifyDeliveryOTP}
                disabled={busy || otp.length !== 4}
                className={`h-14 rounded-xl items-center justify-center flex-row ${busy || otp.length !== 4 ? 'bg-gray-200' : 'bg-green-500'}`}
              >
                {busy ? <ActivityIndicator color="#fff" /> : <Text className="text-white font-bold text-lg">Verify Delivery</Text>}
              </TouchableOpacity>
            </View>
          </View>
        );
      }
      return (
        <View className="bg-blue-50 rounded-xl p-5 mb-4 border border-blue-200 items-center">
          <Text className="text-blue-700 font-bold text-lg">Out for Delivery</Text>
        </View>
      );
    }

    if (order?.status === 'delivered') {
      return (
        <View className="bg-green-50 rounded-xl p-5 mb-4 border border-green-200 items-center">
          <Text className="text-green-700 font-bold text-lg">Order Delivered</Text>
        </View>
      );
    }

    if (order?.status === 'ready' && !isSupervisor) {
      return (
        <View className="bg-green-50 rounded-xl p-5 mb-4 border border-green-200 items-center">
          <Text className="text-green-700 font-bold text-lg">Order Ready for Delivery</Text>
        </View>
      );
    }

    if (done) {
      return (
        <View className="bg-green-50 rounded-xl p-5 mb-4 border border-green-200 items-center">
          <Text className="text-green-700 font-bold text-lg">Order Processing Complete</Text>
        </View>
      );
    }

    if (order?.status === 'placed' || order?.status === 'confirmed') {
      return (
        <View className="bg-white rounded-2xl p-5 mb-4 border border-slate-200 shadow-sm">
          <View className="flex-row items-center justify-between mb-3">
            <View className="flex-row items-center gap-2.5">
              <View className={`w-9 h-9 rounded-full items-center justify-center ${pickupInfo.isInstant ? 'bg-amber-100' : 'bg-blue-100'}`}>
                {pickupInfo.isInstant ? <Zap size={18} color="#b45309" /> : <Calendar size={18} color="#1d4ed8" />}
              </View>
              <View>
                <Text className="text-slate-900 font-black text-base">
                  Awaiting Pickup Handover
                </Text>
                <Text className="text-slate-500 text-xs font-medium mt-0.5">
                  {pickupInfo.isInstant
                    ? 'Instant order • Fast-track rider assignment'
                    : `Scheduled pickup • ${pickupInfo.dateLabel ? `${pickupInfo.dateLabel}, ` : ''}${pickupInfo.timeLabel || 'Slot booked'}`}
                </Text>
              </View>
            </View>
            <View className={`px-2.5 py-1 rounded-full border ${pickupInfo.isInstant ? 'bg-amber-50 border-amber-300' : 'bg-blue-50 border-blue-200'}`}>
              <Text className={`text-[10px] font-black uppercase tracking-wider ${pickupInfo.isInstant ? 'text-amber-800' : 'text-blue-800'}`}>
                {order.status}
              </Text>
            </View>
          </View>

          {/* Customer Pickup OTP Highlight */}
          {order.pickupOTP ? (
            <View className="bg-blue-50 rounded-xl p-3.5 border border-blue-200 mb-3 flex-row items-center justify-between">
              <View className="flex-1 mr-2">
                <View className="flex-row items-center gap-1">
                  <KeyRound size={12} color="#1d4ed8" />
                  <Text className="text-blue-900 text-[10px] font-extrabold uppercase tracking-wider">Customer Pickup OTP</Text>
                </View>
                <Text className="text-blue-700 text-xs mt-0.5">Share with rider if customer didn't receive code</Text>
              </View>
              <View className="bg-white border border-blue-300 px-3 py-1 rounded-lg">
                <Text className="text-blue-700 font-black text-base tracking-widest">{order.pickupOTP}</Text>
              </View>
            </View>
          ) : null}

          <View className="bg-slate-50 rounded-xl p-3 border border-slate-100 mb-3 flex-row items-center justify-between">
            <View className="flex-row items-center gap-2 flex-1 mr-2">
              <Truck size={15} color="#475569" />
              <View className="flex-1">
                <Text className="text-slate-500 text-[10px] font-bold uppercase tracking-wider">Assigned Rider</Text>
                <Text className="text-slate-900 font-bold text-xs mt-0.5">
                  {assignedRiderName ? assignedRiderName : 'No rider assigned yet'}
                </Text>
              </View>
            </View>
            {assignedRider?.phone ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(`tel:${assignedRider.phone}`)}
                className="bg-white border border-slate-200 px-2.5 py-1 rounded-lg flex-row items-center"
              >
                <Phone size={11} color="#2563eb" className="mr-1" />
                <Text className="text-blue-600 text-xs font-bold">Call Rider</Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {isSupervisor && (
            <View className="flex-row gap-2">
              <TouchableOpacity
                onPress={() => setShowAssignRiderModal(true)}
                className="flex-1 h-12 bg-blue-600 rounded-xl items-center justify-center flex-row shadow-sm active:opacity-90"
              >
                <UserPlus size={16} color="#fff" className="mr-1.5" />
                <Text className="text-white font-bold text-sm">
                  {assignedRiderName ? 'Reassign Rider' : 'Assign Rider Now'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setShowRescheduleModal(true)}
                className="h-12 px-4 bg-slate-100 border border-slate-200 rounded-xl items-center justify-center flex-row active:opacity-90"
              >
                <Calendar size={16} color="#334155" className="mr-1.5" />
                <Text className="text-slate-700 font-bold text-sm">Reschedule</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      );
    }

    if (order?.status === 'in_transit_to_store') {
      return (
        <View className="bg-white rounded-2xl p-5 mb-4 border border-sky-200 shadow-sm">
          <View className="flex-row items-center justify-between mb-3">
            <View className="flex-row items-center gap-2.5">
              <View className="w-9 h-9 rounded-full bg-sky-100 items-center justify-center">
                <Truck size={18} color="#0284c7" />
              </View>
              <View>
                <Text className="text-slate-900 font-black text-base">
                  In Transit to Store
                </Text>
                <Text className="text-slate-500 text-xs font-medium mt-0.5">
                  Rider picked up garments and is en route to store
                </Text>
              </View>
            </View>
            <View className="px-2.5 py-1 rounded-full border bg-sky-50 border-sky-300">
              <Text className="text-[10px] font-black uppercase tracking-wider text-sky-800">
                IN TRANSIT
              </Text>
            </View>
          </View>

          {/* Store Handover OTP Highlight */}
          {order.storeOTP ? (
            <View className="bg-purple-50 rounded-xl p-4 border border-purple-200 mb-3 flex-row items-center justify-between">
              <View className="flex-1 mr-3">
                <View className="flex-row items-center gap-1 mb-0.5">
                  <KeyRound size={12} color="#7e22ce" />
                  <Text className="text-purple-900 text-xs font-extrabold uppercase tracking-wider">Store Handover OTP (For Rider)</Text>
                </View>
                <Text className="text-purple-700 text-xs">Share this OTP with rider when they drop garments at the store</Text>
              </View>
              <View className="bg-white border-2 border-purple-400 px-3.5 py-1.5 rounded-xl shadow-xs">
                <Text className="text-purple-700 font-black text-xl tracking-widest">{order.storeOTP}</Text>
              </View>
            </View>
          ) : null}

          <View className="bg-slate-50 rounded-xl p-3 border border-slate-100 mb-3 flex-row items-center justify-between">
            <View className="flex-row items-center gap-2 flex-1 mr-2">
              <Truck size={15} color="#475569" />
              <View className="flex-1">
                <Text className="text-slate-500 text-[10px] font-bold uppercase tracking-wider">Assigned Rider</Text>
                <Text className="text-slate-900 font-bold text-xs mt-0.5">
                  {assignedRiderName ? assignedRiderName : 'Rider assigned'}
                </Text>
              </View>
            </View>
            {assignedRider?.phone ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(`tel:${assignedRider.phone}`)}
                className="bg-white border border-slate-200 px-2.5 py-1 rounded-lg flex-row items-center"
              >
                <Phone size={11} color="#2563eb" className="mr-1" />
                <Text className="text-blue-600 text-xs font-bold">Call Rider</Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {isSupervisor && order.storeOTP ? (
            <TouchableOpacity
              onPress={handleConfirmStoreHandover}
              disabled={busy}
              className={`h-12 bg-purple-600 rounded-xl items-center justify-center flex-row shadow-sm active:opacity-90 ${busy ? 'opacity-70' : ''}`}
            >
              {busy ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <>
                  <CheckCircle2 size={16} color="#fff" className="mr-1.5" />
                  <Text className="text-white font-bold text-sm">Verify Store Handover ({order.storeOTP})</Text>
                </>
              )}
            </TouchableOpacity>
          ) : null}
        </View>
      );
    }

    return (
      <View className="bg-gray-50 rounded-xl p-5 mb-4 border border-gray-200 items-center">
        <Text className="text-gray-500 font-bold">Waiting for {cur ? stepLabel(cur) : 'next step'}</Text>
      </View>
    );
  };

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} className="flex-1 bg-gray-50">
      <ScrollView className="flex-1" contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        <View style={modalContainerStyle}>
          {/* Process Tabs */}
        {multiLoadPipelines.length > 1 && (
          <View className="flex-row flex-wrap gap-2 mb-4">
            {multiLoadPipelines.map(load => {
              const isSel = load.processId === selectedProcessId;
              return (
                <TouchableOpacity
                  key={load.processId}
                  onPress={() => setSelectedProcessId(load.processId)}
                  className={`px-3.5 py-2 rounded-xl flex-row items-center gap-1.5 border ${isSel ? 'bg-[#994bff] border-[#994bff]' : 'bg-white border-gray-200 shadow-sm'}`}
                >
                  <Text className={`font-extrabold text-xs ${isSel ? 'text-white' : 'text-indigo-700'}`}>
                    {load.loadTag}
                  </Text>
                  <Text className={`font-semibold text-xs ${isSel ? 'text-purple-100' : 'text-gray-600'}`}>
                    · {load.currentStepLabel}{load.tokenNumber ? ` · T-${load.tokenNumber}` : ''}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {/* Header */}
        <View className="flex-row items-center justify-between mb-4 z-10">
          <TouchableOpacity onPress={() => navigation.goBack()} className="w-10 h-10 rounded-full bg-white items-center justify-center shadow-sm border border-gray-100 shrink-0">
            <X size={20} color="#64748b" />
          </TouchableOpacity>
          <View className="flex-1 items-center mx-2">
            <View className="flex-row items-center flex-wrap gap-2 justify-center">
              <Text className="text-gray-900 font-bold text-lg shrink-0">#{orderId.slice(-6).toUpperCase()}</Text>
              {(() => {
                const tokenChips = parseOrderTokens(order?.tokens, order?.tokenNumber || process?.tokenNumber, order?.items);
                if (tokenChips.length === 0) return null;
                return tokenChips.map((c, i) => (
                  <View key={i} className="bg-amber-100 px-2 py-0.5 rounded border border-amber-200">
                    <Text className="text-amber-800 font-bold text-xs">
                      T-{c.token}{c.serviceLabel ? ` (${c.serviceLabel.replace(/Wash & /g, 'W&')})` : ''}
                    </Text>
                  </View>
                ));
              })()}
            </View>
            {process && <WorkflowSteps steps={stepArr} currentIndex={currentIndex} />}
          </View>
          <View className="flex-row gap-2 items-center shrink-0">
            <View className={`rounded-full px-3 py-1 border justify-center h-8 ${done ? 'bg-green-50 border-green-200' : 'bg-purple-50 border-purple-200'}`}>
              <Text className={`text-xs font-bold ${done ? 'text-green-700' : 'text-purple-700'}`}>{statusLabel}</Text>
            </View>
            {isSupervisor && (
              <TouchableOpacity onPress={() => setShowMenu(!showMenu)} className="w-10 h-10 rounded-full bg-white items-center justify-center shadow-sm border border-gray-100">
                <MoreHorizontal size={20} color="#64748b" />
              </TouchableOpacity>
            )}
          </View>
        </View>

        {showMenu && isSupervisor && (
          <View className="absolute top-16 right-5 bg-white rounded-xl shadow-lg border border-gray-100 z-50 overflow-hidden w-52">
            {(order?.status === 'placed' || order?.status === 'confirmed' || order?.status === 'ready') && (
              <TouchableOpacity onPress={() => { setShowMenu(false); setShowRescheduleModal(true); }} className="p-4 border-b border-gray-100 flex-row items-center">
                <Calendar size={16} color="#64748b" className="mr-3" />
                <Text className="text-gray-700 font-medium">{order?.status === 'ready' ? 'Schedule Delivery' : 'Reschedule Pickup'}</Text>
              </TouchableOpacity>
            )}
            {(order?.status === 'placed' || order?.status === 'confirmed' || order?.status === 'ready' || order?.status === 'out_for_delivery') && (
              <TouchableOpacity
                onPress={() => {
                  setShowMenu(false);
                  setShowAssignRiderModal(true);
                }}
                className="p-4 border-b border-gray-100 flex-row items-center"
              >
                <UserPlus size={16} color="#3b82f6" className="mr-3" />
                <Text className="text-blue-700 font-medium">
                  {order?.status === 'out_for_delivery' ? 'Reassign Rider' : 'Assign Rider'}
                </Text>
              </TouchableOpacity>
            )}
            {(order?.status === 'placed' || order?.status === 'confirmed') && (
              <TouchableOpacity onPress={() => { setShowMenu(false); handleUnassignPickup(); }} className="p-4 border-b border-gray-100 flex-row items-center">
                <Undo2 size={16} color="#f59e0b" className="mr-3" />
                <Text className="text-amber-600 font-medium">Unassign Pickup</Text>
              </TouchableOpacity>
            )}
            {(order?.status === 'ready' || order?.status === 'out_for_delivery') && (
              <TouchableOpacity onPress={() => { setShowMenu(false); handleUnassignDelivery(); }} className="p-4 border-b border-gray-100 flex-row items-center">
                <Undo2 size={16} color="#f59e0b" className="mr-3" />
                <Text className="text-amber-600 font-medium">Unassign Delivery</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity onPress={() => { setShowMenu(false); handleWhatsApp(); }} className="p-4 border-b border-gray-100 flex-row items-center">
              <MessageCircle size={16} color="#22c55e" className="mr-3" />
              <Text className="text-green-600 font-medium">WhatsApp</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setShowMenu(false); setShowCancelModal(true); }} className="p-4 flex-row items-center">
              <AlertCircle size={16} color="#ef4444" className="mr-3" />
              <Text className="text-red-600 font-medium">Cancel Order</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Enhanced Customer & Order Hero Card */}
        {order && (
          <View className={`mb-4 bg-white rounded-3xl shadow-sm overflow-hidden z-0 ${
            isExpressOrder(order) ? 'border-2 border-orange-500' : 'border border-gray-100'
          }`}>
            {isExpressOrder(order) && (
              <View className="bg-orange-600 px-4 py-2 flex-row items-center justify-between">
                <View className="flex-row items-center">
                  <Zap size={13} color="#ffffff" />
                  <Text className="text-white font-black text-xs uppercase tracking-wider ml-1.5">
                    EXPRESS ORDER • 6–8H GUARANTEED SLA
                  </Text>
                </View>
                <View className="bg-white/20 px-2 py-0.5 rounded-full">
                  <Text className="text-white font-extrabold text-[10px] uppercase">CATER FIRST</Text>
                </View>
              </View>
            )}

            <View className="p-4">
            {/* Top Row: Customer Avatar, Name, Service, Status & Contact Actions */}
            <View className="flex-row items-center justify-between pb-3 border-b border-gray-100">
              <View className="flex-row items-center flex-1 mr-3">
                <View className="w-11 h-11 rounded-2xl bg-[#994bff]/10 border border-[#994bff]/20 items-center justify-center mr-3">
                  <Text className="text-[#994bff] font-extrabold text-base">{customerInitials}</Text>
                </View>
                <View className="flex-1">
                  <View className="flex-row items-center flex-wrap gap-1.5">
                    <Text className="text-gray-900 font-extrabold text-base leading-tight" numberOfLines={1}>
                      {order.customerName || 'Unknown Customer'}
                    </Text>
                    <View className="bg-gray-100 px-2 py-0.5 rounded-full">
                      <Text className="text-[10px] font-bold text-gray-600 uppercase">
                        {order.status?.replace(/_/g, ' ') || 'ACTIVE'}
                      </Text>
                    </View>
                  </View>
                  <Text className="text-gray-500 font-medium text-xs mt-0.5" numberOfLines={1}>
                    {serviceSummary(order)}
                  </Text>
                </View>
              </View>

              {/* Direct Call & WhatsApp Buttons */}
              <View className="flex-row items-center gap-2 shrink-0">
                {order.customerPhone ? (
                  <TouchableOpacity
                    onPress={() => Linking.openURL(`tel:${order.customerPhone}`)}
                    className="w-9 h-9 rounded-full bg-blue-50 border border-blue-200 items-center justify-center active:scale-95"
                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  >
                    <Phone size={15} color="#2563eb" />
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  onPress={handleWhatsApp}
                  className="w-9 h-9 rounded-full bg-emerald-50 border border-emerald-200 items-center justify-center active:scale-95"
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                >
                  <MessageCircle size={15} color="#059669" />
                </TouchableOpacity>
              </View>
            </View>

            {/* Operational Lifecycle Telemetry Strip (4 Tiles) */}
            {(() => {
              const isDeliveredOrder = order.status === 'delivered';
              const isCriticalSla = !isDeliveredOrder && (urgency.isOverdue || urgency.isStalled48h);
              const isWarnSla = !isDeliveredOrder && !isCriticalSla && (urgency.severity === 'high' || urgency.severity === 'medium');
              const slaCardCls = isCriticalSla
                ? 'bg-red-50 border-red-200'
                : isWarnSla
                ? 'bg-amber-50 border-amber-200'
                : 'bg-emerald-50 border-emerald-200';
              const slaLabelCls = isCriticalSla
                ? 'text-red-700'
                : isWarnSla
                ? 'text-amber-700'
                : 'text-emerald-700';
              const slaValueCls = isCriticalSla
                ? 'text-red-900'
                : isWarnSla
                ? 'text-amber-900'
                : 'text-emerald-900';
              const slaSubCls = isCriticalSla
                ? 'text-red-700/80'
                : isWarnSla
                ? 'text-amber-700/80'
                : 'text-emerald-700/80';
              const deliverySlotText = [
                order.deliveryDate,
                typeof order.deliverySlot === 'string' ? order.deliverySlot : order.deliveryTime,
              ].filter(Boolean).join(' · ');
              const slaSubtext = isDeliveredOrder
                ? formatCompactDateTime(timestamps.deliveredMs)
                : (urgency.deadlineMs
                    ? formatCompactDateTime(urgency.deadlineMs)
                    : (deliverySlotText || 'No deadline'));
              const tileBasis = isDesktop ? 'min-w-[23%]' : 'min-w-[46%]';

              return (
                <View className="mt-3 flex-row flex-wrap gap-2">
                  {/* 1. Placed */}
                  <View className={`flex-1 ${tileBasis} rounded-xl px-2.5 py-2 bg-slate-50 border border-slate-200/80`}>
                    <Text className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                      Placed
                    </Text>
                    <Text className="text-xs font-extrabold text-slate-900 mt-0.5" numberOfLines={1}>
                      {formatCompactDateTime(timestamps.placedMs)}
                    </Text>
                    <Text className="text-[10px] font-medium text-slate-500 mt-0.5" numberOfLines={1}>
                      {pickupInfo.isInstant ? 'Instant pickup' : (pickupInfo.dateLabel || 'Scheduled')}
                    </Text>
                  </View>

                  {/* 2. Picked Up */}
                  <View className={`flex-1 ${tileBasis} rounded-xl px-2.5 py-2 bg-slate-50 border border-slate-200/80`}>
                    <Text className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                      Picked Up
                    </Text>
                    <Text className="text-xs font-extrabold text-slate-900 mt-0.5" numberOfLines={1}>
                      {timestamps.isActualPickup ? formatCompactDateTime(timestamps.pickedUpMs) : 'Pending Pickup'}
                    </Text>
                    <Text className="text-[10px] font-medium text-slate-500 mt-0.5" numberOfLines={1}>
                      {timestamps.isActualPickup
                        ? `${urgency.ageLabel}${assignedRiderName ? ` · ${assignedRiderName}` : ''}`
                        : (assignedRiderName ? `Rider: ${assignedRiderName}` : 'Awaiting rider')}
                    </Text>
                  </View>

                  {/* 3. Delivery SLA */}
                  <View className={`flex-1 ${tileBasis} rounded-xl px-2.5 py-2 border ${slaCardCls}`}>
                    <Text className={`text-[10px] font-extrabold uppercase tracking-wider ${slaLabelCls}`}>
                      Delivery SLA
                    </Text>
                    <Text className={`text-xs font-black mt-0.5 ${slaValueCls}`} numberOfLines={1}>
                      {isDeliveredOrder ? 'Delivered' : urgency.slaLabel}
                    </Text>
                    <Text className={`text-[10px] font-semibold mt-0.5 ${slaSubCls}`} numberOfLines={1}>
                      {slaSubtext}
                    </Text>
                  </View>

                  {/* 4. Stage Dwell / Weight */}
                  <View className={`flex-1 ${tileBasis} rounded-xl px-2.5 py-2 bg-purple-50/70 border border-purple-200/80`}>
                    <Text className="text-[10px] font-extrabold uppercase tracking-wider text-purple-700">
                      Stage / Load
                    </Text>
                    <Text className="text-xs font-extrabold text-purple-950 mt-0.5" numberOfLines={1}>
                      {stageTelemetry.title}
                    </Text>
                    <Text className="text-[10px] font-medium text-purple-700/80 mt-0.5" numberOfLines={1}>
                      {stageTelemetry.subtext}
                    </Text>
                  </View>
                </View>
              );
            })()}

            {/* Compact Pickup Slot & Scheduling Banner */}
            <View className={`mt-2.5 rounded-xl py-2 px-3 border ${
              pickupInfo.isInstant
                ? 'bg-amber-50/90 border-amber-300'
                : 'bg-blue-50/80 border-blue-200/90'
            }`}>
              <View className="flex-row items-center justify-between flex-wrap gap-1.5">
                <View className="flex-row items-center gap-1.5 flex-1 mr-1">
                  <View className={`w-4 h-4 rounded-full items-center justify-center ${
                    pickupInfo.isInstant ? 'bg-amber-500' : 'bg-blue-600'
                  }`}>
                    {pickupInfo.isInstant ? (
                      <Zap size={10} color="#ffffff" />
                    ) : (
                      <Calendar size={10} color="#ffffff" />
                    )}
                  </View>
                  <Text className={`font-black text-xs uppercase tracking-wide ${
                    pickupInfo.isInstant ? 'text-amber-950' : 'text-blue-950'
                  }`}>
                    {pickupInfo.badgeLabel}
                  </Text>
                  <Text className={`font-bold text-xs flex-1 ${
                    pickupInfo.isInstant ? 'text-amber-900' : 'text-blue-900'
                  }`} numberOfLines={1}>
                    · {pickupInfo.isInstant
                      ? (pickupInfo.timeLabel || 'Within 30–45 mins')
                      : `${pickupInfo.dateLabel ? `${pickupInfo.dateLabel} · ` : ''}${pickupInfo.timeLabel || 'Slot pending'}`}
                  </Text>
                </View>
                <View className="flex-row items-center gap-1 shrink-0">
                  {isExpressOrder(order) && (
                    <View className="bg-orange-600 px-2 py-0.5 rounded-full">
                      <Text className="text-white text-[10px] font-black uppercase">⚡ EXPRESS 6-8H</Text>
                    </View>
                  )}
                  {order.isUrgent && !isExpressOrder(order) && (
                    <View className="bg-red-500 px-2 py-0.5 rounded-full">
                      <Text className="text-white text-[10px] font-black uppercase">⚡ URGENT</Text>
                    </View>
                  )}
                  <View className={`px-2 py-0.5 rounded-full border ${
                    pickupInfo.isInstant
                      ? 'bg-amber-100 border-amber-300'
                      : 'bg-blue-100 border-blue-300'
                  }`}>
                    <Text className={`text-[10px] font-black uppercase tracking-wider ${
                      pickupInfo.isInstant ? 'text-amber-900' : 'text-blue-900'
                    }`}>
                      {pickupInfo.isInstant ? '30–45M WINDOW' : (pickupInfo.dateLabel || 'SCHEDULED')}
                    </Text>
                  </View>
                </View>
              </View>

              {/* Inbound Dispatch & Rider Status (for pre-pickup orders) */}
              {['placed', 'confirmed', 'in_transit_to_store'].includes(order.status) && (
                <View className={`mt-2 pt-2 border-t flex-row items-center justify-between flex-wrap gap-2 ${
                  pickupInfo.isInstant ? 'border-amber-200/80' : 'border-blue-200/70'
                }`}>
                  <View className="flex-row items-center gap-1.5 flex-1 mr-2">
                    <Truck size={13} color={pickupInfo.isInstant ? '#b45309' : '#2563eb'} />
                    <Text className={`text-xs font-semibold ${
                      pickupInfo.isInstant ? 'text-amber-900' : 'text-blue-900'
                    }`}>
                      {assignedRiderName
                        ? `Rider: ${assignedRiderName}`
                        : pickupInfo.isInstant
                        ? 'Searching on-shift riders for immediate pickup'
                        : isExpressOrder(order)
                        ? 'Express 6–8h • Immediate priority rider dispatch'
                        : 'Parked • Dispatches 15m before slot window'}
                    </Text>
                  </View>

                  {isSupervisor && (
                    <View className="flex-row items-center gap-1.5">
                      <TouchableOpacity
                        onPress={() => setShowAssignRiderModal(true)}
                        className={`px-2.5 py-1 rounded-lg border flex-row items-center ${
                          pickupInfo.isInstant
                            ? 'bg-amber-100/90 border-amber-300'
                            : 'bg-blue-100/90 border-blue-300'
                        }`}
                      >
                        <UserPlus size={11} color={pickupInfo.isInstant ? '#b45309' : '#1d4ed8'} className="mr-1" />
                        <Text className={`text-[11px] font-bold ${
                          pickupInfo.isInstant ? 'text-amber-950' : 'text-blue-950'
                        }`}>
                          {assignedRiderName ? 'Reassign' : 'Assign Rider'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        onPress={() => setShowRescheduleModal(true)}
                        className="px-2.5 py-1 rounded-lg border bg-white border-gray-200 flex-row items-center"
                      >
                        <Calendar size={11} color="#475569" className="mr-1" />
                        <Text className="text-[11px] font-bold text-gray-700">Reschedule</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              )}
            </View>

            {/* Delivered Order Performance & Rider Ledger */}
            {order.status === 'delivered' ? (
              <View className="mt-3.5 bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 shadow-2xs">
                {/* Header */}
                <View className="flex-row items-center justify-between mb-3 pb-2.5 border-b border-emerald-100">
                  <View className="flex-row items-center gap-2">
                    <View className="w-7 h-7 rounded-full bg-emerald-600 items-center justify-center">
                      <Check size={14} color="#fff" />
                    </View>
                    <View>
                      <Text className="text-emerald-950 font-black text-sm">Delivered Successfully</Text>
                      <Text className="text-emerald-700 text-xs font-bold">
                        {order.deliveredAt || (order as any).deliveryCompletedAt || (order as any).updatedAt
                          ? `Delivered at ${formatDateTime(order.deliveredAt || (order as any).deliveryCompletedAt || (order as any).updatedAt)}`
                          : 'Delivery Complete'}
                      </Text>
                    </View>
                  </View>
                  {order.deliveryOTP ? (
                    <View className="bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded flex-row items-center gap-1">
                      <KeyRound size={10} color="#047857" />
                      <Text className="text-emerald-800 font-extrabold text-[10px]">OTP: {order.deliveryOTP}</Text>
                    </View>
                  ) : null}
                </View>

                {/* Delivery Timing Benchmark & Rider */}
                <View className="mb-2.5 bg-white p-3 rounded-xl border border-emerald-100">
                  <View className="flex-row items-center justify-between mb-1">
                    <Text className="text-slate-400 font-bold text-[10px] uppercase tracking-wider">Delivery Turnaround</Text>
                    {deliveryBenchmark && (
                      <View className={`px-2 py-0.2 rounded-full ${
                        deliveryBenchmark.status === 'delayed' ? 'bg-amber-100' : 'bg-emerald-100'
                      }`}>
                        <Text className={`text-[10px] font-black ${
                          deliveryBenchmark.status === 'delayed' ? 'text-amber-800' : 'text-emerald-800'
                        }`}>
                          {deliveryBenchmark.status === 'delayed' ? 'DELAYED' : 'ON TIME'}
                        </Text>
                      </View>
                    )}
                  </View>
                  <Text className="text-slate-900 font-bold text-xs">
                    {deliveryBenchmark?.label || (order.deliveredAt || (order as any).deliveryCompletedAt || (order as any).updatedAt
                      ? `Delivered on time at ${formatDateTime(order.deliveredAt || (order as any).deliveryCompletedAt || (order as any).updatedAt)}`
                      : `Target: ${order.deliveryDate || ''} ${order.deliverySlot || order.deliveryTime || ''}`)}
                  </Text>
                  
                  {/* Delivery Rider */}
                  {(() => {
                    const dRiderUid = (order as any).deliveryRiderId || order.riderId;
                    const dRider = dRiderUid ? roster.riders.find(r => r.uid === dRiderUid) : null;
                    const dName = (order as any).deliveryRiderName || dRider?.name || assignedRiderName;
                    const dPhone = (order as any).deliveryRiderPhone || dRider?.phone;
                    if (!dName) return null;
                    return (
                      <View className="mt-2 pt-2 border-t border-slate-100 flex-row items-center justify-between">
                        <View className="flex-row items-center gap-1.5 flex-1 mr-2">
                          <Truck size={12} color="#059669" />
                          <Text className="text-slate-700 text-xs font-semibold">Delivered by: <Text className="font-extrabold text-slate-900">{dName}</Text></Text>
                        </View>
                        {dPhone ? (
                          <TouchableOpacity
                            onPress={() => Linking.openURL(`tel:${dPhone}`)}
                            className="bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg flex-row items-center gap-1"
                          >
                            <Phone size={10} color="#059669" />
                            <Text className="text-emerald-800 text-[11px] font-bold">Call Rider</Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    );
                  })()}
                </View>

                {/* Pickup Timing Benchmark & Rider */}
                <View className="bg-white p-3 rounded-xl border border-emerald-100">
                  <View className="flex-row items-center justify-between mb-1">
                    <Text className="text-slate-400 font-bold text-[10px] uppercase tracking-wider">Pickup Performance</Text>
                    {pickupBenchmark && (
                      <View className={`px-2 py-0.2 rounded-full ${
                        pickupBenchmark.status === 'delayed' ? 'bg-amber-100' : 'bg-emerald-100'
                      }`}>
                        <Text className={`text-[10px] font-black ${
                          pickupBenchmark.status === 'delayed' ? 'text-amber-800' : (pickupBenchmark.status === 'fast' ? 'FAST' : 'ON TIME')
                        }`}>
                          {pickupBenchmark.status === 'delayed' ? 'DELAYED' : (pickupBenchmark.status === 'fast' ? 'FAST' : 'ON TIME')}
                        </Text>
                      </View>
                    )}
                  </View>
                  <Text className="text-slate-900 font-bold text-xs">
                    {pickupBenchmark?.label || (order.pickedUpAt ? `Picked up at ${formatDateTime(order.pickedUpAt)}` : 'Pickup Completed')}
                  </Text>

                  {/* Pickup Rider */}
                  {assignedRiderName && (
                    <View className="mt-2 pt-2 border-t border-slate-100 flex-row items-center justify-between">
                      <View className="flex-row items-center gap-1.5 flex-1 mr-2">
                        <Truck size={12} color="#2563eb" />
                        <Text className="text-slate-700 text-xs font-semibold">Picked up by: <Text className="font-extrabold text-slate-900">{assignedRiderName}</Text></Text>
                      </View>
                      {assignedRider?.phone ? (
                        <TouchableOpacity
                          onPress={() => Linking.openURL(`tel:${assignedRider.phone}`)}
                          className="bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-lg flex-row items-center gap-1"
                        >
                          <Phone size={10} color="#2563eb" />
                          <Text className="text-blue-800 text-[11px] font-bold">Call Rider</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  )}
                </View>
              </View>
            ) : (order.deliveryDate || order.deliverySlot || order.deliveryTime) ? (
              <View className="mt-2.5 bg-blue-50/80 border border-blue-200/80 rounded-xl px-3 py-2 flex-row items-center justify-between">
                <View className="flex-row items-center gap-2 flex-1 mr-2">
                  <Clock size={14} color="#2563eb" />
                  <View className="flex-1">
                    <Text className="text-blue-900 font-bold text-xs" numberOfLines={1}>
                      Target Delivery: {order.deliveryDate || ''} {order.deliverySlot || order.deliveryTime || ''}
                    </Text>
                  </View>
                </View>
                <View className="flex-row items-center gap-1">
                  {isExpressOrder(order) && (
                    <View className="bg-orange-600 px-2 py-0.5 rounded-full">
                      <Text className="text-white text-[10px] font-black tracking-wide uppercase">⚡ EXPRESS 6-8H</Text>
                    </View>
                  )}
                  {order.isUrgent && !isExpressOrder(order) && (
                    <View className="bg-red-500 px-2 py-0.5 rounded-full">
                      <Text className="text-white text-[10px] font-black tracking-wide uppercase">⚡ URGENT</Text>
                    </View>
                  )}
                </View>
              </View>
            ) : null}

            {/* Rider Pickup Note */}
            {Boolean(order.pickupNote || (process as any)?.pickupNote) && (
              <View className="mt-2.5 bg-amber-50/90 border border-amber-300 rounded-xl py-2.5 px-3 flex-row items-start gap-2.5">
                <AlertCircle size={15} color="#d97706" className="mt-0.5" />
                <View className="flex-1">
                  <Text className="text-amber-900 font-extrabold text-[11px] uppercase tracking-wider">
                    Rider Pickup Note
                  </Text>
                  <Text className="text-amber-950 text-xs font-medium mt-0.5">
                    {order.pickupNote || (process as any)?.pickupNote}
                  </Text>
                </View>
              </View>
            )}

            {/* Verification OTPs (Customer Pickup, Store Handover, Delivery) */}
            {Boolean(order.pickupOTP || order.storeOTP || order.deliveryOTP) && (
              <View className="mt-3 pt-3 border-t border-gray-100">
                <View className="flex-row items-center gap-1 mb-2">
                  <KeyRound size={13} color="#64748b" />
                  <Text className="text-[11px] font-extrabold text-gray-500 uppercase tracking-wider">
                    Verification OTPs
                  </Text>
                </View>
                <View className="flex-row flex-wrap gap-2">
                  {order.pickupOTP ? (
                    <View className="bg-blue-50 border border-blue-200 px-3 py-1.5 rounded-xl flex-row items-center gap-1.5">
                      <Text className="text-blue-900 text-xs font-semibold">Customer Pickup OTP:</Text>
                      <Text className="text-blue-700 text-sm font-black tracking-widest">{order.pickupOTP}</Text>
                    </View>
                  ) : null}
                  {order.storeOTP ? (
                    <View className="bg-purple-50 border border-purple-200 px-3 py-1.5 rounded-xl flex-row items-center gap-1.5">
                      <Text className="text-purple-900 text-xs font-semibold">Store Handover OTP:</Text>
                      <Text className="text-purple-700 text-sm font-black tracking-widest">{order.storeOTP}</Text>
                    </View>
                  ) : null}
                  {order.deliveryOTP ? (
                    <View className="bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-xl flex-row items-center gap-1.5">
                      <Text className="text-emerald-900 text-xs font-semibold">Delivery OTP:</Text>
                      <Text className="text-emerald-700 text-sm font-black tracking-widest">{order.deliveryOTP}</Text>
                    </View>
                  ) : null}
                </View>
              </View>
            )}

            {/* Address & Directions */}
            {order.address && (
              <View className="mt-3 flex-row items-center bg-gray-50 p-3 rounded-xl border border-gray-100">
                <View className="w-7 h-7 rounded-full bg-purple-50 items-center justify-center mr-2.5 shrink-0">
                  <MapPin size={13} color="#994bff" />
                </View>
                <View className="flex-1 mr-2">
                  <Text className="text-gray-800 text-xs font-medium" numberOfLines={2}>
                    {typeof order.address === 'string' ? order.address : (order.address?.formattedAddress || order.address?.line1 || 'No address')}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => {
                    const dest = order.latitude ? `${order.latitude},${order.longitude}` : (order.address?.formattedAddress || order.address?.line1 || order.address);
                    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}`).catch(() => {});
                  }}
                  className="bg-white px-2 py-1 rounded-lg border border-gray-200 flex-row items-center shrink-0"
                >
                  <Navigation size={11} color="#2563eb" className="mr-1" />
                  <Text className="text-blue-600 text-xs font-bold">Map</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Item Breakdown */}
            <View className="mt-3 bg-gray-50 rounded-xl p-3 border border-gray-100">
              <View className="flex-row items-center justify-between mb-2">
                <Text className="text-xs font-extrabold text-gray-500 uppercase tracking-wider">Garment / Item Breakdown</Text>
                {(isTaggingState || (isSupervisor && ['processing', 'ready'].includes(order.status))) && (
                  <TouchableOpacity
                    onPress={() => setShowEditModal(true)}
                    className="flex-row items-center bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-lg active:opacity-70"
                  >
                    <Pencil size={11} color="#2563eb" />
                    <Text className="text-blue-600 text-xs font-bold ml-1">Edit Order</Text>
                  </TouchableOpacity>
                )}
              </View>
              {order.items?.map((item: any, idx: number) => {
                const { title, details } = formatItemSummary(item);
                const sid = String(item.serviceType || item.serviceId || '').toLowerCase();
                const itemToken = order.tokens?.[item.serviceType] || order.tokens?.[item.serviceId] || order.tokens?.[sid];
                return (
                  <View key={idx} className="flex-row justify-between mb-1.5 pb-1 border-b border-gray-200/50 last:border-b-0">
                    <View className="flex-1 mr-2">
                      <View className="flex-row items-center flex-wrap gap-1">
                        <Text className="text-gray-900 font-bold text-xs">{title}</Text>
                        {details ? (
                          <View className="bg-gray-200/70 px-1 py-0.5 rounded">
                            <Text className="text-gray-700 text-[10px] font-medium">{details}</Text>
                          </View>
                        ) : null}
                        {itemToken ? (
                          <View className="bg-amber-100 border border-amber-200 px-1 py-0.5 rounded">
                            <Text className="text-amber-800 text-[10px] font-bold">Token #{itemToken}</Text>
                          </View>
                        ) : null}
                      </View>
                      {item.specialInstructions ? <Text className="text-gray-400 text-[10px] mt-0.5">{item.specialInstructions}</Text> : null}
                    </View>
                    <Text className="text-gray-700 font-bold text-xs">
                      {item.totalPrice ? `₹${item.totalPrice}` : ''}
                    </Text>
                  </View>
                );
              })}
              <View className="flex-row justify-between pt-2 mt-1 border-t border-gray-200">
                <Text className="text-gray-900 font-bold text-xs">Total Amount</Text>
                <Text className="text-gray-900 font-extrabold text-sm">₹{orderTotal(order)}</Text>
              </View>
              {order.paymentStatus ? (
                <View className="mt-2">
                  <View className="self-start bg-gray-200 px-2 py-0.5 rounded">
                    <Text className="text-[10px] font-bold text-gray-700 uppercase">{order.paymentStatus}</Text>
                  </View>
                </View>
              ) : null}
            </View>
            </View>
          </View>
        )}

        {!!actionError && (
          <View className="bg-red-50 border border-red-200 rounded-xl p-4 mb-4 flex-row items-center gap-2">
            <AlertCircle color="#ef4444" size={20} />
            <Text className="text-red-600 font-medium flex-1">{actionError}</Text>
          </View>
        )}

        {!!actionSuccess && (
          <View className="bg-green-50 border border-green-200 rounded-xl p-4 mb-4 flex-row items-center gap-2">
            <CheckCircle2 color="#16a34a" size={20} />
            <Text className="text-green-700 font-medium flex-1">{actionSuccess}</Text>
          </View>
        )}

        {isSupervisor && multiLoadPipelines.length > 1 && (
          <MultiLoadPipelineCard
            pipelines={multiLoadPipelines}
            selectedProcessId={selectedProcessId}
            onSelectLoad={setSelectedProcessId}
            onViewSyncPhoto={setPreviewImage}
          />
        )}

        {renderActionState()}

        {/* Garment Count & Scan Details Card */}
        {garmentCountDisplay != null && garmentCountDisplay > 0 && isTaggingDone && (
          <View className="bg-white rounded-xl p-4 shadow-sm border border-gray-100 mb-4">
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-row items-center gap-3 flex-1">
                <View className="w-10 h-10 rounded-full bg-purple-50 items-center justify-center shrink-0">
                  <Shirt size={20} color="#994bff" />
                </View>
                <View className="flex-1">
                  <Text className="text-gray-900 font-bold text-base">
                    {garmentCountDisplay} Garment{garmentCountDisplay > 1 ? 's' : ''} Tagged
                  </Text>
                  <Text className="text-gray-500 text-xs">
                    {aggregated.isMultiLoad
                      ? `Combined across ${aggregated.loadCount} loads · All barcode labels verified`
                      : 'All barcode labels scanned & verified'}
                  </Text>
                </View>
              </View>
              <View className="bg-green-50 border border-green-200 px-2.5 py-1 rounded-full flex-row items-center gap-1 shrink-0">
                <CheckCircle2 size={13} color="#16a34a" />
                <Text className="text-green-700 text-xs font-bold">Verified</Text>
              </View>
            </View>
          </View>
        )}

        {/* Pre-Existing Damage Reports Card */}
        {damageReports.length > 0 && (
          <View className="bg-white rounded-xl p-4 shadow-sm border border-amber-200 mb-4">
            <View className="flex-row items-center justify-between gap-2 mb-3">
              <View className="flex-row items-center gap-2 flex-1">
                <View className="w-8 h-8 rounded-full bg-amber-50 border border-amber-200 items-center justify-center shrink-0">
                  <AlertTriangle size={15} color="#d97706" />
                </View>
                <Text className="text-gray-900 font-bold text-base flex-1" numberOfLines={1}>
                  Pre-Existing Damage Reports
                </Text>
              </View>
              <View className="bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full shrink-0">
                <Text className="text-amber-800 text-[11px] font-bold">
                  {damageReports.length} report{damageReports.length > 1 ? 's' : ''}
                </Text>
              </View>
            </View>

            <View className="gap-3">
              {damageReports.map((report: any, rIdx: number) => {
                const rPhotos: string[] = Array.isArray(report.photos) ? report.photos.filter(Boolean) : [];
                const rVideos: string[] = Array.isArray(report.videos) ? report.videos.filter(Boolean) : [];
                return (
                  <View
                    key={report.id || `dmg-${rIdx}`}
                    className="bg-amber-50/40 border border-amber-200/80 rounded-xl p-3"
                  >
                    <View className="flex-row items-center justify-between flex-wrap gap-1.5 mb-1.5">
                      <View className="flex-row items-center flex-wrap gap-1.5">
                        <Text className="text-gray-900 font-bold text-xs">
                          {report.reportedByName || 'Store Staff'}
                        </Text>
                        {report.loadLabel ? (
                          <View className="bg-white border border-amber-200 px-2 py-0.5 rounded-full">
                            <Text className="text-amber-800 text-[10px] font-bold">{report.loadLabel}</Text>
                          </View>
                        ) : null}
                      </View>
                      <Text className="text-gray-500 text-[11px]">
                        {fmtDT(report.reportedAt || report.createdAt)}
                      </Text>
                    </View>

                    {report.note ? (
                      <Text className="text-gray-800 text-xs mb-2 leading-4">{report.note}</Text>
                    ) : null}

                    {rPhotos.length > 0 && (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={{ gap: 8 }}
                        className="mb-2"
                      >
                        {rPhotos.map((photoUri, pIdx) => (
                          <TouchableOpacity
                            key={`dmg-photo-${rIdx}-${pIdx}`}
                            onPress={() => setPreviewImage(photoUri)}
                            activeOpacity={0.8}
                            className="rounded-xl overflow-hidden border border-amber-200 bg-gray-100 relative"
                            style={{ width: 84, height: 84 }}
                          >
                            <Image
                              source={{ uri: photoUri }}
                              style={{ width: '100%', height: '100%' }}
                              resizeMode="cover"
                            />
                            <View className="absolute bottom-1 right-1 bg-black/60 rounded px-1.5 py-0.5 flex-row items-center gap-0.5">
                              <Eye size={10} color="#fff" />
                              <Text className="text-white text-[9px] font-bold">View</Text>
                            </View>
                          </TouchableOpacity>
                        ))}
                      </ScrollView>
                    )}

                    {rVideos.length > 0 && (
                      <View className="flex-row flex-wrap gap-2">
                        {rVideos.map((videoUri, vIdx) => (
                          <TouchableOpacity
                            key={`dmg-video-${rIdx}-${vIdx}`}
                            onPress={() => Linking.openURL(videoUri)}
                            className="bg-amber-600 px-3 py-1.5 rounded-lg flex-row items-center gap-1.5 active:opacity-90"
                          >
                            <Play size={11} color="#fff" />
                            <Text className="text-white text-xs font-bold">
                              {rVideos.length > 1 ? `Watch Video ${vIdx + 1}` : 'Watch Video'}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {/* Quality & Packaging Proof (Video & Photos) */}
        {(packagingPhotos.length > 0 || packagingVideos.length > 0 || (bundlesCount != null && bundlesCount > 0)) && (
          <View className="bg-white rounded-xl p-4 shadow-sm border border-gray-100 mb-4">
            <View className="flex-row items-center justify-between flex-wrap gap-2 mb-2">
              <View className="flex-row items-center gap-2">
                <Camera size={18} color="#994bff" />
                <Text className="text-gray-900 font-bold text-base">Packaging & Quality Proof</Text>
              </View>
              <View className="flex-row items-center flex-wrap gap-1.5">
                {aggregated.isMultiLoad ? (
                  <View className="bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full">
                    <Text className="text-blue-700 text-[11px] font-bold">{aggregated.loadCount} Loads</Text>
                  </View>
                ) : null}
                {bundlesCount ? (
                  <View className="bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                    <Text className="text-amber-800 text-[11px] font-bold">📦 {bundlesCount} Bundle{bundlesCount > 1 ? 's' : ''}</Text>
                  </View>
                ) : null}
                {packagingVideos.length > 0 ? (
                  <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full flex-row items-center gap-1">
                    <Video size={10} color="#994bff" />
                    <Text className="text-purple-700 text-[11px] font-bold">
                      {packagingVideos.length > 1 ? `${packagingVideos.length} Videos QC` : 'Video QC'}
                    </Text>
                  </View>
                ) : null}
                {packagingPhotos.length > 0 ? (
                  <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                    <Text className="text-purple-700 text-[11px] font-bold">{packagingPhotos.length} photo{packagingPhotos.length > 1 ? 's' : ''}</Text>
                  </View>
                ) : null}
              </View>
            </View>

            {/* Packaging Video Proof Player Cards (all loads) */}
            {packagingVideos.length > 0 ? (
              <View className="gap-2 my-2">
                {packagingVideos.map((vid, vIdx) => {
                  const shortLoadLabel = vid.label.split(' · ')[0];
                  const showLoadSuffix = aggregated.isMultiLoad || packagingVideos.length > 1;
                  return (
                    <View
                      key={`${vid.processId}-${vIdx}`}
                      className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl flex-row items-center justify-between gap-2"
                    >
                      <View className="flex-row items-center gap-2.5 flex-1">
                        <View className="w-9 h-9 rounded-full bg-purple-600 items-center justify-center shrink-0">
                          <Video size={16} color="#fff" />
                        </View>
                        <View className="flex-1">
                          <Text className="text-purple-950 font-bold text-xs" numberOfLines={1}>
                            {showLoadSuffix ? `Verified QC Video · ${vid.label}` : 'Verified QC Video Proof'}
                          </Text>
                          <Text className="text-purple-700 text-[11px]">
                            Short packaging recording by helper
                          </Text>
                        </View>
                      </View>
                      <TouchableOpacity
                        onPress={() => Linking.openURL(vid.url)}
                        className="bg-purple-600 px-3 py-1.5 rounded-lg flex-row items-center gap-1 active:opacity-90 shrink-0"
                      >
                        <Play size={12} color="#fff" />
                        <Text className="text-white text-xs font-bold">
                          {showLoadSuffix ? `Watch Video (${shortLoadLabel})` : 'Watch Video'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </View>
            ) : null}

            {packagingPhotos.length > 0 ? (
              <>
                <Text className="text-gray-500 text-xs mb-3">
                  Tap any photo to view full-screen packaging proof.
                </Text>

                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
                  {packagingPhotos.map((photoUri, idx) => (
                    <TouchableOpacity
                      key={idx}
                      onPress={() => setPreviewImage(photoUri)}
                      activeOpacity={0.8}
                      className="rounded-xl overflow-hidden border border-gray-200 bg-gray-100 shadow-sm relative"
                      style={{ width: 96, height: 96 }}
                    >
                      <Image
                        source={{ uri: photoUri }}
                        style={{ width: '100%', height: '100%' }}
                        resizeMode="cover"
                      />
                      <View className="absolute bottom-1 right-1 bg-black/60 rounded px-1.5 py-0.5 flex-row items-center gap-0.5">
                        <Eye size={10} color="#fff" />
                        <Text className="text-white text-[9px] font-bold">View</Text>
                      </View>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </>
            ) : null}
          </View>
        )}
        
        {/* Step-by-Step Stage Timings & Timeline */}
        {!(isSupervisor && multiLoadPipelines.length > 1) && (multiLoadTimings.length > 1 || timelineEvents.length > 0) && (
          <View className="bg-white rounded-xl p-5 shadow-sm border border-gray-100 mt-1 mb-4">
            <View className="flex-row items-center justify-between mb-4">
              <View className="flex-row items-center gap-2">
                <Clock size={18} color="#994bff" />
                <Text className="text-gray-900 font-bold text-base">Stage Timings & Timeline</Text>
              </View>
              {multiLoadTimings.length > 1 ? (
                <View className="bg-purple-50 border border-purple-200 px-2.5 py-0.5 rounded-full">
                  <Text className="text-purple-700 text-[11px] font-bold">
                    {multiLoadTimings.length} Loads
                  </Text>
                </View>
              ) : (
                <Text className="text-gray-400 text-xs">{timelineEvents.length} stages recorded</Text>
              )}
            </View>

            {multiLoadTimings.length > 1 ? (
              <View className="gap-4">
                {multiLoadTimings.map((loadSec) => (
                  <View
                    key={loadSec.processId}
                    className="bg-gray-50/80 border border-gray-200/80 rounded-xl p-3.5"
                  >
                    <View className="flex-row items-center justify-between gap-2 pb-2.5 mb-3 border-b border-gray-200/80">
                      <Text className="text-gray-900 font-extrabold text-xs flex-1" numberOfLines={1}>
                        {loadSec.label}
                      </Text>
                      <View className="bg-white border border-gray-200 px-2 py-0.5 rounded-full shrink-0">
                        <Text className="text-gray-600 text-[11px] font-bold">
                          {loadSec.events.length} stage{loadSec.events.length === 1 ? '' : 's'}
                        </Text>
                      </View>
                    </View>

                    {loadSec.events.length === 0 ? (
                      <Text className="text-gray-400 text-xs italic">Queued — no stages started yet</Text>
                    ) : (
                      loadSec.events.map((event, idx, arr) => {
                        const ts = event.completedAt || event.startedAt || event.acceptedAt;
                        const ms = ts ? ((ts as any).toMillis?.() || (ts as any).seconds * 1000 || (ts as any)._seconds * 1000 || (typeof ts === 'number' ? ts : 0)) : 0;
                        const dateStr = ms ? new Date(ms).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
                        const isCompleted = !!event.completedAt;

                        return (
                          <View key={`${loadSec.processId}-${event.step}-${idx}`} className="flex-row mb-3.5 last:mb-0">
                            <View className="items-center mr-3">
                              <View className={`w-4 h-4 rounded-full items-center justify-center ${isCompleted ? 'bg-green-500' : 'bg-orange-400'}`}>
                                {isCompleted ? <Check size={10} color="#fff" /> : <View className="w-1.5 h-1.5 rounded-full bg-white" />}
                              </View>
                              {idx < arr.length - 1 && <View className="w-0.5 flex-1 bg-gray-200 my-1" />}
                            </View>
                            <View className="flex-1 pb-0.5">
                              <View className="flex-row items-center justify-between flex-wrap gap-1">
                                <View className="flex-row items-center flex-wrap gap-1.5">
                                  <Text className="text-gray-900 font-bold text-sm">{event.label}</Text>
                                  {event.machineName ? (
                                    <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                                      <Text className="text-purple-700 text-[10px] font-bold">{event.machineName}</Text>
                                    </View>
                                  ) : null}
                                  {(event as any).lateStartSync ? (
                                    <TouchableOpacity
                                      activeOpacity={(event as any).lateStartSync.displayPhotoUrl ? 0.75 : 1}
                                      disabled={!(event as any).lateStartSync.displayPhotoUrl}
                                      onPress={() => {
                                        const url = (event as any).lateStartSync?.displayPhotoUrl;
                                        if (url) setPreviewImage(url);
                                      }}
                                      className="bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-full flex-row items-center gap-1"
                                    >
                                      <AlertTriangle size={10} color="#e11d48" />
                                      <Text className="text-rose-700 text-[10px] font-bold">
                                        {formatLateSyncBadge((event as any).lateStartSync)}
                                      </Text>
                                      {(event as any).lateStartSync.displayPhotoUrl ? (
                                        <Camera size={10} color="#e11d48" />
                                      ) : null}
                                    </TouchableOpacity>
                                  ) : null}
                                </View>
                                <View className="flex-row items-center gap-1.5">
                                  {typeof event.acceptToCompleteMin === 'number' && (
                                    <View className="bg-green-50 border border-green-200 px-2 py-0.5 rounded-full">
                                      <Text className="text-green-700 text-[11px] font-bold">
                                        {event.acceptToCompleteMin}m total
                                      </Text>
                                    </View>
                                  )}
                                  {typeof event.startToCompleteMin === 'number' && event.startToCompleteMin !== event.acceptToCompleteMin && (
                                    <View className="bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full">
                                      <Text className="text-blue-700 text-[11px] font-bold">
                                        {event.startToCompleteMin}m run
                                      </Text>
                                    </View>
                                  )}
                                </View>
                              </View>

                              <View className="flex-row items-center flex-wrap gap-1.5 mt-1">
                                {event.assigneeName ? (
                                  <Text className="text-gray-600 text-xs font-medium">By {event.assigneeName}</Text>
                                ) : null}
                                {event.assigneeName && dateStr ? <Text className="text-gray-300 text-xs">·</Text> : null}
                                {dateStr ? <Text className="text-gray-500 text-xs">{dateStr}</Text> : null}
                              </View>

                              {(event.step === 'getting_washed' || event.step === 'wash') && (event.detergentAddedAt || event.softenerAddedAt) && (
                                <View className="flex-row flex-wrap gap-2 mt-1.5">
                                  {event.detergentAddedAt && (
                                    <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                                      <Check size={10} color="#994bff" />
                                      <Text className="text-purple-700 text-[10px] font-bold">Detergent @ 3m</Text>
                                    </View>
                                  )}
                                  {event.softenerAddedAt && (
                                    <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                                      <Check size={10} color="#994bff" />
                                      <Text className="text-purple-700 text-[10px] font-bold">Softener @ 21m</Text>
                                    </View>
                                  )}
                                </View>
                              )}
                            </View>
                          </View>
                        );
                      })
                    )}
                  </View>
                ))}
              </View>
            ) : (
              timelineEvents.map((event, idx, arr) => {
                const ts = event.completedAt || event.startedAt || event.acceptedAt;
                const ms = ts ? ((ts as any).toMillis?.() || (ts as any).seconds * 1000 || (ts as any)._seconds * 1000 || (typeof ts === 'number' ? ts : 0)) : 0;
                const dateStr = ms ? new Date(ms).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
                const isCompleted = !!event.completedAt;

                return (
                  <View key={idx} className="flex-row mb-4 last:mb-0">
                    <View className="items-center mr-3">
                      <View className={`w-4 h-4 rounded-full items-center justify-center ${isCompleted ? 'bg-green-500' : 'bg-orange-400'}`}>
                        {isCompleted ? <Check size={10} color="#fff" /> : <View className="w-1.5 h-1.5 rounded-full bg-white" />}
                      </View>
                      {idx < arr.length - 1 && <View className="w-0.5 flex-1 bg-gray-200 my-1" />}
                    </View>
                    <View className="flex-1 pb-1">
                      <View className="flex-row items-center justify-between flex-wrap gap-1">
                        <View className="flex-row items-center flex-wrap gap-1.5">
                          <Text className="text-gray-900 font-bold text-sm">{event.label}</Text>
                          {(event as any).machineName ? (
                            <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                              <Text className="text-purple-700 text-[10px] font-bold">{(event as any).machineName}</Text>
                            </View>
                          ) : null}
                          {(event as any).lateStartSync ? (
                            <TouchableOpacity
                              activeOpacity={(event as any).lateStartSync.displayPhotoUrl ? 0.75 : 1}
                              disabled={!(event as any).lateStartSync.displayPhotoUrl}
                              onPress={() => {
                                const url = (event as any).lateStartSync?.displayPhotoUrl;
                                if (url) setPreviewImage(url);
                              }}
                              className="bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-full flex-row items-center gap-1"
                            >
                              <AlertTriangle size={10} color="#e11d48" />
                              <Text className="text-rose-700 text-[10px] font-bold">
                                {formatLateSyncBadge((event as any).lateStartSync)}
                              </Text>
                              {(event as any).lateStartSync.displayPhotoUrl ? (
                                <Camera size={10} color="#e11d48" />
                              ) : null}
                            </TouchableOpacity>
                          ) : null}
                        </View>
                        <View className="flex-row items-center gap-1.5">
                          {typeof event.acceptToCompleteMin === 'number' && (
                            <View className="bg-green-50 border border-green-200 px-2 py-0.5 rounded-full">
                              <Text className="text-green-700 text-[11px] font-bold">
                                {event.acceptToCompleteMin}m total
                              </Text>
                            </View>
                          )}
                          {typeof event.startToCompleteMin === 'number' && event.startToCompleteMin !== event.acceptToCompleteMin && (
                            <View className="bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full">
                              <Text className="text-blue-700 text-[11px] font-bold">
                                {event.startToCompleteMin}m run
                              </Text>
                            </View>
                          )}
                        </View>
                      </View>

                      <View className="flex-row items-center flex-wrap gap-1.5 mt-1">
                        {event.assigneeName ? (
                          <Text className="text-gray-600 text-xs font-medium">By {event.assigneeName}</Text>
                        ) : null}
                        {event.assigneeName && dateStr ? <Text className="text-gray-300 text-xs">·</Text> : null}
                        {dateStr ? <Text className="text-gray-500 text-xs">{dateStr}</Text> : null}
                      </View>

                      {/* Milestones if wash cycle */}
                      {(event.step === 'getting_washed' || event.step === 'wash') && ((event as any).detergentAddedAt || (event as any).softenerAddedAt) && (
                        <View className="flex-row flex-wrap gap-2 mt-1.5">
                          {(event as any).detergentAddedAt && (
                            <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                              <Check size={10} color="#994bff" />
                              <Text className="text-purple-700 text-[10px] font-bold">Detergent @ 3m</Text>
                            </View>
                          )}
                          {(event as any).softenerAddedAt && (
                            <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                              <Check size={10} color="#994bff" />
                              <Text className="text-purple-700 text-[10px] font-bold">Softener @ 21m</Text>
                            </View>
                          )}
                        </View>
                      )}
                    </View>
                  </View>
                );
              })
            )}
          </View>
        )}
        </View>
      </ScrollView>

      {/* Full-screen Photo Preview Modal */}
      {!!previewImage && (
        <Modal
          visible={true}
          transparent={true}
          animationType="fade"
          onRequestClose={() => setPreviewImage(null)}
        >
          <View className="flex-1 bg-black/90 justify-center items-center p-4">
            <TouchableOpacity
              onPress={() => setPreviewImage(null)}
              className="absolute top-12 right-6 w-11 h-11 rounded-full bg-white/20 items-center justify-center z-50 border border-white/20"
            >
              <X size={22} color="#fff" />
            </TouchableOpacity>
            <Image
              source={{ uri: previewImage }}
              className="w-full h-4/5 rounded-2xl"
              resizeMode="contain"
            />
          </View>
        </Modal>
      )}

      {scannerVisible && (
        <QRScanner 
          visible={scannerVisible} 
          onClose={() => setScannerVisible(false)} 
          onScan={handleScan}
          actionType="Garment Label"
          continuous={true}
          progressText={`${effectiveCount} / ${garments?.count || 0} Garments Scanned`}
          currentCount={effectiveCount}
          totalCount={garments?.count || 0}
          onManualScanNext={() => handleScan('DUMMY')}
          onBypassAll={handleTagAll}
        />
      )}
      
      {order && (
        <>
          {showCancelModal && (
            <CancelOrderModal 
              visible={showCancelModal}
              onClose={() => setShowCancelModal(false)}
              onConfirm={handleCancelOrder}
              orderId={orderId}
            />
          )}
          {showRescheduleModal && (
            <RescheduleModal
              visible={showRescheduleModal}
              onClose={() => setShowRescheduleModal(false)}
              onConfirm={handleReschedule}
              title={order.status === 'ready' ? 'Schedule Delivery' : 'Reschedule Pickup'}
            />
          )}
          {showAssignRiderModal && (
            <AssignRiderModal
              visible={showAssignRiderModal}
              onClose={() => setShowAssignRiderModal(false)}
              orderId={orderId}
              isDelivery={order?.status === 'ready' || order?.status === 'out_for_delivery'}
              onAssign={async (riderId) => {
                const isDelivery = order?.status === 'ready' || order?.status === 'out_for_delivery';
                const res = await useOpsProcessStore.getState().assignTaskToRider(orderId, order?.userId || '', riderId, isDelivery);
                if (!res.ok) setActionError(friendlyActionError(res.error));
              }}
            />
          )}
          {showReturnDeliveryModal && (
            <ReturnDeliveryModal
              visible={showReturnDeliveryModal}
              onClose={() => setShowReturnDeliveryModal(false)}
              orderId={orderId}
              customerName={order?.customerName || ''}
              currentSlot={order?.deliveryDate && order?.deliveryTime ? `${order.deliveryDate} • ${order.deliveryTime}` : undefined}
              onConfirm={handleConfirmReturnDelivery}
              onSwitchToReassign={() => {
                setShowReturnDeliveryModal(false);
                setShowAssignRiderModal(true);
              }}
            />
          )}
          {showEmergencyOverrideModal && (
            <EmergencyOverrideModal
              visible={showEmergencyOverrideModal}
              onClose={() => setShowEmergencyOverrideModal(false)}
              onConfirm={handleConfirmEmergencyOverride}
              orderId={orderId}
              stageName={cur ? stepLabel(cur) : 'Current Stage'}
              machineName={curStage?.machineName}
              cycleLockMinLeft={cycleLockMinLeft}
            />
          )}
          {showResetMachineModal && (
            <ResetMachineCycleModal
              visible={showResetMachineModal}
              onClose={() => setShowResetMachineModal(false)}
              onConfirm={handleConfirmResetMachine}
              orderId={orderId}
              stageName={cur ? stepLabel(cur) : 'Current Stage'}
              machineName={curStage?.machineName}
            />
          )}
          {showAssignHelperModal && (
            <AssignHelperModal
              visible={showAssignHelperModal}
              onClose={() => setShowAssignHelperModal(false)}
              processId={process?.id || order.id}
              stepName={cur ? stepLabel(cur) : 'Tagging'}
              onAssign={async (helperId) => {
                if (process) {
                  const res = await useOpsProcessStore.getState().assignStepToHelper(order.id, process.id, order.userId || '', helperId);
                  if (!res.ok) setActionError(friendlyActionError(res.error));
                } else {
                  const res = await useOpsProcessStore.getState().claim(
                    order.id,
                    order.tokenNumber,
                    order.userId,
                    order.vendorId,
                    helperId
                  );
                  if (!res.ok) setActionError(friendlyActionError(res.error));
                }
              }}
              onUnassign={async () => {
                await handleUnassignHelper(started);
              }}
            />
          )}
          {showEditModal && (
            <EditOrderModal
              visible={showEditModal}
              onClose={() => setShowEditModal(false)}
              order={order}
            />
          )}
          {showDamageModal && process && (
            <DamageReportModal
              visible={showDamageModal}
              processId={process.id}
              orderId={orderId}
              orderLabel={`#${orderId.slice(-6).toUpperCase()}${process.serviceLabel ? ` · ${process.serviceLabel}` : ''}`}
              onClose={() => setShowDamageModal(false)}
            />
          )}
        </>
      )}

      {showMachineSyncModal && isCurrentMachineStep && cur && (
        <MachineTimerSyncModal
          visible={showMachineSyncModal}
          step={cur as MachineSyncStep}
          orderId={orderId}
          processId={process?.id}
          machineBadge={machineBadge}
          assignedAt={curStage?.assignedAt}
          onClose={() => setShowMachineSyncModal(false)}
          onConfirmSync={async (syncOptions) => {
            setActionError(null);
            silenceActiveAlerts();
            const res = await startStep(orderId, process?.id, syncOptions);
            if (!res.ok && res.error !== 'already_started') {
              const msg = (res as any).message || friendlyActionError(res.error);
              setActionError(msg);
              throw new Error(msg);
            }
          }}
        />
      )}


    </KeyboardAvoidingView>
  );
}
