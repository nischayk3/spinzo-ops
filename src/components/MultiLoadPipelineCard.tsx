import React from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { Check, Layers, AlertTriangle, Camera } from 'lucide-react-native';
import { LoadPipelineSection } from '../utils/multiLoad';
import { formatLateSyncBadge } from '../utils/machineSync';
import { WorkflowSteps } from './WorkflowSteps';

interface MultiLoadPipelineCardProps {
  pipelines: LoadPipelineSection[];
  selectedProcessId?: string | null;
  onSelectLoad?: (processId: string) => void;
  onViewSyncPhoto?: (url: string) => void;
}

function formatStageTimestamp(ts: unknown): string {
  if (!ts) return '';
  const anyTs = ts as any;
  const ms =
    typeof anyTs?.toMillis === 'function'
      ? anyTs.toMillis()
      : typeof anyTs?.seconds === 'number'
        ? anyTs.seconds * 1000
        : typeof anyTs?._seconds === 'number'
          ? anyTs._seconds * 1000
          : typeof ts === 'number'
            ? ts
            : 0;
  if (!ms) return '';
  return new Date(ms).toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const MultiLoadPipelineCard = React.memo(function MultiLoadPipelineCard({
  pipelines,
  selectedProcessId,
  onSelectLoad,
  onViewSyncPhoto,
}: MultiLoadPipelineCardProps) {
  if (!pipelines || pipelines.length <= 1) return null;

  return (
    <View className="bg-white rounded-xl p-5 shadow-sm border border-gray-100 mt-1 mb-4">
      <View className="flex-row items-center justify-between mb-4">
        <View className="flex-row items-center gap-2">
          <Layers size={18} color="#994bff" />
          <Text className="text-gray-900 font-bold text-base">Split Loads Pipeline</Text>
        </View>
        <View className="bg-indigo-50 border border-indigo-200 px-2.5 py-0.5 rounded-full">
          <Text className="text-indigo-700 text-[11px] font-bold">
            {pipelines.length} Loads
          </Text>
        </View>
      </View>

      <View className="gap-4">
        {pipelines.map((load) => {
          const isSelected = Boolean(selectedProcessId && load.processId === selectedProcessId);
          return (
            <View
              key={load.processId}
              className={`rounded-xl p-3.5 border ${
                isSelected
                  ? 'bg-purple-50/40 border-purple-300'
                  : 'bg-gray-50/80 border-gray-200/80'
              }`}
            >
              {/* Load Header */}
              <TouchableOpacity
                activeOpacity={onSelectLoad ? 0.75 : 1}
                disabled={!onSelectLoad}
                onPress={() => onSelectLoad?.(load.processId)}
                className="pb-2.5 mb-3 border-b border-gray-200/80"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="flex-row items-center flex-wrap gap-1.5 flex-1">
                    <View className="bg-indigo-100 border border-indigo-200 px-2 py-0.5 rounded-md">
                      <Text className="text-indigo-800 font-extrabold text-[11px]">
                        {load.loadTag}
                      </Text>
                    </View>
                    {load.serviceLabel ? (
                      <Text className="text-gray-900 font-bold text-xs" numberOfLines={1}>
                        {load.serviceLabel}
                      </Text>
                    ) : null}
                    {load.tokenNumber ? (
                      <View className="bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                        <Text className="text-amber-800 font-bold text-[10px]">T-{load.tokenNumber}</Text>
                      </View>
                    ) : null}
                  </View>

                  <View
                    className={`px-2 py-0.5 rounded-full border shrink-0 ${
                      load.isDone
                        ? 'bg-green-50 border-green-200'
                        : 'bg-purple-50 border-purple-200'
                    }`}
                  >
                    <Text
                      className={`text-[11px] font-bold ${
                        load.isDone ? 'text-green-700' : 'text-purple-700'
                      }`}
                    >
                      {load.currentStepLabel}
                    </Text>
                  </View>
                </View>

                <View className="flex-row items-center justify-between mt-1">
                  <WorkflowSteps steps={load.steps} currentIndex={load.currentIndex} />
                  {load.currentAssigneeName && !load.isDone ? (
                    <Text className="text-gray-500 text-[11px] font-semibold mt-2" numberOfLines={1}>
                      {load.currentAssigneeName}
                    </Text>
                  ) : null}
                </View>
              </TouchableOpacity>

              {/* Full Stage-by-Stage Pipeline for this Load */}
              <View>
                {load.stages.map((stg, idx, arr) => {
                  const isCompleted = stg.state === 'done';
                  const isActive = stg.state === 'active';
                  const dateStr = formatStageTimestamp(
                    stg.completedAt || stg.startedAt || stg.acceptedAt
                  );

                  return (
                    <View
                      key={`${load.processId}-${stg.step}-${idx}`}
                      className="flex-row mb-3 last:mb-0"
                    >
                      <View className="items-center mr-3">
                        <View
                          className={`w-4 h-4 rounded-full items-center justify-center ${
                            isCompleted
                              ? 'bg-green-500'
                              : isActive
                                ? 'bg-[#994bff]'
                                : 'bg-gray-200'
                          }`}
                        >
                          {isCompleted ? (
                            <Check size={10} color="#fff" />
                          ) : isActive ? (
                            <View className="w-1.5 h-1.5 rounded-full bg-white" />
                          ) : null}
                        </View>
                        {idx < arr.length - 1 && (
                          <View
                            className={`w-0.5 flex-1 my-1 ${
                              isCompleted ? 'bg-green-200' : 'bg-gray-200'
                            }`}
                          />
                        )}
                      </View>

                      <View className="flex-1 pb-0.5">
                        <View className="flex-row items-center justify-between flex-wrap gap-1">
                          <View className="flex-row items-center flex-wrap gap-1.5">
                            <Text
                              className={`text-sm ${
                                isCompleted || isActive
                                  ? 'text-gray-900 font-bold'
                                  : 'text-gray-400 font-medium'
                              }`}
                            >
                              {stg.label}
                            </Text>
                            {isActive && (
                              <View className="bg-purple-100 border border-purple-200 px-1.5 py-0.5 rounded-full">
                                <Text className="text-purple-700 text-[10px] font-extrabold uppercase">
                                  {stg.startedAt ? 'In Progress' : 'Current'}
                                </Text>
                              </View>
                            )}
                            {stg.machineName ? (
                              <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                                <Text className="text-purple-700 text-[10px] font-bold">
                                  {stg.machineName}
                                </Text>
                              </View>
                            ) : null}
                            {stg.lateStartSync ? (
                              <TouchableOpacity
                                activeOpacity={stg.lateStartSync.displayPhotoUrl && onViewSyncPhoto ? 0.75 : 1}
                                disabled={!stg.lateStartSync.displayPhotoUrl || !onViewSyncPhoto}
                                onPress={() => {
                                  if (stg.lateStartSync?.displayPhotoUrl && onViewSyncPhoto) {
                                    onViewSyncPhoto(stg.lateStartSync.displayPhotoUrl);
                                  }
                                }}
                                className="bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-full flex-row items-center gap-1"
                              >
                                <AlertTriangle size={10} color="#e11d48" />
                                <Text className="text-rose-700 text-[10px] font-bold">
                                  {formatLateSyncBadge(stg.lateStartSync)}
                                </Text>
                                {stg.lateStartSync.displayPhotoUrl ? (
                                  <Camera size={10} color="#e11d48" />
                                ) : null}
                              </TouchableOpacity>
                            ) : null}
                          </View>

                          <View className="flex-row items-center gap-1.5">
                            {typeof stg.acceptToCompleteMin === 'number' && (
                              <View className="bg-green-50 border border-green-200 px-2 py-0.5 rounded-full">
                                <Text className="text-green-700 text-[11px] font-bold">
                                  {stg.acceptToCompleteMin}m total
                                </Text>
                              </View>
                            )}
                            {typeof stg.startToCompleteMin === 'number' &&
                              stg.startToCompleteMin !== stg.acceptToCompleteMin && (
                                <View className="bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full">
                                  <Text className="text-blue-700 text-[11px] font-bold">
                                    {stg.startToCompleteMin}m run
                                  </Text>
                                </View>
                              )}
                          </View>
                        </View>

                        {(stg.assigneeName || dateStr || isActive) && (
                          <View className="flex-row items-center flex-wrap gap-1.5 mt-0.5">
                            {stg.assigneeName ? (
                              <Text className="text-gray-600 text-xs font-medium">
                                By {stg.assigneeName}
                              </Text>
                            ) : isActive ? (
                              <Text className="text-amber-600 text-xs font-medium">
                                Unassigned
                              </Text>
                            ) : null}
                            {(stg.assigneeName || isActive) && dateStr ? (
                              <Text className="text-gray-300 text-xs">·</Text>
                            ) : null}
                            {dateStr ? (
                              <Text className="text-gray-500 text-xs">{dateStr}</Text>
                            ) : null}
                          </View>
                        )}

                        {stg.step === 'getting_washed' &&
                          Boolean(stg.detergentAddedAt || stg.softenerAddedAt) && (
                            <View className="flex-row flex-wrap gap-2 mt-1.5">
                              {stg.detergentAddedAt ? (
                                <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                                  <Check size={10} color="#994bff" />
                                  <Text className="text-purple-700 text-[10px] font-bold">
                                    Detergent @ 3m
                                  </Text>
                                </View>
                              ) : null}
                              {stg.softenerAddedAt ? (
                                <View className="bg-purple-50 border border-purple-200 px-2 py-0.5 rounded flex-row items-center gap-1">
                                  <Check size={10} color="#994bff" />
                                  <Text className="text-purple-700 text-[10px] font-bold">
                                    Softener @ 21m
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                          )}
                      </View>
                    </View>
                  );
                })}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
});
