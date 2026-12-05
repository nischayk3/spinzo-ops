import React, { useEffect, useRef } from 'react';
import { View, Text, Modal, TouchableOpacity, Alert, Platform, AppState } from 'react-native';
import { Sparkles, CheckCircle2, X, Droplets } from 'lucide-react-native';
import { useWasherReminderStore } from '../store/washerReminderStore';
import { useOpsProcessStore } from '../store/opsProcessStore';
import { useOrderFeedStore } from '../store/orderFeedStore';
import { startVoiceAlertLoop, stopAlarm, isAlertActive } from '../utils/alerts';
import { buildHindiVoicePrompt, extractCleanTokenNumber } from '../utils/voiceScripts';
import { triggerStageNudgeNotification, clearAssignmentNotifications } from '../utils/systemNotifications';
import { SpinzoOverlay } from 'spinzo-overlay';

import { useAuthStore } from '../store/authStore';
import { useOpsStaffStore } from '../store/opsStaffStore';

interface WasherReminderModalProps {
  onActiveChange?: (active: boolean) => void;
}

export function WasherReminderModal({ onActiveChange }: WasherReminderModalProps = {}) {
  const activeRole = useAuthStore(s => s.activeRole);
  const isAvailableForReminders = useOpsStaffStore(s =>
    s.staffDoc?.onShift === true &&
    !s.staffDoc?.onBreak &&
    s.staffDoc?.attendanceStatus !== 'lunch' &&
    s.staffDoc?.attendanceStatus !== 'short_break'
  );
  const activeReminder = useWasherReminderStore(s => s.activeReminder);
  const snoozeReminder = useWasherReminderStore(s => s.snoozeReminder);
  const markChemicalAdded = useOpsProcessStore(s => s.markChemicalAdded);
  const completeStep = useOpsProcessStore(s => s.completeStep);
  const wasAlertingRef = useRef(false);
  const lastAlertedKeyRef = useRef<string>('');

  // Supervisors, admins, off-shift staff, and on-break staff must never receive washer chemical reminders
  const effectiveReminder =
    activeRole === 'supervisor' || activeRole === 'admin' || !isAvailableForReminders
      ? null
      : activeReminder;

  // Lazy lookups: never subscribe to all orders or processes when idle
  const matchedOrder = useOrderFeedStore(s =>
    effectiveReminder ? (s.orderById?.[effectiveReminder.orderId] || s.orders.find(o => o.id === effectiveReminder.orderId)) : undefined
  );
  const matchedProcess = useOpsProcessStore(s => {
    if (!effectiveReminder) return undefined;
    if (effectiveReminder.processId && s.processById?.[effectiveReminder.processId]) {
      return s.processById[effectiveReminder.processId];
    }
    return s.processes.find(p => p.id === effectiveReminder.processId || p.orderId === effectiveReminder.orderId);
  });

  useEffect(() => {
    onActiveChange?.(Boolean(effectiveReminder));
  }, [effectiveReminder, onActiveChange]);

  const isDetergent = effectiveReminder?.milestone === 'detergent';
  const isSoftener = effectiveReminder?.milestone === 'softener';
  const isComplete = effectiveReminder?.milestone === 'complete';

  const title = isDetergent
    ? 'Add Detergent (3 Min)'
    : isSoftener
    ? 'Add Softener (21 Min)'
    : 'Washing Cycle Complete (36 Min)';

  const orderShortId = effectiveReminder
    ? (effectiveReminder.orderId.includes('__')
      ? effectiveReminder.orderId.split('__')[0].slice(-6).toUpperCase()
      : effectiveReminder.orderId.slice(-6).toUpperCase())
    : '';

  const description = isDetergent
    ? `Order #${orderShortId} has reached 3 minutes in the wash cycle. Please add detergent to Washer now.`
    : isSoftener
    ? `Order #${orderShortId} has reached 21 minutes (15 min left — rinse cycle started). Please add fabric softener now.`
    : `Order #${orderShortId} wash cycle (36 mins) is done. Please unload the washer and transfer load to the dryer.`;

  const actionLabel = isDetergent
    ? 'Add Detergent Now'
    : isSoftener
    ? 'Add Softener Now'
    : 'Complete Washing & Unload';

  const snoozeLabel = isComplete ? 'Still running (+3m)' : 'Snooze (+2m)';
  const snoozeMins = isComplete ? 3 : 2;

  const rawToken = matchedProcess?.tokenNumber || matchedOrder?.tokenNumber;
  const cleanToken = extractCleanTokenNumber(rawToken, (matchedOrder as any)?.tokens);
  const voiceText = effectiveReminder
    ? buildHindiVoicePrompt({
        kind: 'nudge',
        step: 'getting_washed',
        phase: effectiveReminder.milestone === 'complete' ? 'started' : effectiveReminder.milestone,
        tokenNumber: rawToken,
        tokensMap: (matchedOrder as any)?.tokens,
      })
    : '';

  const activeAlertKey = effectiveReminder
    ? `${effectiveReminder.processId}:${effectiveReminder.milestone}`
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

  useEffect(() => {
    if (effectiveReminder) {
      if (lastAlertedKeyRef.current === activeAlertKey) return;
      lastAlertedKeyRef.current = activeAlertKey;
      wasAlertingRef.current = true;
      startVoiceAlertLoop(voiceText);

      const isBackgrounded = AppState.currentState !== 'active';
      if (isBackgrounded) {
        triggerStageNudgeNotification({
          orderId: effectiveReminder.orderId,
          orderShortId,
          title,
          message: description,
          step: 'getting_washed',
          phase: isComplete ? 'started' : effectiveReminder.milestone,
        });
      }
      if (Platform.OS === 'android' && isBackgrounded) {
        SpinzoOverlay.showOverlay({
          orderId: effectiveReminder.orderId,
          taskType: 'stage_nudge',
          customerName: title,
          address: description,
          step: 'getting_washed',
          phase: isComplete ? 'started' : effectiveReminder.milestone,
          stepName: actionLabel,
          tokenNumber: cleanToken,
          voiceText,
        } as any);
      }
    } else {
      lastAlertedKeyRef.current = '';
      if (wasAlertingRef.current) {
        wasAlertingRef.current = false;
        stopAlarm();
        clearAssignmentNotifications();
        if (Platform.OS === 'android') {
          try {
            SpinzoOverlay.dismissOverlay();
          } catch { /* non-fatal */ }
        }
      }
    }
  }, [activeAlertKey]);

  useEffect(() => {
    return () => {
      if (wasAlertingRef.current) {
        wasAlertingRef.current = false;
        lastAlertedKeyRef.current = '';
        stopAlarm();
        clearAssignmentNotifications();
        if (Platform.OS === 'android') {
          try {
            SpinzoOverlay.dismissOverlay();
          } catch { /* non-fatal */ }
        }
      }
    };
  }, []);

  if (!effectiveReminder) return null;

  const handleAction = () => {
    const reminder = effectiveReminder;
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';
    // Dismiss immediately (0ms!) and suppress locally for 2m so 5s poller doesn't re-pop before snapshot
    snoozeReminder(2);

    if (isDetergent) {
      markChemicalAdded(reminder.orderId, reminder.processId, 'detergent')
        .then((res) => {
          if (!res?.ok && res?.error && res.error !== 'already_added') {
            Alert.alert('Update Failed', res.error || 'Failed to record detergent addition');
          }
        })
        .catch((err: any) => {
          Alert.alert('Update Failed', err?.message || 'Failed to record detergent addition');
        });
    } else if (isSoftener) {
      markChemicalAdded(reminder.orderId, reminder.processId, 'softener')
        .then((res) => {
          if (!res?.ok && res?.error && res.error !== 'already_added') {
            Alert.alert('Update Failed', res.error || 'Failed to record softener addition');
          }
        })
        .catch((err: any) => {
          Alert.alert('Update Failed', err?.message || 'Failed to record softener addition');
        });
    } else if (isComplete) {
      completeStep(reminder.orderId, reminder.processId)
        .then((res) => {
          if (!res?.ok && res?.error && !['already_completed', 'invalid_state'].includes(res.error)) {
            Alert.alert('Update Failed', res.error || 'Failed to complete wash cycle');
          }
        })
        .catch((err: any) => {
          Alert.alert('Update Failed', err?.message || 'Failed to complete wash cycle');
        });
    }
  };

  const handleSnooze = () => {
    silenceIfActive();
    wasAlertingRef.current = false;
    snoozeReminder(snoozeMins);
  };

  const handleDismiss = () => {
    silenceIfActive();
    wasAlertingRef.current = false;
    lastAlertedKeyRef.current = '';
    // Snooze for 5 minutes on explicit X dismiss so the 5s milestone poller doesn't immediately pop it right back up!
    snoozeReminder(5);
  };

  return (
    <Modal visible={true} transparent={true} animationType="fade">
      <View className="flex-1 bg-black/65 items-center justify-center p-4">
        <View className="bg-bgSurface w-full max-w-sm rounded-3xl p-5 border border-bgSurfaceLight shadow-2xl">
          {/* Header */}
          <View className="flex-row items-center mb-3">
            <View
              className={`w-11 h-11 rounded-2xl items-center justify-center mr-3 ${
                isDetergent
                  ? 'bg-amber-500/20 border border-amber-500/30'
                  : isSoftener
                  ? 'bg-purple-500/20 border border-purple-500/30'
                  : 'bg-emerald-500/20 border border-emerald-500/30'
              }`}
            >
              {isDetergent ? (
                <Droplets size={22} color="#f59e0b" />
              ) : isSoftener ? (
                <Sparkles size={22} color="#a855f7" />
              ) : (
                <CheckCircle2 size={22} color="#22c55e" />
              )}
            </View>

            <View className="flex-1">
              <Text className="text-textPrimary font-black text-base">{title}</Text>
              <Text className="text-textMuted text-xs font-semibold">
                {cleanToken ? `Token #${cleanToken} • ` : ''}Order #{orderShortId} • {effectiveReminder.elapsedMinutes}m elapsed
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

          {/* Description */}
          <View className="bg-bgDark p-3.5 rounded-2xl border border-bgSurfaceLight/60 mb-4">
            <Text className="text-textSecondary text-sm leading-relaxed">{description}</Text>
          </View>

          {/* Action Buttons */}
          <View className="gap-2.5">
            <TouchableOpacity
              onPress={handleAction}
              className={`h-12 rounded-xl flex-row items-center justify-center ${
                isDetergent
                  ? 'bg-amber-600'
                  : isSoftener
                  ? 'bg-purple-600'
                  : 'bg-emerald-600'
              }`}
            >
              {isComplete ? (
                <CheckCircle2 size={18} color="#fff" className="mr-2" />
              ) : (
                <Droplets size={18} color="#fff" className="mr-2" />
              )}
              <Text className="text-white font-black text-sm">{actionLabel}</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={handleSnooze}
              className="h-11 rounded-xl bg-bgDark border border-bgSurfaceLight items-center justify-center"
            >
              <Text className="text-textSecondary font-semibold text-xs">{snoozeLabel}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}
