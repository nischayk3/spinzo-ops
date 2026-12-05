import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  Image,
  ActivityIndicator,
  Alert,
  ScrollView,
  Platform,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import {
  X,
  Clock,
  Camera,
  AlertTriangle,
  Check,
  Minus,
  Plus,
  Droplets,
  Wind,
  RefreshCw,
} from 'lucide-react-native';
import {
  MachineSyncStep,
  MACHINE_CYCLE_MINUTES,
  MACHINE_MIN_UNLOAD_MINUTES,
  WASHER_DETERGENT_MINUTE,
  WASHER_SOFTENER_MINUTE,
  LATE_START_FINE_AMOUNT,
  computeSyncedStartTime,
  getQuickRemainingOptions,
} from '../utils/machineSync';
import { uploadMediaToStorage } from '../utils/firebaseUpload';

interface MachineTimerSyncModalProps {
  visible: boolean;
  step: MachineSyncStep;
  orderId: string;
  processId?: string;
  machineBadge?: string | null;
  assignedAt?: unknown;
  onClose: () => void;
  onConfirmSync: (syncOptions: {
    remainingMinutes: number;
    displayPhotoUrl: string;
    detergentAlreadyAdded: boolean;
  }) => Promise<void> | void;
}

function toMs(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const anyTs = ts as any;
  if (typeof anyTs?.toMillis === 'function') return anyTs.toMillis();
  if (typeof anyTs?.seconds === 'number') return anyTs.seconds * 1000;
  if (typeof anyTs?._seconds === 'number') return anyTs._seconds * 1000;
  return null;
}

export function MachineTimerSyncModal({
  visible,
  step,
  orderId,
  processId,
  machineBadge,
  assignedAt,
  onClose,
  onConfirmSync,
}: MachineTimerSyncModalProps) {
  const isWash = step === 'getting_washed';
  const cycleMin = MACHINE_CYCLE_MINUTES[step];
  const defaultRemaining = isWash ? 20 : 25;
  const quickOptions = useMemo(() => getQuickRemainingOptions(step), [step]);

  const [remainingMin, setRemainingMin] = useState<number>(defaultRemaining);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [uploadedPhotoUrl, setUploadedPhotoUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [detergentAdded, setDetergentAdded] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setRemainingMin(isWash ? 20 : 25);
      setPhotoUri(null);
      setUploadedPhotoUrl(null);
      setUploading(false);
      setSubmitting(false);
      setDetergentAdded(true);
      setErrorMsg(null);
    }
  }, [visible, isWash, orderId, processId]);

  const assignedAtMs = useMemo(() => toMs(assignedAt), [assignedAt]);

  const preview = useMemo(() => {
    return computeSyncedStartTime({
      step,
      remainingMin,
      nowMs: Date.now(),
      assignedAtMs,
    });
  }, [step, remainingMin, assignedAtMs]);

  const elapsedMin = preview.ok ? preview.backdatedMin : Math.max(1, cycleMin - remainingMin);
  const unloadUnlockInMin = Math.max(0, MACHINE_MIN_UNLOAD_MINUTES - elapsedMin);
  const softenerInMin = isWash ? Math.max(0, WASHER_SOFTENER_MINUTE - elapsedMin) : 0;

  const adjustMinutes = (delta: number) => {
    setRemainingMin((prev) => Math.max(1, Math.min(cycleMin - 1, prev + delta)));
  };

  const handleCaptureDisplayPhoto = async () => {
    setErrorMsg(null);
    try {
      let result: ImagePicker.ImagePickerResult;
      if (Platform.OS === 'web') {
        result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          quality: 0.45,
        });
      } else {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          Alert.alert('Camera Permission', 'Please allow camera access to photograph the machine display.');
          return;
        }
        result = await ImagePicker.launchCameraAsync({
          mediaTypes: ['images'],
          quality: 0.45,
        });
      }

      if (result.canceled || !result.assets?.[0]?.uri) return;

      const localUri = result.assets[0].uri;
      setPhotoUri(localUri);
      setUploadedPhotoUrl(null);
      setUploading(true);

      const cleanOrderId = orderId.includes('__') ? orderId.split('__')[0] : orderId;
      const downloadUrl = await uploadMediaToStorage(
        localUri,
        `ops_machine_sync/${cleanOrderId}`,
        false
      );
      setUploadedPhotoUrl(downloadUrl);
    } catch (err: any) {
      setPhotoUri(null);
      setUploadedPhotoUrl(null);
      setErrorMsg(err?.message || 'Failed to upload display photo. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const handleConfirm = async () => {
    if (!uploadedPhotoUrl) {
      setErrorMsg('Please take a photo of the machine timer display first.');
      return;
    }
    if (!preview.ok) {
      setErrorMsg(preview.error);
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onConfirmSync({
        remainingMinutes: remainingMin,
        displayPhotoUrl: uploadedPhotoUrl,
        detergentAlreadyAdded: isWash ? detergentAdded && elapsedMin >= WASHER_DETERGENT_MINUTE : false,
      });
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to sync machine timer.');
    } finally {
      setSubmitting(false);
    }
  };

  const MachineIcon = isWash ? Droplets : Wind;
  const canConfirm = Boolean(uploadedPhotoUrl && !uploading && !submitting && preview.ok);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 bg-black/60 justify-end sm:justify-center sm:items-center">
        <View className="bg-white rounded-t-3xl sm:rounded-2xl w-full sm:max-w-md max-h-[92%] overflow-hidden shadow-2xl">
          {/* Header */}
          <View className="flex-row items-center justify-between px-5 py-4 border-b border-gray-100">
            <View className="flex-row items-center gap-2.5 flex-1">
              <View className="w-9 h-9 rounded-xl bg-amber-100 items-center justify-center">
                <MachineIcon size={18} color="#d97706" />
              </View>
              <View className="flex-1">
                <Text className="text-gray-900 font-extrabold text-base">
                  Sync Running {isWash ? 'Washer' : 'Dryer'}
                </Text>
                <Text className="text-gray-500 text-xs">
                  {machineBadge ? `${machineBadge} · ` : ''}Standard {cycleMin}m cycle
                </Text>
              </View>
            </View>
            <TouchableOpacity
              onPress={onClose}
              disabled={submitting}
              className="w-8 h-8 rounded-full bg-gray-100 items-center justify-center"
            >
              <X size={18} color="#475569" />
            </TouchableOpacity>
          </View>

          <ScrollView className="px-5 py-4" showsVerticalScrollIndicator={false}>
            {/* ₹50 Fine Policy Banner */}
            <View className="bg-rose-50 border border-rose-200 rounded-xl p-3 mb-4 flex-row items-start gap-2.5">
              <AlertTriangle size={16} color="#e11d48" style={{ marginTop: 1 }} />
              <View className="flex-1">
                <Text className="text-rose-800 font-bold text-xs">
                  ₹{LATE_START_FINE_AMOUNT} Late-Start Fine Applies
                </Text>
                <Text className="text-rose-700 text-[11px] mt-0.5 leading-4">
                  Syncing a forgotten start logs a ₹{LATE_START_FINE_AMOUNT} fine on your shift record & tags this order for the supervisor.
                </Text>
              </View>
            </View>

            {/* Step 1: Remaining Minutes on Machine Display */}
            <View className="mb-4">
              <View className="flex-row items-center gap-1.5 mb-2">
                <Clock size={14} color="#4f46e5" />
                <Text className="text-gray-900 font-bold text-sm">
                  1. Minutes left on machine display
                </Text>
              </View>

              {/* Big Stepper */}
              <View className="flex-row items-center justify-between bg-gray-50 border border-gray-200 rounded-2xl p-2 mb-2.5">
                <TouchableOpacity
                  onPress={() => adjustMinutes(-1)}
                  disabled={remainingMin <= 1 || submitting}
                  className={`w-12 h-12 rounded-xl items-center justify-center ${
                    remainingMin <= 1 ? 'bg-gray-200' : 'bg-white border border-gray-200'
                  }`}
                >
                  <Minus size={20} color={remainingMin <= 1 ? '#94a3b8' : '#1e293b'} />
                </TouchableOpacity>

                <View className="items-center">
                  <Text className="text-3xl font-extrabold text-gray-900">{remainingMin}</Text>
                  <Text className="text-[11px] font-semibold text-gray-500">min remaining</Text>
                </View>

                <TouchableOpacity
                  onPress={() => adjustMinutes(1)}
                  disabled={remainingMin >= cycleMin - 1 || submitting}
                  className={`w-12 h-12 rounded-xl items-center justify-center ${
                    remainingMin >= cycleMin - 1 ? 'bg-gray-200' : 'bg-white border border-gray-200'
                  }`}
                >
                  <Plus size={20} color={remainingMin >= cycleMin - 1 ? '#94a3b8' : '#1e293b'} />
                </TouchableOpacity>
              </View>

              {/* Quick Tap Pills */}
              <View className="flex-row flex-wrap gap-1.5 mb-2.5">
                {quickOptions.map((mins) => {
                  const selected = remainingMin === mins;
                  return (
                    <TouchableOpacity
                      key={mins}
                      onPress={() => setRemainingMin(mins)}
                      disabled={submitting}
                      className={`px-3 py-1.5 rounded-lg border ${
                        selected
                          ? 'bg-indigo-600 border-indigo-600'
                          : 'bg-white border-gray-200'
                      }`}
                    >
                      <Text
                        className={`text-xs font-bold ${
                          selected ? 'text-white' : 'text-gray-700'
                        }`}
                      >
                        {mins}m left
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              {/* Live Sync Preview */}
              <View className="bg-indigo-50/70 border border-indigo-200 rounded-xl px-3 py-2">
                <Text className="text-indigo-900 text-xs font-semibold">
                  Started ~{elapsedMin}m ago ·{' '}
                  {unloadUnlockInMin === 0
                    ? 'Unload unlocked now'
                    : `Unload unlocks in ~${unloadUnlockInMin}m`}
                  {isWash && softenerInMin > 0 ? ` · Softener in ~${softenerInMin}m` : ''}
                </Text>
                {preview.ok && preview.wasClampedToAssignedAt && (
                  <Text className="text-amber-700 text-[11px] font-medium mt-0.5">
                    Capped to when this task was assigned ({elapsedMin}m ago).
                  </Text>
                )}
              </View>
            </View>

            {/* Step 2: Live Photo of Machine Display */}
            <View className="mb-4">
              <View className="flex-row items-center justify-between mb-2">
                <View className="flex-row items-center gap-1.5">
                  <Camera size={14} color="#4f46e5" />
                  <Text className="text-gray-900 font-bold text-sm">
                    2. Photo of machine timer display
                  </Text>
                </View>
                <Text className="text-[11px] font-bold text-rose-600">Required</Text>
              </View>

              {photoUri ? (
                <View className="rounded-xl overflow-hidden border border-gray-200 bg-gray-50">
                  <Image
                    source={{ uri: photoUri }}
                    className="w-full h-40"
                    resizeMode="cover"
                  />
                  <View className="flex-row items-center justify-between px-3 py-2 bg-white border-t border-gray-100">
                    {uploading ? (
                      <View className="flex-row items-center gap-2">
                        <ActivityIndicator size="small" color="#4f46e5" />
                        <Text className="text-xs font-semibold text-indigo-700">Uploading photo...</Text>
                      </View>
                    ) : uploadedPhotoUrl ? (
                      <View className="flex-row items-center gap-1.5">
                        <Check size={14} color="#16a34a" />
                        <Text className="text-xs font-bold text-green-700">Display photo ready</Text>
                      </View>
                    ) : (
                      <Text className="text-xs text-rose-600 font-medium">Upload failed</Text>
                    )}

                    <TouchableOpacity
                      onPress={handleCaptureDisplayPhoto}
                      disabled={uploading || submitting}
                      className="flex-row items-center gap-1 px-2.5 py-1 rounded-lg bg-gray-100"
                    >
                      <RefreshCw size={12} color="#334155" />
                      <Text className="text-xs font-bold text-gray-700">Retake</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <TouchableOpacity
                  onPress={handleCaptureDisplayPhoto}
                  disabled={uploading || submitting}
                  className="border-2 border-dashed border-indigo-300 bg-indigo-50/40 rounded-xl py-6 items-center justify-center"
                >
                  <View className="w-11 h-11 rounded-full bg-indigo-100 items-center justify-center mb-2">
                    <Camera size={22} color="#4f46e5" />
                  </View>
                  <Text className="text-indigo-900 font-bold text-sm">
                    Tap to Photograph Timer Display
                  </Text>
                  <Text className="text-indigo-600 text-xs mt-0.5">
                    Clearly show the remaining minutes on the machine
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Washer Detergent Toggle (only when elapsed >= 3m) */}
            {isWash && elapsedMin >= WASHER_DETERGENT_MINUTE && (
              <TouchableOpacity
                onPress={() => setDetergentAdded((v) => !v)}
                disabled={submitting}
                className={`flex-row items-center justify-between p-3 rounded-xl border mb-4 ${
                  detergentAdded
                    ? 'bg-emerald-50 border-emerald-200'
                    : 'bg-gray-50 border-gray-200'
                }`}
              >
                <View className="flex-1 pr-3">
                  <Text className="text-gray-900 font-bold text-xs">
                    Detergent already added
                  </Text>
                  <Text className="text-gray-500 text-[11px] mt-0.5">
                    Marks 3m detergent step done so you only get the Softener alert at 21m
                  </Text>
                </View>
                <View
                  className={`w-6 h-6 rounded-md items-center justify-center border ${
                    detergentAdded
                      ? 'bg-emerald-600 border-emerald-600'
                      : 'bg-white border-gray-300'
                  }`}
                >
                  {detergentAdded && <Check size={14} color="#fff" />}
                </View>
              </TouchableOpacity>
            )}

            {errorMsg && (
              <View className="bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 mb-3">
                <Text className="text-rose-700 text-xs font-semibold">{errorMsg}</Text>
              </View>
            )}
          </ScrollView>

          {/* Footer CTA */}
          <View className="px-5 py-4 border-t border-gray-100 bg-gray-50/70">
            <TouchableOpacity
              onPress={handleConfirm}
              disabled={!canConfirm}
              className={`h-13 py-3.5 rounded-xl items-center justify-center flex-row gap-2 ${
                canConfirm ? 'bg-amber-600' : 'bg-gray-300'
              }`}
            >
              {submitting ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text className="text-white font-extrabold text-sm">
                  Sync Timer & Apply ₹{LATE_START_FINE_AMOUNT} Fine
                </Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}
