import React, { useMemo, useState, useEffect } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  X,
  WashingMachine,
  Shirt,
  Footprints,
  AlertTriangle,
  CheckCircle2,
  Layers,
  Tag,
  Zap,
  Clock,
} from 'lucide-react-native';
import { useOrderFeedStore } from '../../store/orderFeedStore';
import { useOpsProcessStore } from '../../store/opsProcessStore';
import { useResponsive } from '../../utils/useResponsive';
import type { FeedOrder } from '../../utils/orderFeed';
import { localISODate, dayStartMs, toIstDateKey } from '../../utils/operationsReport';
import {
  buildFloorWorkloadReport,
  WorkloadServiceKey,
  WorkloadUnit,
  WORKLOAD_SERVICE_LABELS,
} from '../../utils/floorWorkload';

type PresetKey = 'today' | 'yesterday' | '7d' | '14d' | '30d';
type DrillFilter = 'all' | 'not_washed' | 'pending_iron' | 'awaiting_tag' | 'shoes';

const fmtDate = (dateStr: string, todayStr: string) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayMid = new Date(ty, tm - 1, td);
  const diffDays = Math.round((todayMid.getTime() - dt.getTime()) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays === 2) return '2 days ago';
  return dt.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
};

const fmtShortDate = (dateStr: string, todayStr: string) => {
  if (dateStr === todayStr) return 'Today';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayMid = new Date(ty, tm - 1, td);
  const diffDays = Math.round((todayMid.getTime() - dt.getTime()) / 86400000);
  if (diffDays === 1) return 'Yesterday';
  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

const rangeDates = (start: string, end: string): string[] => {
  const dates: string[] = [];
  const s = new Date(dayStartMs(start));
  const e = new Date(dayStartMs(end));
  while (s <= e) {
    dates.push(localISODate(s));
    s.setDate(s.getDate() + 1);
  }
  return dates;
};

const STAGE_BADGE_STYLES: Record<string, { bg: string; border: string; text: string }> = {
  tagged_not_washed: { bg: 'bg-rose-50', border: 'border-rose-200', text: 'text-rose-700' },
  awaiting_tagging: { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-800' },
  in_washer: { bg: 'bg-blue-50', border: 'border-blue-200', text: 'text-blue-700' },
  drying: { bg: 'bg-sky-50', border: 'border-sky-200', text: 'text-sky-700' },
  ready_for_iron: { bg: 'bg-purple-50', border: 'border-purple-200', text: 'text-purple-800' },
  packaging: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-700' },
  shoe_in_progress: { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-700' },
  done: { bg: 'bg-gray-100', border: 'border-gray-200', text: 'text-gray-600' },
};

export interface FloorWorkloadSheetProps {
  onClose?: () => void;
  onOpenOrder?: (orderId: string, processId?: string) => void;
}

export function FloorWorkloadSheet({ onClose, onOpenOrder }: FloorWorkloadSheetProps) {
  const orders = useOrderFeedStore((s) => s.orders);
  const historicalOrders = useOrderFeedStore((s) => s.historicalOrders);
  const initOrders = useOrderFeedStore((s) => s.initialize);
  const fetchHistoricalOrdersByDateRange = useOrderFeedStore(
    (s) => s.fetchHistoricalOrdersByDateRange
  );
  const processes = useOpsProcessStore((s) => s.processes);
  const { maxContainerStyle, isDesktop } = useResponsive();

  const todayStr = useMemo(() => toIstDateKey(Date.now()) || localISODate(new Date()), []);
  const defaultStartStr = useMemo(() => {
    const d = new Date(dayStartMs(todayStr));
    d.setDate(d.getDate() - 6);
    return localISODate(d);
  }, [todayStr]);

  // Default to Last 7 Days (weekly view) so daily + previous-day backlog is immediately visible
  const [startDate, setStartDate] = useState(defaultStartStr);
  const [endDate, setEndDate] = useState(todayStr);
  const [activePreset, setActivePreset] = useState<PresetKey | null>('7d');

  // Calendar picker state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [anchorDate, setAnchorDate] = useState<string | null>(null);
  const [pickerMonth, setPickerMonth] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d;
  });

  // Drill-down filter state
  const [drillScope, setDrillScope] = useState<'range' | 'all_floor'>('range');
  const [drillFilter, setDrillFilter] = useState<DrillFilter>('all');
  const [selectedService, setSelectedService] = useState<WorkloadServiceKey | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const [rangeHistoricalOrders, setRangeHistoricalOrders] = useState<FeedOrder[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  useEffect(() => {
    initOrders();
  }, [initOrders]);

  // Fetch completed/historical orders for the active date range (and today for the live snapshot)
  // so Today / Yesterday / 7d / 14d / 30d / custom range totals remain 100% accurate.
  useEffect(() => {
    let cancelled = false;
    const minDate = startDate < todayStr ? startDate : todayStr;
    const maxDate = endDate > todayStr ? endDate : todayStr;
    const rangeStartMs = dayStartMs(minDate);
    const rangeEndMs = dayStartMs(maxDate) + 86400000;

    setLoadingHistory(true);
    fetchHistoricalOrdersByDateRange(rangeStartMs, rangeEndMs)
      .then((fetched) => {
        if (!cancelled && Array.isArray(fetched)) {
          setRangeHistoricalOrders(fetched);
        }
      })
      .catch((err) => {
        console.warn('[FloorWorkloadSheet] historical range fetch failed:', err);
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });

    return () => {
      cancelled = true;
    };
  }, [startDate, endDate, todayStr, fetchHistoricalOrdersByDateRange]);

  const shiftMonth = (delta: number) => {
    setPickerMonth((prev) => {
      const d = new Date(prev);
      d.setMonth(d.getMonth() + delta);
      d.setDate(1);
      return d;
    });
  };

  const tapDay = (dateStr: string) => {
    if (!anchorDate) {
      setAnchorDate(dateStr);
      return;
    }
    if (dateStr < anchorDate) {
      setStartDate(dateStr);
      setEndDate(anchorDate);
    } else {
      setStartDate(anchorDate);
      setEndDate(dateStr);
    }
    setActivePreset(null);
    setAnchorDate(null);
    setSelectedDay(null);
    setDrillScope('range');
  };

  const applyPreset = (preset: PresetKey) => {
    const base = new Date(dayStartMs(todayStr));
    if (preset === 'today') {
      setStartDate(todayStr);
      setEndDate(todayStr);
    } else if (preset === 'yesterday') {
      const y = new Date(base);
      y.setDate(y.getDate() - 1);
      const yStr = localISODate(y);
      setStartDate(yStr);
      setEndDate(yStr);
    } else if (preset === '7d') {
      const s = new Date(base);
      s.setDate(s.getDate() - 6);
      setStartDate(localISODate(s));
      setEndDate(todayStr);
    } else if (preset === '14d') {
      const s = new Date(base);
      s.setDate(s.getDate() - 13);
      setStartDate(localISODate(s));
      setEndDate(todayStr);
    } else {
      const s = new Date(base);
      s.setDate(s.getDate() - 29);
      setStartDate(localISODate(s));
      setEndDate(todayStr);
    }
    setActivePreset(preset);
    setAnchorDate(null);
    setPickerOpen(false);
    setSelectedDay(null);
    setDrillScope('range');
  };

  const monthGrid = useMemo(() => {
    const year = pickerMonth.getFullYear();
    const month = pickerMonth.getMonth();
    const first = new Date(year, month, 1);
    const startPad = first.getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: (string | null)[] = Array(startPad).fill(null);
    for (let d = 1; d <= daysInMonth; d++) {
      const c = new Date(Date.UTC(year, month, d));
      cells.push(c.toISOString().split('T')[0]);
    }
    return cells;
  }, [pickerMonth]);

  const dates = useMemo(() => rangeDates(startDate, endDate), [startDate, endDate]);
  const rangeLabel =
    dates.length === 1
      ? fmtDate(startDate, todayStr)
      : `${fmtShortDate(startDate, todayStr)} — ${fmtShortDate(endDate, todayStr)} · ${dates.length}d`;

  // Merge live active orders with fetched historical orders (deduped by order.id, live wins)
  const mergedOrders = useMemo(() => {
    const byId = new Map<string, FeedOrder>();
    for (const o of historicalOrders) byId.set(o.id, o);
    for (const o of rangeHistoricalOrders) byId.set(o.id, o);
    for (const o of orders) byId.set(o.id, o);
    return Array.from(byId.values());
  }, [orders, historicalOrders, rangeHistoricalOrders]);

  const report = useMemo(
    () =>
      buildFloorWorkloadReport({
        orders: mergedOrders,
        processes,
        startDate,
        endDate,
        todayDateKey: todayStr,
        dates,
      }),
    [mergedOrders, processes, startDate, endDate, todayStr, dates]
  );

  const { snapshot, byService, byDay, rangeTotals } = report;

  const filteredPendingUnits = useMemo(() => {
    const base =
      drillScope === 'all_floor' ? report.allPendingUnits : report.rangePendingUnits;
    return base.filter((u) => {
      if (selectedDay && u.pickupDateKey !== selectedDay) return false;
      if (selectedService && u.serviceKey !== selectedService) return false;
      if (drillFilter === 'not_washed') return u.isTaggedNotWashed;
      if (drillFilter === 'pending_iron') return u.isIronPending;
      if (drillFilter === 'awaiting_tag') return u.awaitingTagging;
      if (drillFilter === 'shoes') return u.isShoePending;
      return true;
    });
  }, [report, drillScope, selectedDay, selectedService, drillFilter]);

  const selectSnapshotDrill = (filter: DrillFilter) => {
    setDrillScope('all_floor');
    setDrillFilter(filter);
    setSelectedDay(null);
    setSelectedService(null);
  };

  const renderUnitRow = (u: WorkloadUnit) => {
    const badge = STAGE_BADGE_STYLES[u.pendingStage] || STAGE_BADGE_STYLES.done;
    const countLabel = u.isShoe
      ? `${u.shoeCount} ${u.shoeCount === 1 ? 'pair' : 'pairs'}`
      : u.pieces > 0
      ? `${u.pieces} pcs`
      : u.awaitingTagging
      ? 'Untagged'
      : '—';

    return (
      <TouchableOpacity
        key={u.id}
        onPress={() => onOpenOrder?.(u.orderId, u.processId)}
        activeOpacity={0.75}
        className="flex-row items-center justify-between py-2.5 px-3 bg-gray-50 rounded-xl border border-gray-200/80 active:bg-purple-50"
      >
        <View className="flex-1 mr-2">
          <View className="flex-row items-center flex-wrap gap-1.5">
            {u.tokens.length > 0 ? (
              u.tokens.slice(0, 2).map((tok, i) => (
                <View key={i} className="bg-amber-50 border border-amber-300 px-1.5 py-0.5 rounded">
                  <Text className="text-amber-900 font-black text-[10px]">T-{tok}</Text>
                </View>
              ))
            ) : (
              <Text className="text-gray-900 font-extrabold text-xs">#{u.shortId}</Text>
            )}
            {u.tokens.length > 0 && (
              <Text className="text-gray-400 font-semibold text-[10px]">#{u.shortId}</Text>
            )}
            {u.isExpress && (
              <View className="bg-orange-100 border border-orange-300 px-1.5 py-0.5 rounded flex-row items-center">
                <Zap size={8} color="#c2410c" />
                <Text className="text-orange-800 font-black text-[8px] ml-0.5">EXPRESS</Text>
              </View>
            )}
            <View className={`px-1.5 py-0.5 rounded border ${badge.bg} ${badge.border}`}>
              <Text className={`font-extrabold text-[9px] ${badge.text}`}>{u.stageBadge}</Text>
            </View>
          </View>

          <View className="flex-row items-center gap-1.5 mt-1">
            <Text className="text-gray-800 font-bold text-xs" numberOfLines={1}>
              {u.serviceLabel}
            </Text>
            <Text className="text-gray-300 text-xs">·</Text>
            <Text className="text-gray-500 text-[11px]" numberOfLines={1}>
              {u.customerName}
            </Text>
            <Text className="text-gray-300 text-xs">·</Text>
            <Text className="text-gray-400 text-[10px] font-semibold">
              {fmtShortDate(u.pickupDateKey, todayStr)}
            </Text>
          </View>
        </View>

        <View className="flex-row items-center gap-1.5 shrink-0">
          <View className="bg-white border border-gray-200 px-2 py-1 rounded-lg">
            <Text className="text-gray-900 font-black text-[11px]">{countLabel}</Text>
          </View>
          <ChevronRight size={14} color="#94a3b8" />
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-gray-50">
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }} nestedScrollEnabled>
        <View style={maxContainerStyle}>
          {/* HEADER */}
          <View className="flex-row items-center justify-between mb-4">
            <View className="flex-row items-center">
              <View className="w-10 h-10 rounded-2xl bg-amber-100 items-center justify-center mr-3 border border-amber-200">
                <Layers size={20} color="#b45309" />
              </View>
              <View>
                <Text className="text-xl font-black text-gray-900">Floor Loads & Pending</Text>
                <View className="flex-row items-center gap-1.5">
                  <Text className="text-gray-500 text-xs">
                    Live workload · {snapshot.totalNotReadyLoads} load{snapshot.totalNotReadyLoads === 1 ? '' : 's'} active on floor
                  </Text>
                  {loadingHistory && <ActivityIndicator size="small" color="#b45309" />}
                </View>
              </View>
            </View>
            {onClose && (
              <TouchableOpacity
                onPress={onClose}
                className="w-9 h-9 rounded-full bg-white border border-gray-200 items-center justify-center"
              >
                <X size={16} color="#64748b" />
              </TouchableOpacity>
            )}
          </View>

          {/* SECTION 1: LIVE FLOOR SNAPSHOT (Matches Supervisor Notebook: Today's vs Pending) */}
          <View className="bg-white rounded-2xl p-4 mb-3 border border-gray-200">
            <View className="flex-row items-center justify-between mb-3">
              <View className="flex-row items-center gap-1.5">
                <Clock size={15} color="#994bff" />
                <Text className="text-gray-900 font-extrabold text-sm">Today's vs Pending Snapshot</Text>
              </View>
              <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                <Text className="text-emerald-700 font-extrabold text-[9px] uppercase">Live Floor</Text>
              </View>
            </View>

            {/* Table Column Headers */}
            <View className="flex-row items-center pb-2 border-b border-gray-200">
              <Text className="flex-[1.5] text-[10px] font-black text-gray-400 uppercase tracking-wider">
                Workload
              </Text>
              <Text className="flex-1 text-center text-[10px] font-black text-gray-400 uppercase tracking-wider">
                Today's
              </Text>
              <Text className="flex-[1.2] text-right text-[10px] font-black text-gray-400 uppercase tracking-wider">
                Pending
              </Text>
            </View>

            {/* Row 1: Machine Loads */}
            <TouchableOpacity
              onPress={() => selectSnapshotDrill('not_washed')}
              activeOpacity={0.75}
              className="flex-row items-center py-3 border-b border-gray-100"
            >
              <View className="flex-[1.5] pr-2">
                <View className="flex-row items-center gap-1.5">
                  <WashingMachine size={14} color="#2563eb" />
                  <Text className="text-gray-900 font-extrabold text-xs">Machine Loads</Text>
                </View>
                <Text className="text-gray-400 text-[10px] mt-0.5">
                  W&F · W&I · Blanket · Premium
                </Text>
              </View>

              <View className="flex-1 items-center">
                <Text className="text-lg font-black text-gray-900">
                  {snapshot.machineLoads.todayLoads}
                </Text>
                <Text className="text-[10px] text-gray-400 font-medium">
                  {snapshot.machineLoads.todayPieces > 0
                    ? `${snapshot.machineLoads.todayPieces} pcs`
                    : 'loads'}
                </Text>
              </View>

              <View className="flex-[1.2] items-end">
                <Text
                  className={`text-lg font-black ${
                    snapshot.machineLoads.pendingLoads > 0 ? 'text-rose-600' : 'text-emerald-600'
                  }`}
                >
                  {snapshot.machineLoads.pendingLoads}
                </Text>
                <View className="flex-row flex-wrap justify-end gap-1 mt-0.5">
                  {snapshot.machineLoads.taggedNotWashedLoads > 0 && (
                    <View className="bg-rose-50 border border-rose-200 px-1.5 py-0.2 rounded">
                      <Text className="text-rose-700 font-extrabold text-[9px]">
                        {snapshot.machineLoads.taggedNotWashedLoads} not washed
                      </Text>
                    </View>
                  )}
                  {snapshot.machineLoads.inWasherLoads > 0 && (
                    <View className="bg-blue-50 border border-blue-200 px-1.5 py-0.2 rounded">
                      <Text className="text-blue-700 font-bold text-[9px]">
                        {snapshot.machineLoads.inWasherLoads} washing
                      </Text>
                    </View>
                  )}
                  {snapshot.machineLoads.pendingOlderLoads > 0 && (
                    <Text className="text-rose-600 font-bold text-[9px]">
                      ({snapshot.machineLoads.pendingOlderLoads} older)
                    </Text>
                  )}
                </View>
              </View>
            </TouchableOpacity>

            {/* Row 2: No. of Ironing Cloth */}
            <TouchableOpacity
              onPress={() => selectSnapshotDrill('pending_iron')}
              activeOpacity={0.75}
              className="flex-row items-center py-3 border-b border-gray-100"
            >
              <View className="flex-[1.5] pr-2">
                <View className="flex-row items-center gap-1.5">
                  <Shirt size={14} color="#994bff" />
                  <Text className="text-gray-900 font-extrabold text-xs">No. of Ironing Cloth</Text>
                </View>
                <Text className="text-gray-400 text-[10px] mt-0.5">
                  W&I · Steam Iron · Premium
                </Text>
              </View>

              <View className="flex-1 items-center">
                <Text className="text-lg font-black text-gray-900">
                  {snapshot.ironingCloth.todayPieces}
                </Text>
                <Text className="text-[10px] text-gray-400 font-medium">
                  pcs · {snapshot.ironingCloth.todayLoads} {snapshot.ironingCloth.todayLoads === 1 ? 'load' : 'loads'}
                </Text>
              </View>

              <View className="flex-[1.2] items-end">
                <Text
                  className={`text-lg font-black ${
                    snapshot.ironingCloth.pendingPieces > 0 ? 'text-purple-700' : 'text-emerald-600'
                  }`}
                >
                  {snapshot.ironingCloth.pendingPieces}
                  <Text className="text-[11px] font-bold"> pcs</Text>
                </Text>
                <View className="flex-row flex-wrap justify-end gap-1 mt-0.5">
                  {snapshot.ironingCloth.readyForIronPieces > 0 && (
                    <View className="bg-purple-50 border border-purple-200 px-1.5 py-0.2 rounded">
                      <Text className="text-purple-800 font-extrabold text-[9px]">
                        {snapshot.ironingCloth.readyForIronPieces} ready
                      </Text>
                    </View>
                  )}
                  {snapshot.ironingCloth.upstreamIronPieces > 0 && (
                    <View className="bg-gray-100 border border-gray-200 px-1.5 py-0.2 rounded">
                      <Text className="text-gray-600 font-bold text-[9px]">
                        {snapshot.ironingCloth.upstreamIronPieces} in wash/dry
                      </Text>
                    </View>
                  )}
                  {snapshot.ironingCloth.pendingOlderPieces > 0 && (
                    <Text className="text-rose-600 font-bold text-[9px]">
                      ({snapshot.ironingCloth.pendingOlderPieces} older)
                    </Text>
                  )}
                </View>
              </View>
            </TouchableOpacity>

            {/* Row 3: No. of Shoes */}
            <TouchableOpacity
              onPress={() => selectSnapshotDrill('shoes')}
              activeOpacity={0.75}
              className="flex-row items-center pt-3 pb-1"
            >
              <View className="flex-[1.5] pr-2">
                <View className="flex-row items-center gap-1.5">
                  <Footprints size={14} color="#4f46e5" />
                  <Text className="text-gray-900 font-extrabold text-xs">No. of Shoes</Text>
                </View>
                <Text className="text-gray-400 text-[10px] mt-0.5">Shoe Clean</Text>
              </View>

              <View className="flex-1 items-center">
                <Text className="text-lg font-black text-gray-900">
                  {snapshot.shoes.todayShoes}
                </Text>
                <Text className="text-[10px] text-gray-400 font-medium">
                  {snapshot.shoes.todayOrders} {snapshot.shoes.todayOrders === 1 ? 'ord' : 'ords'}
                </Text>
              </View>

              <View className="flex-[1.2] items-end">
                <Text
                  className={`text-lg font-black ${
                    snapshot.shoes.pendingShoes > 0 ? 'text-indigo-700' : 'text-emerald-600'
                  }`}
                >
                  {snapshot.shoes.pendingShoes}
                </Text>
                {snapshot.shoes.pendingOlderShoes > 0 && (
                  <Text className="text-rose-600 font-bold text-[9px] mt-0.5">
                    ({snapshot.shoes.pendingOlderShoes} older)
                  </Text>
                )}
              </View>
            </TouchableOpacity>

            {/* Quick Attention Strips (Tagged · Not Washed & Awaiting Tagging) */}
            {(snapshot.machineLoads.taggedNotWashedLoads > 0 ||
              snapshot.totalAwaitingTaggingOrders > 0) && (
              <View className="flex-row flex-wrap gap-1.5 mt-3 pt-2.5 border-t border-gray-100">
                {snapshot.machineLoads.taggedNotWashedLoads > 0 && (
                  <TouchableOpacity
                    onPress={() => selectSnapshotDrill('not_washed')}
                    className="flex-row items-center gap-1 bg-rose-50 border border-rose-200 px-2.5 py-1.5 rounded-xl active:bg-rose-100"
                  >
                    <AlertTriangle size={12} color="#e11d48" />
                    <Text className="text-rose-800 font-extrabold text-[11px]">
                      {snapshot.machineLoads.taggedNotWashedLoads} load
                      {snapshot.machineLoads.taggedNotWashedLoads === 1 ? '' : 's'} tagged · not washed yet
                      {snapshot.machineLoads.taggedNotWashedPieces > 0
                        ? ` (${snapshot.machineLoads.taggedNotWashedPieces} pcs)`
                        : ''}
                    </Text>
                  </TouchableOpacity>
                )}
                {snapshot.totalAwaitingTaggingOrders > 0 && (
                  <TouchableOpacity
                    onPress={() => selectSnapshotDrill('awaiting_tag')}
                    className="flex-row items-center gap-1 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-xl active:bg-amber-100"
                  >
                    <Tag size={12} color="#b45309" />
                    <Text className="text-amber-900 font-extrabold text-[11px]">
                      {snapshot.totalAwaitingTaggingOrders} picked-up order
                      {snapshot.totalAwaitingTaggingOrders === 1 ? '' : 's'} awaiting tagging
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}
          </View>

          {/* SECTION 2: DATE RANGE SELECTOR */}
          <View className="bg-white rounded-2xl p-4 mb-3 border border-gray-200">
            <View className="flex-row items-center justify-between mb-3">
              <View className="flex-row items-center gap-2">
                <Calendar size={16} color="#994bff" />
                <Text className="text-gray-900 font-bold text-sm">Pickup / Received Range</Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  setPickerOpen((v) => !v);
                  setAnchorDate(null);
                }}
                className="flex-row items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-50 border border-purple-200 active:bg-purple-100"
              >
                <Text className="text-[#994bff] font-bold text-xs">{rangeLabel}</Text>
                <ChevronRight
                  size={13}
                  color="#994bff"
                  style={{ transform: [{ rotate: pickerOpen ? '90deg' : '0deg' }] }}
                />
              </TouchableOpacity>
            </View>

            <View className="flex-row flex-wrap gap-1.5 mb-1">
              {(
                [
                  ['today', 'Today'],
                  ['yesterday', 'Yesterday'],
                  ['7d', 'Last 7 days'],
                  ['14d', 'Last 14 days'],
                  ['30d', 'Last 30 days'],
                ] as const
              ).map(([key, label]) => {
                const isSelected = activePreset === key;
                return (
                  <TouchableOpacity
                    key={key}
                    onPress={() => applyPreset(key)}
                    className={`px-3 py-1.5 rounded-full border ${
                      isSelected
                        ? 'bg-[#994bff] border-[#994bff]'
                        : 'bg-gray-50 border-gray-200 active:bg-gray-100'
                    }`}
                  >
                    <Text
                      className={`text-xs font-bold ${
                        isSelected ? 'text-white' : 'text-gray-600'
                      }`}
                    >
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {pickerOpen && (
              <View className="border-t border-gray-100 pt-3 mt-2">
                <View className="flex-row items-center justify-between mb-3">
                  <TouchableOpacity
                    onPress={() => shiftMonth(-1)}
                    className="p-2 rounded-lg bg-gray-100 active:bg-gray-200"
                  >
                    <ChevronLeft size={16} color="#334155" />
                  </TouchableOpacity>
                  <Text className="text-sm font-black text-gray-900">
                    {pickerMonth.toLocaleDateString('en-IN', {
                      month: 'long',
                      year: 'numeric',
                    })}
                  </Text>
                  <TouchableOpacity
                    onPress={() => shiftMonth(1)}
                    disabled={
                      pickerMonth >=
                      new Date(new Date().getFullYear(), new Date().getMonth(), 1)
                    }
                    className={`p-2 rounded-lg bg-gray-100 active:bg-gray-200 ${
                      pickerMonth >=
                      new Date(new Date().getFullYear(), new Date().getMonth(), 1)
                        ? 'opacity-30'
                        : ''
                    }`}
                  >
                    <ChevronRight size={16} color="#334155" />
                  </TouchableOpacity>
                </View>

                <View className="flex-row mb-1">
                  {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
                    <Text
                      key={i}
                      className="flex-1 text-center text-[10px] font-black text-gray-400"
                    >
                      {d}
                    </Text>
                  ))}
                </View>

                <View className="flex-row flex-wrap">
                  {monthGrid.map((dateStr, i) => {
                    if (!dateStr)
                      return (
                        <View key={`pad-${i}`} style={{ width: `${100 / 7}%`, height: 36 }} />
                      );
                    const isStart = dateStr === startDate;
                    const isEnd = dateStr === endDate;
                    const inRange = dateStr > startDate && dateStr < endDate;
                    const isFuture = dateStr > todayStr;
                    return (
                      <TouchableOpacity
                        key={dateStr}
                        disabled={isFuture}
                        onPress={() => tapDay(dateStr)}
                        style={{ width: `${100 / 7}%`, height: 36 }}
                        className="items-center justify-center"
                      >
                        <View
                          className={`w-8 h-8 rounded-full items-center justify-center ${
                            isStart || isEnd
                              ? 'bg-[#994bff]'
                              : inRange
                              ? 'bg-purple-100'
                              : ''
                          } ${dateStr === anchorDate ? 'bg-purple-200' : ''}`}
                        >
                          <Text
                            className={`text-xs font-bold ${
                              isStart || isEnd
                                ? 'text-white'
                                : isFuture
                                ? 'text-gray-300'
                                : inRange
                                ? 'text-purple-800'
                                : 'text-gray-700'
                            }`}
                          >
                            {Number(dateStr.split('-')[2])}
                          </Text>
                        </View>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <Text className="text-gray-400 text-[11px] mt-2 text-center">
                  {anchorDate ? 'Tap an end date' : 'Tap a start date, then an end date'}
                </Text>
              </View>
            )}
          </View>

          {/* SECTION 3: SERVICE BREAKDOWN (Selected Range) */}
          <View className="bg-white rounded-2xl p-4 mb-3 border border-gray-200">
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-gray-900 font-extrabold text-sm">By Service</Text>
              <Text className="text-gray-400 text-xs font-semibold">
                {rangeTotals.totalOrders} orders · {rangeTotals.notReadyLoads} not ready
              </Text>
            </View>

            {byService.length === 0 ? (
              <View className="py-5 items-center bg-gray-50 rounded-xl border border-dashed border-gray-200">
                <Text className="text-gray-400 text-xs font-semibold">
                  No store-received orders in this date range
                </Text>
              </View>
            ) : (
              <View>
                <View className="flex-row pb-2 border-b border-gray-200">
                  <Text className="flex-[1.4] text-[10px] font-black text-gray-400 uppercase">
                    Service
                  </Text>
                  <Text className="flex-1 text-center text-[10px] font-black text-gray-400 uppercase">
                    Total
                  </Text>
                  <Text className="flex-1 text-center text-[10px] font-black text-gray-400 uppercase">
                    Not Washed
                  </Text>
                  <Text className="flex-1 text-center text-[10px] font-black text-gray-400 uppercase">
                    Iron Pend.
                  </Text>
                  <Text className="flex-1 text-right text-[10px] font-black text-gray-400 uppercase">
                    Not Ready
                  </Text>
                </View>

                {byService.map((row) => {
                  const isSelected = selectedService === row.serviceKey;
                  const isShoe = row.serviceKey === 'shoe_clean';
                  return (
                    <TouchableOpacity
                      key={row.serviceKey}
                      onPress={() => {
                        setDrillScope('range');
                        setSelectedService((prev) =>
                          prev === row.serviceKey ? null : row.serviceKey
                        );
                        setDrillFilter('all');
                      }}
                      activeOpacity={0.75}
                      className={`flex-row items-center py-2.5 border-b border-gray-100 rounded-lg px-1 -mx-1 ${
                        isSelected ? 'bg-purple-50' : ''
                      }`}
                    >
                      <View className="flex-[1.4] pr-1">
                        <Text
                          className={`text-xs font-extrabold ${
                            isSelected ? 'text-purple-800' : 'text-gray-900'
                          }`}
                          numberOfLines={1}
                        >
                          {row.label}
                        </Text>
                        {row.awaitingTagLoads > 0 && (
                          <Text className="text-[9px] text-amber-700 font-bold">
                            +{row.awaitingTagLoads} untagged
                          </Text>
                        )}
                      </View>

                      <View className="flex-1 items-center">
                        <Text className="text-xs font-extrabold text-gray-800">
                          {isShoe ? `${row.totalShoes} pr` : `${row.totalLoads}L`}
                        </Text>
                        {!isShoe && row.totalPieces > 0 && (
                          <Text className="text-[10px] text-gray-400">{row.totalPieces} pcs</Text>
                        )}
                      </View>

                      <View className="flex-1 items-center">
                        {row.taggedNotWashedLoads > 0 ? (
                          <View className="bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded">
                            <Text className="text-rose-700 font-black text-[10px]">
                              {row.taggedNotWashedLoads}L
                            </Text>
                          </View>
                        ) : (
                          <Text className="text-xs text-gray-300 font-bold">—</Text>
                        )}
                      </View>

                      <View className="flex-1 items-center">
                        {row.pendingIronPieces > 0 ? (
                          <Text className="text-xs font-black text-purple-700">
                            {row.pendingIronPieces} pcs
                          </Text>
                        ) : (
                          <Text className="text-xs text-gray-300 font-bold">—</Text>
                        )}
                      </View>

                      <View className="flex-1 items-end">
                        {row.notReadyLoads > 0 ? (
                          <>
                            <Text className="text-xs font-black text-amber-800">
                              {isShoe ? `${row.notReadyShoes} pr` : `${row.notReadyLoads}L`}
                            </Text>
                            {!isShoe && row.notReadyPieces > 0 && (
                              <Text className="text-[10px] text-gray-500">
                                {row.notReadyPieces} pcs
                              </Text>
                            )}
                          </>
                        ) : (
                          <CheckCircle2 size={14} color="#10b981" />
                        )}
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}
          </View>

          {/* SECTION 4: DAY-BY-DAY PENDING & LOAD LEDGER */}
          <View className="bg-white rounded-2xl p-4 mb-3 border border-gray-200">
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-gray-900 font-extrabold text-sm">Day-by-Day Backlog</Text>
              <Text className="text-gray-400 text-[11px] font-semibold">Tap a day to inspect</Text>
            </View>

            <View className="gap-2">
              {byDay.map((d) => {
                const isSelected = selectedDay === d.dateKey;
                const hasPending = d.notReadyLoads > 0;
                const isEmptyDay = d.totalOrders === 0;
                if (isEmptyDay && dates.length > 7) return null;

                return (
                  <TouchableOpacity
                    key={d.dateKey}
                    onPress={() => {
                      setDrillScope('range');
                      setSelectedDay((prev) => (prev === d.dateKey ? null : d.dateKey));
                    }}
                    activeOpacity={0.75}
                    className={`rounded-xl p-3 border ${
                      isSelected
                        ? 'bg-purple-50 border-purple-300'
                        : hasPending && d.dateKey < todayStr
                        ? 'bg-rose-50/40 border-rose-200/80'
                        : 'bg-gray-50 border-gray-200/80'
                    }`}
                  >
                    <View className="flex-row items-center justify-between mb-1.5">
                      <View className="flex-row items-center gap-2">
                        <Text className="text-gray-900 font-black text-xs">
                          {fmtDate(d.dateKey, todayStr)}
                        </Text>
                        <Text className="text-gray-400 text-[10px] font-semibold">
                          {d.totalOrders} {d.totalOrders === 1 ? 'order' : 'orders'}
                        </Text>
                      </View>
                      {hasPending ? (
                        <View className="bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full">
                          <Text className="text-amber-900 font-black text-[10px]">
                            {d.notReadyLoads} not ready
                            {d.notReadyPieces > 0 ? ` · ${d.notReadyPieces} pcs` : ''}
                          </Text>
                        </View>
                      ) : d.totalOrders > 0 ? (
                        <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex-row items-center gap-1">
                          <CheckCircle2 size={10} color="#059669" />
                          <Text className="text-emerald-700 font-extrabold text-[10px]">All Ready</Text>
                        </View>
                      ) : (
                        <Text className="text-gray-300 text-[10px] font-bold">No pickups</Text>
                      )}
                    </View>

                    {d.totalOrders > 0 && (
                      <View className={`gap-1.5 ${isDesktop ? 'flex-row' : 'flex-row flex-wrap'}`}>
                        {/* Machine Loads chip */}
                        <View className="flex-1 min-w-[95px] bg-white rounded-lg px-2 py-1.5 border border-gray-200/70">
                          <Text className="text-[9px] font-bold text-gray-400 uppercase">
                            Machine Loads
                          </Text>
                          <View className="flex-row items-baseline gap-1 mt-0.5">
                            <Text
                              className={`text-xs font-black ${
                                d.machinePendingLoads > 0 ? 'text-rose-600' : 'text-gray-800'
                              }`}
                            >
                              {d.machinePendingLoads} pend
                            </Text>
                            <Text className="text-[10px] text-gray-400">
                              / {d.machineTotalLoads}
                            </Text>
                          </View>
                          {d.machineTaggedNotWashedLoads > 0 && (
                            <Text className="text-[9px] font-extrabold text-rose-600">
                              {d.machineTaggedNotWashedLoads} unwashed
                            </Text>
                          )}
                        </View>

                        {/* Ironing Cloth chip */}
                        <View className="flex-1 min-w-[95px] bg-white rounded-lg px-2 py-1.5 border border-gray-200/70">
                          <Text className="text-[9px] font-bold text-gray-400 uppercase">
                            Ironing Cloth
                          </Text>
                          <View className="flex-row items-baseline gap-1 mt-0.5">
                            <Text
                              className={`text-xs font-black ${
                                d.ironingPendingPieces > 0 ? 'text-purple-700' : 'text-gray-800'
                              }`}
                            >
                              {d.ironingPendingPieces} pcs
                            </Text>
                            <Text className="text-[10px] text-gray-400">
                              / {d.ironingTotalPieces}
                            </Text>
                          </View>
                          {d.ironingReadyNowPieces > 0 && (
                            <Text className="text-[9px] font-bold text-purple-600">
                              {d.ironingReadyNowPieces} ready now
                            </Text>
                          )}
                        </View>

                        {/* Shoes chip */}
                        <View className="flex-1 min-w-[75px] bg-white rounded-lg px-2 py-1.5 border border-gray-200/70">
                          <Text className="text-[9px] font-bold text-gray-400 uppercase">Shoes</Text>
                          <View className="flex-row items-baseline gap-1 mt-0.5">
                            <Text
                              className={`text-xs font-black ${
                                d.shoesPending > 0 ? 'text-indigo-700' : 'text-gray-800'
                              }`}
                            >
                              {d.shoesPending} pend
                            </Text>
                            <Text className="text-[10px] text-gray-400">/ {d.shoesTotal}</Text>
                          </View>
                        </View>
                      </View>
                    )}
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>

          {/* SECTION 5: ACTIONABLE PENDING ORDERS DRILL-DOWN */}
          <View className="bg-white rounded-2xl p-4 border border-gray-200">
            <View className="flex-row items-center justify-between mb-2.5 flex-wrap gap-1.5">
              <View>
                <Text className="text-gray-900 font-extrabold text-sm">
                  Pending Queue ({filteredPendingUnits.length})
                </Text>
                <Text className="text-gray-400 text-[10px] font-medium">
                  {drillScope === 'all_floor' ? 'All active floor backlog' : `Picked up in ${rangeLabel}`}
                  {selectedDay ? ` · ${fmtDate(selectedDay, todayStr)}` : ''}
                  {selectedService ? ` · ${WORKLOAD_SERVICE_LABELS[selectedService]}` : ''}
                </Text>
              </View>
              {(selectedDay || selectedService || drillFilter !== 'all' || drillScope === 'all_floor') && (
                <TouchableOpacity
                  onPress={() => {
                    setDrillScope('range');
                    setDrillFilter('all');
                    setSelectedDay(null);
                    setSelectedService(null);
                  }}
                  className="bg-gray-100 px-2.5 py-1 rounded-full"
                >
                  <Text className="text-gray-600 font-bold text-[10px]">Reset Filters</Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Quick filter pills */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} className="mb-3">
              <View className="flex-row gap-1.5">
                {(
                  [
                    ['all', 'All Not Ready'],
                    ['not_washed', 'Tagged · Not Washed'],
                    ['pending_iron', 'Pending Ironing'],
                    ['awaiting_tag', 'Awaiting Tagging'],
                    ['shoes', 'Shoes'],
                  ] as const
                ).map(([key, label]) => {
                  const active = drillFilter === key;
                  return (
                    <TouchableOpacity
                      key={key}
                      onPress={() => setDrillFilter(key)}
                      className={`px-2.5 py-1 rounded-full border ${
                        active
                          ? 'bg-[#994bff] border-[#994bff]'
                          : 'bg-gray-50 border-gray-200'
                      }`}
                    >
                      <Text
                        className={`text-[11px] font-bold ${
                          active ? 'text-white' : 'text-gray-600'
                        }`}
                      >
                        {label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </ScrollView>

            {filteredPendingUnits.length === 0 ? (
              <View className="py-6 items-center bg-emerald-50/40 rounded-xl border border-emerald-200/60">
                <CheckCircle2 size={24} color="#10b981" />
                <Text className="text-emerald-800 font-bold text-xs mt-1.5">
                  No pending loads match this filter
                </Text>
              </View>
            ) : (
              <View className="gap-2">{filteredPendingUnits.map(renderUnitRow)}</View>
            )}
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
