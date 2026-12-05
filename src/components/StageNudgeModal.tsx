import React, { useState, useEffect, useRef } from 'react';
import { View, Text, Modal, TouchableOpacity, Alert, Platform, AppState } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Clock, Play, CheckCircle, X, ExternalLink, RefreshCw } from 'lucide-react-native';
import { MachineTimerSyncModal } from './MachineTimerSyncModal';
import { MachineSyncStep, LATE_START_FINE_AMOUNT } from '../utils/machineSync';
import { useOpsProcessStore } from '../store/opsProcessStore';
import { useOrderFeedStore } from '../store/orderFeedStore';
import { useAuthStore } from '../store/authStore';
import { useOpsStaffStore } from '../store/opsStaffStore';
import { useStaffRosterStore } from '../store/staffRosterStore';
import { getActiveStageNudge, ActiveStageNudge, recordLocalSnooze } from '../utils/stageNudges';
import { startVoiceAlertLoop, stopAlarm, isAlertActive } from '../utils/alerts';
import { buildHindiVoicePrompt, extractCleanTokenNumber } from '../utils/voiceScripts';
import { triggerStageNudgeNotification, clearAssignmentNotifications } from '../utils/systemNotifications';
import { SpinzoOverlay } from 'spinzo-overlay';
import type { RootStackParamList } from '../navigation/RootNavigator';

interface StageNudgeModalProps {
  suppressed?: boolean;
  onActiveChange?: (active: boolean) => void;
}

export function StageNudgeModal({ suppressed = false, onActiveChange }: StageNudgeModalProps = {}) {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const userId = useAuthStore(s => s.user?.id);
  const activeRole = useAuthStore(s => s.activeRole);
  const onShift = useOpsStaffStore(s => s.staffDoc?.onShift === true);
  const isOnBreak = useOpsStaffStore(s => Boolean(
    s.staffDoc?.onBreak ||
    s.staffDoc?.attendanceStatus === 'lunch' ||
    s.staffDoc?.attendanceStatus === 'short_break'
  ));
  const rosterHelpers = useStaffRosterStore(s => s.roster.helpers);
  const processes = useOpsProcessStore(s => s.processes);
  const processById = useOpsProcessStore(s => s.processById);
  const snoozeNudge = useOpsProcessStore(s => s.snoozeNudge);
  const startStep = useOpsProcessStore(s => s.startStep);
  const completeStep = useOpsProcessStore(s => s.completeStep);
  const [activeNudge, setActiveNudge] = useState<ActiveStageNudge | null>(null);
  const [syncTarget, setSyncTarget] = useState<{
    orderId: string;
    processId: string;
    step: MachineSyncStep;
    machineBadge?: string | null;
    assignedAt?: unknown;
  } | null>(null);
  const wasAlertingRef = useRef(false);
  const lastAlertedKeyRef = useRef<string>('');

  // Lazy lookup: only subscribes to the single matched order when activeNudge is present (never subscribes to all orders when idle)
  const matchedOrder = useOrderFeedStore(s =>
    activeNudge ? (s.orderById?.[activeNudge.orderId] || s.orders.find(o => o.id === activeNudge.orderId)) : undefined
  );

  // Poll for nudges every 5 seconds with equality guard so modal doesn't re-render when nothing changed
  useEffect(() => {
    if (!userId || activeRole === 'supervisor' || activeRole === 'admin' || !onShift || isOnBreak) {
      setActiveNudge(prev => (prev === null ? prev : null));
      return;
    }

    const check = () => {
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
      if (onShift && !isOnBreak && userId) {
        workingHelperIds.add(userId);
      }

      const nudge = getActiveStageNudge(processes, userId, Date.now(), activeRole || undefined, {
        onShift,
        onBreak: isOnBreak,
        workingHelperIds,
      });
      setActiveNudge(prev => {
        if (!prev && !nudge) return prev;
        if (
          prev &&
          nudge &&
          prev.orderId === nudge.orderId &&
          prev.processId === nudge.processId &&
          prev.step === nudge.step &&
          prev.phase === nudge.phase &&
          prev.elapsedMinutes === nudge.elapsedMinutes
        ) {
          return prev;
        }
        return nudge;
      });
    };

    check();
    const interval = setInterval(check, 5000);
    return () => clearInterval(interval);
  }, [processes, userId, activeRole, onShift, isOnBreak, rosterHelpers]);

  const effectiveNudge = suppressed ? null : activeNudge;

  useEffect(() => {
    onActiveChange?.(Boolean(effectiveNudge));
  }, [effectiveNudge, onActiveChange]);

  const matchedProcess = effectiveNudge
    ? (effectiveNudge.processId ? processById?.[effectiveNudge.processId] : undefined) ||
      processes.find(p => p.orderId === effectiveNudge.orderId)
    : undefined;
  const rawToken = matchedProcess?.tokenNumber || matchedOrder?.tokenNumber;
  const cleanToken = extractCleanTokenNumber(rawToken, (matchedOrder as any)?.tokens);
  const voiceText = effectiveNudge
    ? buildHindiVoicePrompt({
        kind: 'nudge',
        step: effectiveNudge.step,
        phase: effectiveNudge.phase,
        tokenNumber: rawToken,
        tokensMap: (matchedOrder as any)?.tokens,
      })
    : '';

  const activeAlertKey = effectiveNudge
    ? `${effectiveNudge.processId || effectiveNudge.orderId}:${effectiveNudge.step}:${effectiveNudge.phase}`
    : '';

  const silenceIfActive = () => {
    if (!isAlertActive() && !wasAlertingRef.current) return;
    stopAlarm();
    clearAssignmentNotifications();
    if (Platform.OS === 'android') {
      try {
        SpinzoOverlay.dismissOverlay();
      } catch { /* non-fatal */ }
    }
  };

  // Alert triggers: Chime-then-Hindi-voice loop + background-only system notification & Android overlay
  useEffect(() => {
    if (effectiveNudge) {
      if (lastAlertedKeyRef.current === activeAlertKey) return;
      lastAlertedKeyRef.current = activeAlertKey;
      wasAlertingRef.current = true;
      startVoiceAlertLoop(voiceText);

      const isBackgrounded = AppState.currentState !== 'active';
      if (isBackgrounded) {
        triggerStageNudgeNotification({
          orderId: effectiveNudge.orderId,
          orderShortId: effectiveNudge.orderId.slice(-6).toUpperCase(),
          title: effectiveNudge.title,
          message: effectiveNudge.message,
          step: effectiveNudge.step,
          phase: effectiveNudge.phase,
        });
      }

      if (Platform.OS === 'android' && isBackgrounded) {
        SpinzoOverlay.showOverlay({
          orderId: effectiveNudge.orderId,
          taskType: 'stage_nudge',
          customerName: effectiveNudge.title,
          address: effectiveNudge.message,
          step: effectiveNudge.step,
          phase: effectiveNudge.phase,
          stepName: effectiveNudge.actionLabel,
          tokenNumber: cleanToken,
          voiceText,
        } as any);
      }
    } else {
      lastAlertedKeyRef.current = '';
      if (wasAlertingRef.current) {
        wasAlertingRef.current = false;
        if (!suppressed) {
          stopAlarm();
          clearAssignmentNotifications();
          if (Platform.OS === 'android') {
            try {
              SpinzoOverlay.dismissOverlay();
            } catch { /* non-fatal */ }
          }
        }
      }
    }
  }, [activeAlertKey, suppressed]);

  useEffect(() => {
    return () => {
      if (wasAlertingRef.current) {
        wasAlertingRef.current = false;
        lastAlertedKeyRef.current = '';
        stopAlarm();
        if (Platform.OS === 'android') {
          try {
            SpinzoOverlay.dismissOverlay();
          } catch { /* non-fatal */ }
        }
      }
    };
  }, []);

  if (!effectiveNudge) {
    if (!syncTarget) return null;
    return (
      <MachineTimerSyncModal
        visible={true}
        step={syncTarget.step}
        orderId={syncTarget.orderId}
        processId={syncTarget.processId}
        machineBadge={syncTarget.machineBadge}
        assignedAt={syncTarget.assignedAt}
        onClose={() => setSyncTarget(null)}
        onConfirmSync={async (syncOptions) => {
          const res = await startStep(syncTarget.orderId, syncTarget.processId, syncOptions);
          if (!res?.ok && res?.error && !['already_started', 'invalid_state'].includes(res.error)) {
            throw new Error((res as any).message || res.error || 'Failed to sync timer');
          }
          setSyncTarget(null);
        }}
      />
    );
  }

  const handleDismiss = () => {
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';
    const current = effectiveNudge;
    // Snooze BOTH locally AND on backend so the 1-min FCM cron doesn't immediately re-push!
    recordLocalSnooze(`${current.processId || current.orderId}_${current.step}_${current.phase}`);
    setActiveNudge(null);
    snoozeNudge(current.orderId, current.step as any, current.phase as any, current.processId).catch(() => {});
  };

  const handleSnooze = () => {
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';
    const current = effectiveNudge;
    // Instantly record local snooze and dismiss the dialog so operations are 100% smooth
    recordLocalSnooze(`${current.processId || current.orderId}_${current.step}_${current.phase}`);
    setActiveNudge(null);

    snoozeNudge(
      current.orderId,
      current.step as any,
      current.phase as any,
      current.processId
    ).catch((e: any) => {
      console.warn('Background snooze failed:', e);
    });
  };

  const isHandsOn = effectiveNudge.phase === 'hands_on' || effectiveNudge.step === 'tagging' || effectiveNudge.step === 'packaging';

  const handleAction = () => {
    const current = effectiveNudge;
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';

    // Dismiss immediately (0ms!) and record local snooze so 5s poller doesn't re-pop before snapshot
    recordLocalSnooze(`${current.processId || current.orderId}_${current.step}_${current.phase}`);
    setActiveNudge(null);

    if (isHandsOn) {
      snoozeNudge(current.orderId, current.step as any, current.phase as any, current.processId).catch(() => {});
      navigation.navigate('OrderDetail', {
        orderId: current.orderId,
        processId: current.processId,
      });
      return;
    }

    const actionPromise =
      current.phase === 'accepted'
        ? startStep(current.orderId, current.processId)
        : completeStep(current.orderId, current.processId);

    actionPromise
      .then((res) => {
        const alreadyDoneErrors = ['already_started', 'already_completed', 'already_progressed', 'invalid_state'];
        if (!res?.ok && res?.error && !alreadyDoneErrors.includes(res.error)) {
          const errorMap: Record<string, string> = {
            machine_capacity_reached: 'All machines are currently running. Please wait for an active cycle to finish.',
            unauthorized: 'You are not assigned to this step.',
            not_found: 'Process record not found. Please refresh.',
            server_error: 'Server is synchronizing. Please tap again to retry.',
            internal: 'Connection glitch. Please tap again to retry.',
            invalid_input: 'Action could not be verified. Please tap again.',
          };
          Alert.alert('Action Failed', errorMap[res.error] || res.error || 'Action failed. Please try again.');
        }
      })
      .catch(() => {
        Alert.alert('Connection Error', 'Could not sync action. Please check internet and try again.');
      });
  };

  const isComplete = effectiveNudge.phase === 'started';
  const canLateSync =
    effectiveNudge.phase === 'accepted' &&
    (effectiveNudge.step === 'getting_washed' || effectiveNudge.step === 'getting_dried');

  const handleOpenSync = () => {
    if (!canLateSync) return;
    const current = effectiveNudge;
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';
    recordLocalSnooze(`${current.processId || current.orderId}_${current.step}_${current.phase}`);
    const stageData = matchedProcess?.stages?.[current.step];
    setSyncTarget({
      orderId: current.orderId,
      processId: current.processId,
      step: current.step as MachineSyncStep,
      machineBadge: stageData?.machineName || null,
      assignedAt: stageData?.assignedAt,
    });
    setActiveNudge(null);
  };

  return (
    <Modal visible={true} transparent={true} animationType="fade">
      <View className="flex-1 bg-black/60 items-center justify-center p-4">
        <View className="bg-bgSurface w-full max-w-sm rounded-2xl p-5 border border-bgSurfaceLight shadow-2xl">
          {/* Header */}
          <View className="flex-row items-center mb-3">
            <View className={`w-10 h-10 rounded-full items-center justify-center mr-3 ${isComplete ? 'bg-success/20' : 'bg-warning/20'}`}>
              {isComplete ? (
                <CheckCircle size={22} color="#22c55e" />
              ) : (
                <Clock size={22} color="#f59e0b" />
              )}
            </View>
            <View className="flex-1">
              <Text className="text-textPrimary font-bold text-lg">{effectiveNudge.title}</Text>
              <Text className="text-textMuted text-xs font-semibold">
                {cleanToken ? `Token #${cleanToken} • ` : ''}Order #{effectiveNudge.orderId.includes('__') ? effectiveNudge.orderId.split('__')[0].slice(-6).toUpperCase() : effectiveNudge.orderId.slice(-6).toUpperCase()} • {effectiveNudge.elapsedMinutes}m elapsed
              </Text>
            </View>
            <TouchableOpacity
              onPress={handleDismiss}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              className="p-1 rounded-full bg-bgDark border border-bgSurfaceLight/50"
            >
              <X size={16} color="#94a3b8" />
            </TouchableOpacity>
          </View>

          {/* Message */}
          <View className="bg-bgDark p-3.5 rounded-xl border border-bgSurfaceLight/60 mb-4">
            <Text className="text-textSecondary text-sm leading-relaxed">
              {effectiveNudge.message}
            </Text>
          </View>

          {/* Action Buttons */}
          <View className="gap-2.5">
            <TouchableOpacity
              onPress={handleAction}
              className={`h-12 rounded-xl flex-row items-center justify-center ${isComplete ? 'bg-success' : 'bg-primary'}`}
            >
              {isComplete ? (
                <CheckCircle size={18} color="#fff" className="mr-2" />
              ) : isHandsOn ? (
                <ExternalLink size={18} color="#fff" className="mr-2" />
              ) : (
                <Play size={18} color="#fff" className="mr-2" />
              )}
              <Text className="text-white font-bold text-base">{effectiveNudge.actionLabel}</Text>
            </TouchableOpacity>

            {canLateSync && (
              <TouchableOpacity
                onPress={handleOpenSync}
                className="h-11 rounded-xl bg-amber-500/15 border border-amber-500/40 flex-row items-center justify-center gap-2"
              >
                <RefreshCw size={15} color="#f59e0b" />
                <Text className="text-amber-400 font-bold text-sm">
                  Already Running? Sync Timer (₹{LATE_START_FINE_AMOUNT})
                </Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              onPress={handleSnooze}
              className="h-11 rounded-xl bg-bgDark border border-bgSurfaceLight items-center justify-center"
            >
              <Text className="text-textSecondary font-semibold text-sm">
                {effectiveNudge.snoozeLabel}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}
