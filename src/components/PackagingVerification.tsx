import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, Image, Alert, ActivityIndicator } from 'react-native';
import { ScanLine, CheckCircle2, Camera, Video, Package, ChevronRight } from 'lucide-react-native';
import * as ImagePicker from 'expo-image-picker';
import { QRScanner } from './QRScanner';
import { uploadMediaToStorage } from '../utils/firebaseUpload';
import { usePackagingDraftStore } from '../store/packagingDraftStore';
import {
  PackagingWizardStep,
  addScannedSeq,
  hasPackagingDraftProgress,
  packagingDraftKey,
  sanitizePackagingDraft,
  toggleScannedSeq,
} from '../utils/packagingDraft';

interface PackagingVerificationProps {
  orderId: string;
  processId?: string;
  totalGarments: number;
  onPrint?: (bundles: number) => Promise<boolean>;
  onComplete: (payload: { photos: string[]; videoUrl: string | null; bundles: number }) => void;
}

export const PackagingVerification = ({
  orderId,
  processId,
  totalGarments,
  onComplete,
}: PackagingVerificationProps) => {
  const draftKey = useMemo(() => packagingDraftKey(orderId, processId), [orderId, processId]);
  const savedDraft = usePackagingDraftStore(s => s.drafts[draftKey]);
  const patchDraft = usePackagingDraftStore(s => s.patchDraft);
  const addPhoto = usePackagingDraftStore(s => s.addPhoto);
  const setDraftVideoUrl = usePackagingDraftStore(s => s.setVideoUrl);

  const draft = useMemo(
    () => sanitizePackagingDraft(savedDraft, totalGarments),
    [savedDraft, totalGarments]
  );

  const step: PackagingWizardStep = draft.step;
  const photos = draft.photos;
  const videoUrl = draft.videoUrl;
  const bundles = draft.bundles;
  const scanned = useMemo(() => new Set(draft.scannedSeqs), [draft.scannedSeqs]);

  // Track whether this mount resumed an existing saved draft
  const resumedRef = useRef<boolean>(hasPackagingDraftProgress(savedDraft));
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Transient local-only UI state (in-flight upload previews + scanner modal)
  const [uploadingCount, setUploadingCount] = useState(0);
  const uploading = uploadingCount > 0;
  const [pendingPhotoPreviews, setPendingPhotoPreviews] = useState<string[]>([]);
  const [videoPreviewUri, setVideoPreviewUri] = useState<string | null>(null);
  const [showScanner, setShowScanner] = useState(false);

  const setStep = (nextStep: PackagingWizardStep) => {
    patchDraft(draftKey, { step: nextStep });
  };

  const setBundles = (nextBundles: number) => {
    patchDraft(draftKey, { bundles: Math.max(0, nextBundles) });
  };

  const setAllScanned = () => {
    const allSeqs = Array.from({ length: totalGarments }, (_, i) => i + 1);
    patchDraft(draftKey, { scannedSeqs: allSeqs });
  };

  const captureMedia = async (isVideo: boolean) => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Denied', 'Camera access is required for quality verification.');
      return;
    }

    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: isVideo ? ['videos'] : ['images'],
      quality: 0.45,
      ...(isVideo
        ? {
            videoMaxDuration: 15,
            videoQuality: ImagePicker.UIImagePickerControllerQualityType?.Medium,
          }
        : {}),
    });

    if (!result.canceled && result.assets && result.assets.length > 0) {
      const uri = result.assets[0].uri;
      // Preview local file:// URI immediately without waiting for network upload
      if (isMountedRef.current) {
        if (isVideo) {
          setVideoPreviewUri(uri);
        } else {
          setPendingPhotoPreviews(prev => [...prev, uri]);
        }
        setUploadingCount(c => c + 1);
      }

      try {
        const downloadUrl = await uploadMediaToStorage(uri, `packaging_proofs/${orderId}`, isVideo);
        // Always persist uploaded remote URL even if component unmounted mid-upload
        if (isVideo) {
          setDraftVideoUrl(draftKey, downloadUrl);
          if (isMountedRef.current) setVideoPreviewUri(null);
        } else {
          addPhoto(draftKey, downloadUrl);
          if (isMountedRef.current) {
            setPendingPhotoPreviews(prev => prev.filter(p => p !== uri));
          }
        }
      } catch {
        if (isMountedRef.current) {
          if (isVideo) {
            setVideoPreviewUri(null);
          } else {
            setPendingPhotoPreviews(prev => prev.filter(p => p !== uri));
          }
          Alert.alert('Upload Failed', 'Failed to upload media to server.');
        }
      } finally {
        if (isMountedRef.current) {
          setUploadingCount(c => Math.max(0, c - 1));
        }
      }
    }
  };

  const handleScan = (data: string) => {
    const currentSeqs = sanitizePackagingDraft(
      usePackagingDraftStore.getState().drafts[draftKey],
      totalGarments
    ).scannedSeqs;
    const prev = new Set(currentSeqs);
    let seq: number | null = null;

    // If it's a real tag with a colon
    if (typeof data === 'string' && data.includes(':')) {
      const parts = data.split(':');
      const parsedSeq = parseInt(parts[2], 10);
      if (!isNaN(parsedSeq) && parsedSeq >= 1 && parsedSeq <= totalGarments) {
        if (!prev.has(parsedSeq)) {
          seq = parsedSeq;
        }
      }
    }

    // If no valid sequence found in QR, or if this tag/dummy QR was already scanned,
    // pick the next un-scanned sequence number so keeping camera placed on dummy QR
    // advances smoothly without freezing!
    if (seq === null) {
      const nextSeq = Array.from({ length: totalGarments }).findIndex((_, i) => !prev.has(i + 1)) + 1;
      if (nextSeq > 0) {
        seq = nextSeq;
      } else {
        // All already scanned!
        setShowScanner(false);
        return;
      }
    }

    const updatedSeqs = addScannedSeq(currentSeqs, seq, totalGarments);
    patchDraft(draftKey, { scannedSeqs: updatedSeqs });

    if (updatedSeqs.length >= totalGarments) {
      setTimeout(() => {
        if (isMountedRef.current) setShowScanner(false);
      }, 400);
    }
  };

  const renderEvidenceStep = () => {
    const canProceed = photos.length > 0 && Boolean(videoUrl);
    const displayPhotos = [...photos, ...pendingPhotoPreviews];

    return (
      <View>
        <Text className="text-gray-500 text-sm mb-4">Step 2: Capture photos and a short video (max 15s) to verify ironing and packaging quality.</Text>

        <View className="flex-row gap-3 mb-4">
          {[0, 1].map((idx) => {
            const displayUri = displayPhotos[idx];
            return (
              <TouchableOpacity
                key={idx}
                onPress={() => !displayUri ? captureMedia(false) : null}
                disabled={Boolean(displayUri)}
                className={`flex-1 h-24 rounded-xl items-center justify-center overflow-hidden border-2 ${displayUri ? 'border-green-500' : 'border-dashed border-blue-300 bg-blue-50'}`}
              >
                {displayUri ? (
                  <Image source={{ uri: displayUri }} className="w-full h-full" resizeMode="cover" />
                ) : (
                  <View className="items-center">
                    <Camera color="#3b82f6" size={24} className="mb-1" />
                    <Text className="text-blue-600 text-xs">Photo {idx + 1}</Text>
                  </View>
                )}
              </TouchableOpacity>
            );
          })}
        </View>

        <TouchableOpacity
          onPress={() => !videoPreviewUri && !videoUrl ? captureMedia(true) : null}
          disabled={Boolean(videoPreviewUri || videoUrl)}
          className={`h-16 rounded-xl flex-row items-center justify-center gap-2 mb-6 border-2 ${videoUrl ? 'border-green-500 bg-green-50' : videoPreviewUri ? 'border-amber-400 bg-amber-50' : 'border-dashed border-blue-300 bg-blue-50'}`}
        >
          {videoUrl ? <CheckCircle2 color="#22c55e" size={20} /> : videoPreviewUri ? <ActivityIndicator size="small" color="#d97706" /> : <Video color="#3b82f6" size={20} />}
          <Text className={`font-medium ${videoUrl ? 'text-green-600' : videoPreviewUri ? 'text-amber-700' : 'text-blue-600'}`}>
            {videoUrl ? 'Video Uploaded Successfully' : videoPreviewUri ? 'Uploading Video…' : 'Record Short Video (max 15s)'}
          </Text>
        </TouchableOpacity>

        {uploading && <ActivityIndicator size="small" color="#3b82f6" className="mb-4" />}

        <TouchableOpacity
          onPress={() => setStep('finalize')}
          disabled={!canProceed || uploading}
          className={`h-14 rounded-xl flex-row items-center justify-center ${canProceed && !uploading ? 'bg-blue-600' : 'bg-gray-200'}`}
        >
          <Text className={`font-bold text-lg ${canProceed && !uploading ? 'text-white' : 'text-gray-400'}`}>Next: Finalize Count</Text>
          <ChevronRight color={canProceed && !uploading ? 'white' : '#9ca3af'} size={20} className="ml-2" />
        </TouchableOpacity>
      </View>
    );
  };

  const renderScanStep = () => {
    const allScanned = scanned.size >= totalGarments;
    return (
      <View>
        <Text className="text-gray-500 text-sm mb-4">Step 1: Scan and untag every garment before packaging.</Text>

        <View className="flex-row items-center justify-between bg-blue-50 p-4 rounded-xl mb-4 border border-blue-100">
          <View>
            <Text className="text-blue-800 font-bold text-2xl">{scanned.size} / {totalGarments}</Text>
            <Text className="text-blue-600 text-xs uppercase tracking-wider">Garments Scanned</Text>
          </View>

          <View className="flex-row items-center gap-2">
            {!allScanned && (
              <TouchableOpacity
                onPress={setAllScanned}
                className="px-3 py-2 rounded-xl bg-blue-100 border border-blue-200 active:bg-blue-200"
              >
                <Text className="text-blue-700 font-bold text-xs">⚡ Verify All</Text>
              </TouchableOpacity>
            )}
            {!allScanned ? (
              <TouchableOpacity
                onPress={() => setShowScanner(true)}
                className="w-12 h-12 rounded-full bg-blue-500 items-center justify-center shadow-sm"
              >
                <ScanLine color="white" size={24} />
              </TouchableOpacity>
            ) : (
              <View className="w-12 h-12 rounded-full bg-green-500 items-center justify-center">
                <CheckCircle2 color="white" size={24} />
              </View>
            )}
          </View>
        </View>

        <View className="flex-row flex-wrap gap-2 mb-6">
          {Array.from({ length: totalGarments }).map((_, i) => {
            const seq = i + 1;
            const isScanned = scanned.has(seq);
            return (
              <TouchableOpacity
                key={i}
                onPress={() => {
                  const nextSeqs = toggleScannedSeq(draft.scannedSeqs, seq, totalGarments);
                  patchDraft(draftKey, { scannedSeqs: nextSeqs });
                }}
                className={`w-10 h-10 rounded-lg items-center justify-center border-2 active:opacity-75 ${isScanned ? 'bg-green-100 border-green-500' : 'bg-gray-50 border-gray-200'}`}
              >
                <Text className={`font-bold ${isScanned ? 'text-green-700' : 'text-gray-400'}`}>{seq}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <TouchableOpacity
          onPress={() => setStep('evidence')}
          disabled={!allScanned}
          className={`h-14 rounded-xl flex-row items-center justify-center ${allScanned ? 'bg-blue-600' : 'bg-gray-200'}`}
        >
          <Text className={`font-bold text-lg ${allScanned ? 'text-white' : 'text-gray-400'}`}>Next: Quality Evidence</Text>
          <ChevronRight color={allScanned ? 'white' : '#9ca3af'} size={20} className="ml-2" />
        </TouchableOpacity>
      </View>
    );
  };

  const renderFinalizeStep = () => {
    const canComplete = bundles > 0;
    return (
      <View>
        <Text className="text-gray-500 text-sm mb-4">Step 3: Enter the final number of bundles or hangers for delivery.</Text>

        <View className="flex-row items-center justify-between bg-gray-50 p-4 rounded-xl mb-6 border border-gray-200">
          <View className="flex-row items-center gap-2">
            <Package color="#64748B" size={20} />
            <Text className="text-gray-700 font-medium">Total Bundles</Text>
          </View>
          <View className="flex-row items-center gap-4">
            <TouchableOpacity
              onPress={() => setBundles(Math.max(0, bundles - 1))}
              className="w-10 h-10 rounded-full bg-white border border-gray-300 items-center justify-center"
            >
              <Text className="text-xl font-medium text-gray-600">-</Text>
            </TouchableOpacity>
            <Text className="text-2xl font-bold w-8 text-center text-gray-900">{bundles}</Text>
            <TouchableOpacity
              onPress={() => setBundles(bundles + 1)}
              className="w-10 h-10 rounded-full bg-blue-500 items-center justify-center shadow-sm"
            >
              <Text className="text-xl font-medium text-white">+</Text>
            </TouchableOpacity>
          </View>
        </View>

        <TouchableOpacity
          onPress={() => {
            // Pass bundles directly into completePackaging (1 callable instead of 2 sequential callables!)
            onComplete({ photos, videoUrl, bundles });
          }}
          disabled={!canComplete || uploading}
          className={`h-14 rounded-xl flex-row items-center justify-center ${canComplete && !uploading ? 'bg-green-600' : 'bg-gray-200'}`}
        >
          {uploading ? <ActivityIndicator color="#fff" /> : <CheckCircle2 color="white" size={20} className="mr-2" />}
          <Text className={`font-bold text-lg ${canComplete && !uploading ? 'text-white' : 'text-gray-400'}`}>Complete Packaging</Text>
        </TouchableOpacity>
      </View>
    );
  };

  const renderPrintStep = () => {
    return renderFinalizeStep();
  };

  return (
    <View className="bg-white p-4 rounded-xl shadow-sm border border-gray-100 mb-4 min-h-[400px]">
      {showScanner && (
        <QRScanner
          visible={showScanner}
          actionType="Packaging Untagging"
          onScan={handleScan}
          onClose={() => setShowScanner(false)}
          continuous={true}
          progressText={`${scanned.size} / ${totalGarments} Garments Untagged`}
          currentCount={scanned.size}
          totalCount={totalGarments}
          onManualScanNext={() => handleScan('DUMMY')}
          onBypassAll={() => {
            setAllScanned();
            setShowScanner(false);
          }}
        />
      )}
      <View className="flex-row items-center justify-between mb-4 border-b border-gray-100 pb-3">
        <View className="flex-row items-center gap-2">
          <Text className="text-gray-900 font-bold text-lg">Packaging Verification</Text>
          {resumedRef.current && (
            <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
              <Text className="text-emerald-700 text-[10px] font-bold">Saved</Text>
            </View>
          )}
        </View>
        <Text className="text-sm font-bold text-blue-600 uppercase">Step {step === 'scan' ? 1 : step === 'evidence' ? 2 : 3} of 3</Text>
      </View>

      {step === 'scan' && renderScanStep()}
      {step === 'evidence' && renderEvidenceStep()}
      {step === 'finalize' && renderFinalizeStep()}
      {step === 'print' && renderPrintStep()}
    </View>
  );
};
