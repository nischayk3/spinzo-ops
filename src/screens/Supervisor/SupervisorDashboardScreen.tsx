import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, TextInput, Linking, Modal } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { 
  Search, ChevronRight, Truck, Users, AlertTriangle, IndianRupee, Timer, X, Zap,
  Phone, Clock, ArrowRight, ShieldCheck, Flame, RefreshCw, CheckCircle2, PackageOpen, Tag,
  WashingMachine, Sparkles, Filter, Layers, ArrowUpRight, Calendar, KeyRound, Video, SlidersHorizontal
} from 'lucide-react-native';
import { useOrderFeedStore } from '../../store/orderFeedStore';
import { useAuthStore } from '../../store/authStore';
import { useStaffRosterStore, StaffMember } from '../../store/staffRosterStore';
import { useOpsProcessStore } from '../../store/opsProcessStore';
import { useStoreResourcesStore } from '../../store/storeResourcesStore';
import { dayRevenue, orderTotal, parseOrderTokens, matchOrderSearch, serviceSummary, isToday, timeAgo, getPickupInfo, isTodayPickup, sortByPickupTimeAsc, isExpressOrder } from '../../utils/orderFeed';
import { getHelperLiveTasks } from '../../utils/rosterTasks';
import { useResponsive } from '../../utils/useResponsive';
import { useNavigation } from '@react-navigation/native';
import { OperationsRecordSheet } from './OperationsRecordSheet';
import { FloorWorkloadSheet } from './FloorWorkloadSheet';
import { SupervisorRiderRouteModal } from '../../components/Supervisor/SupervisorRiderRouteModal';
import { SupervisorHelperTasksModal } from '../../components/Supervisor/SupervisorHelperTasksModal';
import { AssignRiderModal } from '../../components/Supervisor/AssignRiderModal';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import type { FeedOrder } from '../../utils/orderFeed';

const formatStaffName = (name?: string, fallback = 'Staff'): string => {
  if (!name) return fallback;
  return name.charAt(0).toUpperCase() + name.slice(1);
};

const tsToMs = (t: any): number => {
  if (!t) return 0;
  if (typeof t === 'number') return t;
  if (typeof t.toMillis === 'function') return t.toMillis();
  if (typeof t.toDate === 'function') return t.toDate().getTime();
  if (t.seconds) return t.seconds * 1000;
  const p = new Date(t).getTime();
  return isNaN(p) ? 0 : p;
};

const formatPickupTime = (t: any): string => {
  const ms = tsToMs(t);
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
};

const calcDuration = (start: any, end: any): string => {
  const startMs = tsToMs(start);
  const endMs = tsToMs(end);
  if (!startMs || !endMs || endMs <= startMs) return '';
  const min = Math.round((endMs - startMs) / 60000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
};

export function SupervisorDashboardScreen() {
  const orders = useOrderFeedStore(s => s.orders);
  const historicalOrders = useOrderFeedStore(s => s.historicalOrders);
  const initialize = useOrderFeedStore(s => s.initialize);
  const fetchHistoricalOrdersByDateRange = useOrderFeedStore(s => s.fetchHistoricalOrdersByDateRange);
  const fetchRecentCompletedOrders = useOrderFeedStore(s => s.fetchRecentCompletedOrders);
  const [showRecordSheet, setShowRecordSheet] = useState(false);
  const [showWorkloadSheet, setShowWorkloadSheet] = useState(false);
  const processes = useOpsProcessStore(s => s.processes);
  const user = useAuthStore(s => s.user);
  const roster = useStaffRosterStore(s => s.roster);
  const resources = useStoreResourcesStore(s => s.resources);
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { isWideDesktop, isDesktop, isTablet, maxContainerStyle } = useResponsive();

  const [searchQuery, setSearchQuery] = useState('');
  const [inboundFilter, setInboundFilter] = useState<'today_pickups' | 'all' | 'urgent' | 'transit' | 'tagging' | 'in_ride'>('today_pickups');
  const [selectedRosterRider, setSelectedRosterRider] = useState<StaffMember | null>(null);
  const [selectedRosterHelper, setSelectedRosterHelper] = useState<StaffMember | null>(null);
  const [benchmarkFilter, setBenchmarkFilter] = useState<'1d' | '7d' | '15d' | '30d'>('1d');
  // Inline rider assign from card view
  const [showCardAssignRider, setShowCardAssignRider] = useState(false);
  const [cardAssignOrderId, setCardAssignOrderId] = useState('');
  const [cardAssignIsDelivery, setCardAssignIsDelivery] = useState(false);
  const [cardAssignUserId, setCardAssignUserId] = useState('');

  useEffect(() => {
    initialize();
  }, [initialize]);

  // Fetch session-cached completed orders for the active benchmark window (includes Today by default)
  // so Today's Revenue, Delivered Today, and 1d/7d/15d/30d benchmarks stay accurate with active-only orderFeedStore.
  useEffect(() => {
    const daysMap: Record<string, number> = { '1d': 1, '7d': 7, '15d': 15, '30d': 30 };
    const days = daysMap[benchmarkFilter] || 1;
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startMs = todayStart - (days - 1) * 24 * 60 * 60 * 1000;
    const endMs = todayStart + 24 * 60 * 60 * 1000;
    fetchHistoricalOrdersByDateRange(startMs, endMs).catch(() => {});
  }, [benchmarkFilter, fetchHistoricalOrdersByDateRange]);

  // Merge live active orders + session-cached historical orders (deduped by id, live wins)
  const allOrders = useMemo(() => {
    if (historicalOrders.length === 0) return orders;
    const map = new Map<string, FeedOrder>();
    for (const o of historicalOrders) map.set(o.id, o);
    for (const o of orders) map.set(o.id, o);
    return Array.from(map.values());
  }, [orders, historicalOrders]);

  // Inbound queue = orders awaiting pickup processing (Express orders ALWAYS remain visible at top of active queues AND in Express/Urgent tab!)
  const inbound = useMemo(() => {
    const base = orders
      .filter(o => (o.status === 'placed' || o.status === 'confirmed' || o.status === 'pickup_completed'))
      .filter(o => !o.isUrgent || isExpressOrder(o));
    return sortByPickupTimeAsc(base);
  }, [orders]);

  const stats = useMemo(() => dayRevenue(allOrders), [allOrders]);

  const activeExpressOrders = useMemo(() => {
    return orders.filter(o => isExpressOrder(o) && o.status !== 'delivered' && o.status !== 'cancelled');
  }, [orders]);

  const urgentOrders = useMemo(() => {
    return orders.filter(o => (o.isUrgent || isExpressOrder(o)) && o.status !== 'delivered' && o.status !== 'cancelled');
  }, [orders]);

  const processingOrdersCount = useMemo(() => {
    return orders.filter(o => o.status === 'processing').length;
  }, [orders]);

  const readyOrdersCount = useMemo(() => {
    return orders.filter(o => o.status === 'ready').length;
  }, [orders]);

  const outForDeliveryOrdersCount = useMemo(() => {
    return orders.filter(o => o.status === 'out_for_delivery').length;
  }, [orders]);

  const [searchResults, setSearchResults] = useState<any[]>([]);
  const hasSearchQuery = searchQuery.trim().length > 0;
  const searchHistoryFetchedRef = useRef(false);

  useEffect(() => {
    if (!hasSearchQuery || searchHistoryFetchedRef.current) return;
    searchHistoryFetchedRef.current = true;
    fetchRecentCompletedOrders(60).catch(() => {});
  }, [hasSearchQuery, fetchRecentCompletedOrders]);

  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(() => {
      setSearchResults(allOrders.filter(o => matchOrderSearch(o, searchQuery)).slice(0, 16));
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery, allOrders]);

  const filteredInbound = useMemo(() => {
    if (inboundFilter === 'today_pickups') {
      return sortByPickupTimeAsc(
        inbound.filter(o => o.status !== 'pickup_completed' && (isTodayPickup(o) || isExpressOrder(o)))
      );
    }
    if (inboundFilter === 'urgent') {
      return sortByPickupTimeAsc(
        orders.filter(o => (o.isUrgent || isExpressOrder(o)) && o.status !== 'delivered' && o.status !== 'cancelled')
      );
    }
    if (inboundFilter === 'in_ride') {
      return sortByPickupTimeAsc(orders.filter(o => o.status === 'out_for_delivery'));
    }
    if (inboundFilter === 'transit') return sortByPickupTimeAsc(orders.filter(o => o.status === 'in_transit_to_store'));
    if (inboundFilter === 'tagging') return sortByPickupTimeAsc(inbound.filter(o => o.status === 'pickup_completed'));
    // 'all': exclude manual-only urgent, keep Express at top
    return inbound.filter(o => !o.isUrgent || isExpressOrder(o));
  }, [inbound, inboundFilter, orders]);

  const selectedHelperTasks = useMemo(
    () => (selectedRosterHelper ? getHelperLiveTasks(selectedRosterHelper, processes) : []),
    [selectedRosterHelper, processes]
  );

  // Live active pickup & delivery order counts per rider
  const getRiderActiveCounts = (riderUid: string) => {
    let pickups = 0;
    let deliveries = 0;
    for (const o of orders) {
      if (
        (o.status === 'placed' || o.status === 'confirmed' || o.status === 'in_transit_to_store') &&
        o.riderId === riderUid
      ) {
        pickups += 1;
      } else if (
        (o.status === 'ready' || o.status === 'out_for_delivery') &&
        o.deliveryRiderId === riderUid
      ) {
        deliveries += 1;
      }
    }
    return { pickups, deliveries, total: pickups + deliveries };
  };

  // Pipeline breakdown: active workflow stages + true today's delivered count
  const pipeline = useMemo(() => {
    const activeCount = (status: string) => orders.filter(o => o.status === status).length;
    
    // Count ONLY orders delivered TODAY (not all historical orders)
    const deliveredTodayCount = allOrders.filter(o => {
      if (o.status !== 'delivered') return false;
      const t = (o as any).deliveredAt || (o as any).deliveryCompletedAt || (o as any).updatedAt || o.createdAt;
      return isToday(t);
    }).length;

    const stages = [
      { key: 'pickup_completed', label: 'Ready to tag', n: activeCount('pickup_completed'), color: 'bg-purple-100 text-purple-700', barColor: 'bg-purple-500' },
      { key: 'processing', label: 'Processing on Floor', n: activeCount('processing'), color: 'bg-blue-100 text-blue-700', barColor: 'bg-blue-500' },
      { key: 'ready', label: 'Ready for Dispatch', n: activeCount('ready'), color: 'bg-emerald-100 text-emerald-700', barColor: 'bg-emerald-500' },
      { key: 'out_for_delivery', label: 'Out for Delivery', n: activeCount('out_for_delivery'), color: 'bg-orange-100 text-orange-700', barColor: 'bg-orange-500' },
    ];

    const totalActive = stages.reduce((sum, s) => sum + s.n, 0);

    return {
      stages,
      totalActive,
      deliveredToday: deliveredTodayCount,
    };
  }, [orders, allOrders]);

  // Stage timing benchmarks: completed averages computed over selected time window (1D / 7D / 15D / 30D)
  const stageBenchmarks = useMemo(() => {
    const targetMap: Record<string, { label: string; target: number }> = {
      tagging: { label: 'Tagging', target: 10 },
      getting_washed: { label: 'Washing', target: 35 },
      getting_dried: { label: 'Drying', target: 35 },
      getting_ironed: { label: 'Ironing', target: 15 },
      packaging: { label: 'Packaging', target: 8 },
    };

    const dataMap: Record<string, { completedTotalMin: number; completedCount: number }> = {
      tagging: { completedTotalMin: 0, completedCount: 0 },
      getting_washed: { completedTotalMin: 0, completedCount: 0 },
      getting_dried: { completedTotalMin: 0, completedCount: 0 },
      getting_ironed: { completedTotalMin: 0, completedCount: 0 },
      packaging: { completedTotalMin: 0, completedCount: 0 },
    };

    const now = Date.now();
    const daysMap: Record<string, number> = { '1d': 1, '7d': 7, '15d': 15, '30d': 30 };
    const days = daysMap[benchmarkFilter] || 1;
    const cutoffMs = now - (days * 24 * 60 * 60 * 1000);

    const getMs = (t: any): number => {
      if (!t) return 0;
      if (typeof t === 'number') return t;
      if (typeof t.toMillis === 'function') return t.toMillis();
      if (typeof t.toDate === 'function') return t.toDate().getTime();
      if (t.seconds) return t.seconds * 1000;
      if (typeof t.getTime === 'function') return t.getTime();
      const p = new Date(t).getTime();
      return isNaN(p) ? 0 : p;
    };

    // 1. Accumulate from completed orders in feed
    allOrders.forEach(o => {
      const orderMs = getMs(o.createdAt || (o as any).updatedAt);
      if (orderMs && orderMs < cutoffMs) return;

      const timings = o.stageTimings || (o as any).opsDetails?.stageTimings;
      if (!timings || typeof timings !== 'object') return;

      Object.entries(timings).forEach(([rawStep, s]: [string, any]) => {
        if (!s) return;
        const step = rawStep === 'drying' ? 'getting_dried' : (rawStep === 'ironing' ? 'getting_ironed' : rawStep);
        if (!dataMap[step]) return;

        let min: number | null = null;
        if (typeof s.startToCompleteMin === 'number' && s.startToCompleteMin > 0) {
          min = s.startToCompleteMin;
        } else if (typeof s.acceptToCompleteMin === 'number' && s.acceptToCompleteMin > 0) {
          min = s.acceptToCompleteMin;
        } else if (typeof s.durationMs === 'number' && s.durationMs > 0) {
          min = Math.round(s.durationMs / 60000);
        } else if (s.completedAt && (s.startedAt || s.acceptedAt)) {
          const compMs = getMs(s.completedAt);
          const stMs = getMs(s.startedAt || s.acceptedAt);
          if (compMs > stMs && stMs > 0) {
            min = Math.round((compMs - stMs) / 60000);
          }
        }

        if (min !== null && min > 0 && min < 600) {
          dataMap[step].completedTotalMin += min;
          dataMap[step].completedCount += 1;
        }
      });
    });

    // 2. Also incorporate completed stages from active live processes
    processes.forEach(p => {
      Object.entries(p.stages || {}).forEach(([rawStep, s]: [string, any]) => {
        if (!s || !s.completedAt) return;
        const step = rawStep === 'drying' ? 'getting_dried' : (rawStep === 'ironing' ? 'getting_ironed' : rawStep);
        if (!dataMap[step]) return;

        const compMs = getMs(s.completedAt);
        if (compMs && compMs < cutoffMs) return;

        let min: number | null = null;
        if (typeof s.startToCompleteMin === 'number' && s.startToCompleteMin > 0) {
          min = s.startToCompleteMin;
        } else if (typeof s.acceptToCompleteMin === 'number' && s.acceptToCompleteMin > 0) {
          min = s.acceptToCompleteMin;
        } else if (typeof s.durationMs === 'number' && s.durationMs > 0) {
          min = Math.round(s.durationMs / 60000);
        } else {
          const stMs = getMs(s.startedAt || s.acceptedAt || s.assignedAt);
          if (compMs > stMs && stMs > 0) {
            min = Math.round((compMs - stMs) / 60000);
          }
        }

        if (min !== null && min > 0 && min < 600) {
          dataMap[step].completedTotalMin += min;
          dataMap[step].completedCount += 1;
        }
      });
    });

    const benchRows = Object.entries(targetMap).map(([key, config]) => {
      const d = dataMap[key];
      const completedAvg = d.completedCount > 0 ? Math.round(d.completedTotalMin / d.completedCount) : null;
      return {
        key,
        label: config.label,
        target: config.target,
        completedAvg,
        completedCount: d.completedCount,
      };
    });

    // Pickup benchmark: average time from createdAt → pickedUpAt
    let pickupTotal = 0, pickupCount = 0;
    allOrders.forEach(o => {
      const oMs = getMs(o.createdAt);
      const pickTs = o.pickedUpAt || (o as any).pickupCompletedAt;
      if (!pickTs) return;
      const pickMs = getMs(pickTs);
      if (pickMs && pickMs < cutoffMs) return;
      if (pickMs > oMs && oMs > 0) {
        const min = Math.round((pickMs - oMs) / 60000);
        if (min > 0 && min < 600) { pickupTotal += min; pickupCount += 1; }
      }
    });
    const pickupAvg = pickupCount > 0 ? Math.round(pickupTotal / pickupCount) : null;

    // Delivery benchmark: average time from readyAt → deliveredAt
    let deliveryTotal = 0, deliveryCount = 0;
    allOrders.forEach(o => {
      const delTs = o.deliveredAt || (o as any).deliveryCompletedAt;
      if (!delTs) return;
      const delMs = getMs(delTs);
      if (delMs && delMs < cutoffMs) return;
      const refMs = getMs(o.outForDeliveryAt || o.readyAt || o.createdAt);
      if (delMs > refMs && refMs > 0) {
        const min = Math.round((delMs - refMs) / 60000);
        if (min > 0 && min < 600) { deliveryTotal += min; deliveryCount += 1; }
      }
    });
    const deliveryAvg = deliveryCount > 0 ? Math.round(deliveryTotal / deliveryCount) : null;

    return { stages: benchRows, pickupAvg, pickupCount, deliveryAvg, deliveryCount };
  }, [allOrders, processes, benchmarkFilter]);

  const renderInboundCard = (o: FeedOrder) => {
    const chips = parseOrderTokens(o.tokens, o.tokenNumber, o.items);
    const garmentCount = o.garmentCount || (o as any).opsDetails?.garmentCount;
    const isUrgent = !!o.isUrgent;
    const isExpress = isExpressOrder(o);
    const servicesList = (o.items || []).map(i => i.serviceName || i.name).filter(Boolean);
    const isPaid = String(o.paymentStatus).toLowerCase() === 'paid';
    const timeLabel = timeAgo(o.createdAt);

    return (
      <TouchableOpacity
        key={o.id}
        onPress={() => navigation.navigate('OrderDetail', { orderId: o.id })}
        style={{ borderRadius: 13 }}
        className={`mb-2 overflow-hidden active:opacity-95 ${
          isExpress
            ? 'bg-orange-50/40 border-2 border-orange-500 shadow-sm'
            : 'bg-white border border-slate-200/90 shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
        }`}
      >
        {isExpress && (
          <View className="bg-orange-600 px-2.5 py-1 flex-row items-center justify-between">
            <View className="flex-row items-center">
              <Zap size={10} color="#ffffff" />
              <Text className="text-white font-black text-[9px] uppercase tracking-wider ml-1">
                EXPRESS ORDER • 6–8H SLA
              </Text>
            </View>
            <Text className="text-orange-100 font-extrabold text-[8px] uppercase">
              CATER IMMEDIATELY
            </Text>
          </View>
        )}

        <View style={{ paddingHorizontal: 11, paddingVertical: 9 }}>
        {/* Row 1: ID, Tokens, Urgency, Status Pill */}
        <View className="flex-row items-center justify-between mb-1">
          <View className="flex-row items-center flex-wrap gap-1 flex-1 mr-2">
            <Text className="font-extrabold text-slate-900 text-xs tracking-tight">#{o.id.slice(-6).toUpperCase()}</Text>
            {chips.map((c, i) => (
              <View key={i} className="bg-amber-50 border border-amber-300 px-1 py-0.2 rounded">
                <Text className="text-amber-900 font-extrabold text-[9px]">T-{c.token}</Text>
              </View>
            ))}
            {Boolean((o as any).packagingProof?.videoUrl || (o as any).opsDetails?.packagingProof?.videoUrl) && (
              <View className="bg-purple-50 border border-purple-300 px-1 py-0.2 rounded flex-row items-center">
                <Video size={8} color="#7e22ce" className="mr-0.5" />
                <Text className="text-purple-700 font-black text-[8px]">VIDEO</Text>
              </View>
            )}
            {isExpress && (
              <View className="bg-orange-100 border border-orange-400 px-1.5 py-0.2 rounded flex-row items-center">
                <Zap size={8} color="#c2410c" className="mr-0.5" />
                <Text className="text-orange-800 font-black text-[8px] uppercase">EXPRESS 6-8H</Text>
              </View>
            )}
            {isUrgent && !isExpress && (
              <View className="bg-rose-50 border border-rose-300 px-1.5 py-0.2 rounded flex-row items-center">
                <Zap size={8} color="#e11d48" className="mr-0.5" />
                <Text className="text-rose-700 font-black text-[8px] uppercase">URGENT</Text>
              </View>
            )}
            {o.status === 'in_transit_to_store' && !!o.storeOTP && (
              <View className="bg-purple-50 border border-purple-300 px-1.5 py-0.2 rounded flex-row items-center">
                <KeyRound size={8} color="#7e22ce" className="mr-0.5" />
                <Text className="text-purple-700 font-black text-[8px]">STORE OTP: {o.storeOTP}</Text>
              </View>
            )}
            {(o.status === 'placed' || o.status === 'confirmed') && !!o.pickupOTP && (
              <View className="bg-blue-50 border border-blue-300 px-1.5 py-0.2 rounded flex-row items-center">
                <KeyRound size={8} color="#1d4ed8" className="mr-0.5" />
                <Text className="text-blue-700 font-black text-[8px]">OTP: {o.pickupOTP}</Text>
              </View>
            )}
            {(o.status === 'ready' || o.status === 'out_for_delivery') && !!o.deliveryOTP && (
              <View className="bg-emerald-50 border border-emerald-300 px-1.5 py-0.2 rounded flex-row items-center">
                <KeyRound size={8} color="#047857" className="mr-0.5" />
                <Text className="text-emerald-700 font-black text-[8px]">DELIVERY OTP: {o.deliveryOTP}</Text>
              </View>
            )}
          </View>

          <View className={`px-2 py-0.2 rounded-full border ${
            o.status === 'pickup_completed' ? 'bg-purple-50 border-purple-200' :
            o.status === 'out_for_delivery' ? 'bg-orange-50 border-orange-200' :
            o.status === 'in_transit_to_store' ? 'bg-indigo-50 border-indigo-200' :
            'bg-blue-50 border-blue-200'
          }`}>
            <Text className={`font-bold text-[9px] uppercase tracking-wider ${
              o.status === 'pickup_completed' ? 'text-purple-700' :
              o.status === 'out_for_delivery' ? 'text-orange-700' :
              o.status === 'in_transit_to_store' ? 'text-indigo-700' :
              'text-blue-700'
            }`}>
              {o.status === 'pickup_completed' ? 'Ready to Tag' :
               o.status === 'out_for_delivery' ? 'Out for Delivery' :
               o.status === 'in_transit_to_store' ? 'In Transit' :
               o.status === 'confirmed' ? 'Confirmed' :
               o.status === 'processing' ? 'Processing' :
               o.status === 'ready' ? 'Ready' :
               'Pickup'}
            </Text>
          </View>
        </View>

        {/* Row 2: Customer, Phone, Created Time, Price, Payment Status */}
        <View className="flex-row items-center justify-between mb-1.5">
          <View className="flex-1 mr-2">
            <Text className="text-slate-900 font-bold text-xs" numberOfLines={1}>
              {o.customerName || 'Customer'}
            </Text>
            <View className="flex-row items-center gap-2 mt-0.5">
              {!!o.customerPhone && (
                <TouchableOpacity
                  onPress={(e) => {
                    e?.stopPropagation?.();
                    Linking.openURL(`tel:${o.customerPhone}`);
                  }}
                  className="flex-row items-center self-start"
                >
                  <Phone size={9} color="#64748B" className="mr-0.5" />
                  <Text className="text-slate-500 font-medium text-[10px]">{o.customerPhone}</Text>
                </TouchableOpacity>
              )}
              {!!timeLabel && (
                <View className="flex-row items-center">
                  <Clock size={8} color="#94a3b8" className="mr-0.5" />
                  <Text className="text-slate-400 text-[10px]">{timeLabel}</Text>
                </View>
              )}
              {garmentCount ? (
                <Text className="text-purple-700 font-bold text-[10px]">👕 {garmentCount} pcs</Text>
              ) : null}
            </View>
          </View>

          <View className="items-end shrink-0">
            <Text className="text-slate-900 font-black text-xs">₹{orderTotal(o)}</Text>
            <View className={`px-1.5 py-0.2 rounded mt-0.5 border ${
              isPaid ? 'bg-emerald-50 border-emerald-200' : 'bg-amber-50 border-amber-200'
            }`}>
              <Text className={`text-[8px] uppercase font-bold ${
                isPaid ? 'text-emerald-700' : 'text-amber-700'
              }`}>
                {isPaid ? 'Paid' : 'Pending'}
              </Text>
            </View>
          </View>
        </View>

        {/* Row 3: Services + Rider/Manage Status */}
        <View className="pt-1 border-t border-slate-100 flex-row items-center justify-between">
          <View className="flex-1 mr-2 flex-row items-center flex-wrap gap-1">
            {(() => {
              const isDeliveryStage = o.status === 'ready' || o.status === 'out_for_delivery';
              const isPickupStage = o.status === 'placed' || o.status === 'confirmed' || o.status === 'in_transit_to_store';

              if (!isDeliveryStage && !isPickupStage) return null;

              let rName: string | undefined;
              if (isDeliveryStage) {
                const delRiderId = o.deliveryRiderId;
                const assignedDelRider = delRiderId
                  ? roster.riders.find(r => r.uid === delRiderId)
                  : null;
                rName = assignedDelRider?.name || (o as any).deliveryRiderName || undefined;
              } else {
                const pickRiderId = o.riderId;
                const assignedPickRider = pickRiderId
                  ? roster.riders.find(r => r.uid === pickRiderId)
                  : null;
                rName = assignedPickRider?.name || o.riderName || undefined;
              }

              if (rName && String(rName).trim()) {
                return (
                  <View className={`px-1.5 py-0.5 rounded border flex-row items-center ${
                    isDeliveryStage
                      ? 'bg-emerald-50 border-emerald-200'
                      : 'bg-blue-50 border-blue-200'
                  }`}>
                    <Truck size={8} color={isDeliveryStage ? '#059669' : '#2563eb'} className="mr-0.5" />
                    <Text className={`font-bold text-[9px] ${
                      isDeliveryStage ? 'text-emerald-700' : 'text-blue-700'
                    }`}>
                      {formatStaffName(String(rName).trim())}
                    </Text>
                  </View>
                );
              }

              return (
                <View className="bg-amber-50 border border-amber-300 px-1.5 py-0.5 rounded flex-row items-center">
                  <AlertTriangle size={8} color="#d97706" className="mr-0.5" />
                  <Text className="text-amber-800 font-bold text-[9px]">Not Assigned</Text>
                </View>
              );
            })()}
            {(() => {
              const pInfo = getPickupInfo(o);
              if (pInfo.isInstant) {
                const timePart = pInfo.timeLabel || 'Within 30–45 mins';
                const isTimeSlot = /\d{1,2}:\d{2}/.test(timePart) && !timePart.toLowerCase().includes('within');
                const displayTiming = pInfo.dateLabel
                  ? (isTimeSlot ? `${pInfo.dateLabel} ${timePart}` : `${pInfo.dateLabel} • ${timePart}`)
                  : timePart;
                return (
                  <View className="bg-amber-100/90 border border-amber-300 px-1.5 py-0.2 rounded flex-row items-center">
                    <Zap size={8} color="#b45309" className="mr-0.5" />
                    <Text className="text-amber-900 font-extrabold text-[9px]">
                      Instant • {displayTiming}
                    </Text>
                  </View>
                );
              }
              if (pInfo.hasInfo) {
                return (
                  <View className="bg-blue-50 border border-blue-200 px-1.5 py-0.2 rounded flex-row items-center">
                    <Calendar size={8} color="#1d4ed8" className="mr-0.5" />
                    <Text className="text-blue-800 font-bold text-[9px]">
                      {pInfo.dateLabel ? `${pInfo.dateLabel} ` : ''}{pInfo.timeLabel}
                    </Text>
                  </View>
                );
              }
              return null;
            })()}
            {servicesList.length > 0 ? (
              servicesList.slice(0, 2).map((s, idx) => (
                <View key={idx} className="bg-slate-100 px-1.5 py-0.2 rounded">
                  <Text className="text-slate-600 font-medium text-[9px]" numberOfLines={1}>{s}</Text>
                </View>
              ))
            ) : (
              <Text className="text-slate-400 text-[9px]" numberOfLines={1}>{serviceSummary(o)}</Text>
            )}
          </View>

          {(o.status === 'placed' || o.status === 'confirmed' || o.status === 'ready') && (
            <TouchableOpacity
              onPress={(e) => {
                e?.stopPropagation?.();
                setCardAssignOrderId(o.id);
                setCardAssignUserId(o.userId);
                setCardAssignIsDelivery(o.status === 'ready');
                setShowCardAssignRider(true);
              }}
              className="bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded flex-row items-center mr-1 active:bg-blue-100"
            >
              <Truck size={8} color="#2563eb" className="mr-0.5" />
              <Text className="text-blue-700 font-bold text-[10px]">
                {o.status === 'ready' ? 'Assign Delivery' : 'Assign Rider'}
              </Text>
            </TouchableOpacity>
          )}
          <View className="bg-purple-50 border border-purple-200 px-1.5 py-0.5 rounded flex-row items-center">
            <Text className="text-purple-700 font-bold text-[10px] mr-0.5">Manage</Text>
            <ChevronRight size={10} color="#7e22ce" />
          </View>
        </View>

        {/* Lifecycle timing strip */}
        {(() => {
          const pickTs = o.pickedUpAt || (o as any).pickupCompletedAt;
          const delTs = o.deliveredAt || (o as any).deliveryCompletedAt;
          const hasPickup = !!pickTs;
          const hasDelivery = !!delTs;
          if (!hasPickup && !hasDelivery) return null;
          return (
            <View className="flex-row items-center gap-2 mt-0.5 pt-0.5 border-t border-slate-100/80">
              {hasPickup && (
                <View className="flex-row items-center gap-0.5">
                  <Truck size={7} color="#3b82f6" />
                  <Text className="text-blue-500 text-[8px]">Pickup {formatPickupTime(pickTs)}</Text>
                  <Text className="text-slate-300 text-[8px]">·</Text>
                  <Text className="text-slate-400 text-[7px]">{calcDuration(o.createdAt, pickTs)}</Text>
                </View>
              )}
              {hasDelivery && (
                <View className="flex-row items-center gap-0.5">
                  <CheckCircle2 size={7} color="#059669" />
                  <Text className="text-emerald-600 text-[8px]">Delivered {formatPickupTime(delTs)}</Text>
                  <Text className="text-slate-300 text-[8px]">·</Text>
                  <Text className="text-slate-400 text-[7px]">{calcDuration(o.outForDeliveryAt || o.readyAt || o.createdAt, delTs)}</Text>
                </View>
              )}
            </View>
          );
        })()}
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-slate-50">
      <ScrollView contentContainerStyle={{ padding: isDesktop ? 16 : 12, paddingBottom: isDesktop ? 24 : 100 }}>
        <View style={maxContainerStyle}>

          {/* Integrated Top Command Bar */}
          <View className={`flex-row items-center justify-between mb-3 ${isDesktop ? 'flex-row' : 'flex-col gap-2'}`}>
            {/* Left: Brand / Title */}
            <View className="flex-row items-center gap-2.5">
              <View>
                <View className="flex-row items-center gap-2">
                  <Text className="text-lg font-black text-slate-900 tracking-tight">Store Command Center</Text>
                  <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex-row items-center">
                    <View className="w-1.5 h-1.5 rounded-full bg-emerald-500 mr-1" />
                    <Text className="text-emerald-700 font-extrabold text-[10px] uppercase">Autopilot Active</Text>
                  </View>
                </View>
                <Text className="text-slate-400 font-semibold text-[10px] tracking-wider uppercase mt-0.5">Supervisor Flight Deck</Text>
              </View>
            </View>

            {/* Center: Integrated Quick Search */}
            <View className={`flex-row items-center bg-white rounded-xl px-3 h-9 border border-slate-200/90 shadow-2xs ${isDesktop ? 'w-80' : 'w-full'}`}>
              <Search size={14} color="#94a3b8" />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search token, ID, customer, phone..."
                placeholderTextColor="#94a3b8"
                className="flex-1 h-full px-2 text-slate-900 font-medium text-xs"
                autoCapitalize="none"
              />
              {searchQuery.length > 0 && (
                <TouchableOpacity onPress={() => setSearchQuery('')} className="p-0.5">
                  <X size={13} color="#94a3b8" />
                </TouchableOpacity>
              )}
            </View>

            {/* Right: Hardware Capacity Badges + Records & Floor Loads Buttons */}
            <View className="flex-row flex-wrap items-center gap-1.5 bg-white border border-slate-200/90 p-1 rounded-xl shadow-2xs">
              <TouchableOpacity
                onPress={() => setShowRecordSheet(true)}
                className="bg-purple-100 px-2 py-0.5 rounded-md active:bg-purple-200"
              >
                <Text className="text-purple-800 font-extrabold text-[11px]">📊 Records</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setShowWorkloadSheet(true)}
                className="bg-amber-100 px-2 py-0.5 rounded-md active:bg-amber-200"
              >
                <Text className="text-amber-900 font-extrabold text-[11px]">🧺 Loads</Text>
              </TouchableOpacity>
              <View className="bg-purple-50 px-2 py-0.5 rounded-md">
                <Text className="text-purple-800 font-extrabold text-[11px]">🌀 {resources.washers} Washers</Text>
              </View>
              <View className="bg-blue-50 px-2 py-0.5 rounded-md">
                <Text className="text-blue-800 font-extrabold text-[11px]">💨 {resources.dryers} Dryers</Text>
              </View>
              <View className="bg-amber-50 px-2 py-0.5 rounded-md">
                <Text className="text-amber-800 font-extrabold text-[11px]">👔 {resources.ironingStations} Irons</Text>
              </View>
            </View>
          </View>

          {/* Search Results Dropdown */}
          {searchResults.length > 0 && (
            <View className="mb-4 bg-white rounded-2xl p-3 border border-slate-200 shadow-sm">
              <Text className="text-slate-900 font-bold text-xs mb-2">{searchResults.length} Match(es) Found</Text>
              <View className={isDesktop || isTablet ? "flex-row flex-wrap -mx-1" : ""}>
                {searchResults.map(o => (
                  <View key={o.id} className={isDesktop ? "w-1/3 px-1" : isTablet ? "w-1/2 px-1" : "w-full"}>
                    {renderInboundCard(o)}
                  </View>
                ))}
              </View>
            </View>
          )}

          {/* Live Express Priority Command Banner (surfaces immediately when any Express order is active) */}
          {activeExpressOrders.length > 0 && (
            <TouchableOpacity
              onPress={() => setInboundFilter('urgent')}
              className="mb-3 bg-orange-600 rounded-2xl px-4 py-2.5 flex-row items-center justify-between shadow-sm active:opacity-90"
            >
              <View className="flex-row items-center flex-1 mr-2">
                <View className="w-7 h-7 rounded-xl bg-white/20 items-center justify-center mr-2.5">
                  <Zap size={15} color="#ffffff" />
                </View>
                <View className="flex-1">
                  <Text className="text-white font-black text-xs uppercase tracking-wider">
                    ⚡ {activeExpressOrders.length} Active Express Order{activeExpressOrders.length > 1 ? 's' : ''} (6–8h SLA)
                  </Text>
                  <Text className="text-orange-100 text-[11px] font-semibold mt-0.5" numberOfLines={1}>
                    Cater immediately — dispatch rider & prioritize floor stages first
                  </Text>
                </View>
              </View>
              <View className="bg-white px-2.5 py-1 rounded-lg flex-row items-center">
                <Text className="text-orange-700 font-black text-[10px] uppercase mr-0.5">View</Text>
                <ChevronRight size={11} color="#c2410c" />
              </View>
            </TouchableOpacity>
          )}

          {/* Command KPI Ribbon (4 Compact, High-Density Tiles) */}
          <View className={`mb-3.5 ${isDesktop ? 'flex-row gap-2.5' : isTablet ? 'flex-row flex-wrap gap-2' : 'flex-col gap-2'}`}>
            
            {/* Tile 1: Today's Revenue */}
            <View className={`${isDesktop ? 'flex-1' : isTablet ? 'w-[48%]' : 'w-full'} bg-[#0f172a] rounded-xl px-3.5 py-2.5 justify-between shadow-2xs border border-slate-800`}>
              <View className="flex-row items-center justify-between">
                <View className="flex-row items-center">
                  <IndianRupee color="#c084fc" size={13} className="mr-1" />
                  <Text className="text-slate-400 font-bold text-[10px] uppercase tracking-wider">Today's Revenue</Text>
                </View>
                <View className="bg-purple-500/20 px-1.5 py-0.2 rounded border border-purple-500/30">
                  <Text className="text-purple-300 font-bold text-[9px]">LIVE</Text>
                </View>
              </View>
              <View className="flex-row items-baseline justify-between mt-1">
                <Text className="text-xl font-black text-white tracking-tight">
                  ₹{stats.revenue.toLocaleString('en-IN')}
                </Text>
                <Text className="text-slate-400 text-[11px] font-medium">
                  {stats.orderCount} orders · ₹{stats.orderCount > 0 ? Math.round(stats.revenue / stats.orderCount) : 0} avg
                </Text>
              </View>
            </View>

            {/* Tile 2: Active Floor Load */}
            <View className={`${isDesktop ? 'flex-1' : isTablet ? 'w-[48%]' : 'w-full'} bg-white rounded-xl px-3.5 py-2.5 justify-between shadow-2xs border border-slate-200/90`}>
              <View className="flex-row items-center justify-between">
                <View className="flex-row items-center">
                  <WashingMachine color="#2563eb" size={13} className="mr-1" />
                  <Text className="text-slate-500 font-bold text-[10px] uppercase tracking-wider">Floor Load</Text>
                </View>
                <View className="bg-blue-50 px-1.5 py-0.2 rounded border border-blue-200/60">
                  <Text className="text-blue-700 font-bold text-[9px]">ACTIVE</Text>
                </View>
              </View>
              <View className="flex-row items-baseline justify-between mt-1">
                <Text className="text-xl font-black text-slate-900 tracking-tight">
                  {processingOrdersCount}
                </Text>
                <Text className="text-slate-500 text-[11px] font-medium">
                  {readyOrdersCount} ready · {outForDeliveryOrdersCount} delivering
                </Text>
              </View>
            </View>

            {/* Tile 3: Today's Pickups Queue */}
            <View className={`${isDesktop ? 'flex-1' : isTablet ? 'w-[48%]' : 'w-full'} bg-white rounded-xl px-3.5 py-2.5 justify-between shadow-2xs border ${
              inbound.length > 0 ? 'border-sky-300 bg-sky-50/30' : 'border-slate-200/90'
            }`}>
              <View className="flex-row items-center justify-between">
                <View className="flex-row items-center">
                  <Calendar color={inbound.length > 0 ? '#0284c7' : '#64748b'} size={13} className="mr-1" />
                  <Text className={`${inbound.length > 0 ? 'text-sky-700' : 'text-slate-500'} font-bold text-[10px] uppercase tracking-wider`}>Today's Pickups</Text>
                </View>
                {inbound.length > 0 ? (
                  <View className="bg-sky-500 px-1.5 py-0.2 rounded">
                    <Text className="text-white font-black text-[9px] uppercase">PICKUPS</Text>
                  </View>
                ) : (
                  <View className="bg-emerald-50 px-1.5 py-0.2 rounded border border-emerald-200">
                    <Text className="text-emerald-700 font-bold text-[9px]">ALL CLEAR</Text>
                  </View>
                )}
              </View>
              <View className="flex-row items-baseline justify-between mt-1">
                <Text className={`text-xl font-black ${inbound.length > 0 ? 'text-sky-600' : 'text-slate-900'} tracking-tight`}>
                  {inbound.length}
                </Text>
                <Text className="text-slate-500 text-[11px] font-medium">
                  {orders.filter(o => o.status === 'pickup_completed').length} to tag
                </Text>
              </View>
            </View>

            {/* Tile 4: Floor Staff Deployment */}
            <View className={`${isDesktop ? 'flex-1' : isTablet ? 'w-[48%]' : 'w-full'} bg-white rounded-xl px-3.5 py-2.5 justify-between shadow-2xs border border-slate-200/90`}>
              <View className="flex-row items-center justify-between">
                <View className="flex-row items-center">
                  <Users color="#9333ea" size={13} className="mr-1" />
                  <Text className="text-slate-500 font-bold text-[10px] uppercase tracking-wider">Floor Staff</Text>
                </View>
                <View className="bg-purple-50 px-1.5 py-0.2 rounded border border-purple-200/60">
                  <Text className="text-purple-700 font-bold text-[9px]">SHIFT ACTIVE</Text>
                </View>
              </View>
              <View className="flex-row items-baseline justify-between mt-1">
                <Text className="text-xl font-black text-slate-900 tracking-tight">
                  {roster.countHelpers + roster.countRiders}
                </Text>
                <Text className="text-slate-500 text-[11px] font-medium">
                  {roster.countHelpers} Helpers · {roster.countRiders} Rider
                </Text>
              </View>
            </View>

          </View>

          {/* Main Content Area: Responsive Split */}
          <View className={isDesktop ? "flex-row items-start gap-4" : "flex-col"}>

            {/* Left Column: Inbound & Floor Queue */}
            <View className={isDesktop ? "flex-1" : "w-full mb-4"}>
              
              {/* Section Header & Compact Filter Tabs */}
              <View className="flex-row items-center justify-between mb-2.5 flex-wrap gap-2">
                <View className="flex-row items-center">
                  <AlertTriangle color="#f97316" size={15} className="mr-1.5" />
                  <Text className="text-slate-900 font-extrabold text-sm">Inbound & Floor Queue ({inbound.length})</Text>
                </View>

                {/* Filter pills */}
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingRight: 4 }}>
                <View className="flex-row items-center gap-1">
                  <TouchableOpacity
                    onPress={() => setInboundFilter('today_pickups')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'today_pickups' ? 'bg-emerald-500 border-emerald-500' : 'bg-white border-slate-200'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'today_pickups' ? 'text-white' : 'text-slate-600'}`}>Today's Pickups</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setInboundFilter('all')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'all' ? 'bg-[#994bff] border-[#994bff]' : 'bg-white border-slate-200'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'all' ? 'text-white' : 'text-slate-600'}`}>All</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setInboundFilter('in_ride')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'in_ride' ? 'bg-blue-600 border-blue-600' : 'bg-white border-slate-200'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'in_ride' ? 'text-white' : 'text-slate-600'}`}>Today's In-Ride ({outForDeliveryOrdersCount})</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setInboundFilter('urgent')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'urgent' ? 'bg-orange-600 border-orange-600' : 'bg-orange-50 border-orange-300'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'urgent' ? 'text-white' : 'text-orange-800'}`}>⚡ Express / Urgent ({urgentOrders.length})</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setInboundFilter('tagging')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'tagging' ? 'bg-[#994bff] border-[#994bff]' : 'bg-white border-slate-200'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'tagging' ? 'text-white' : 'text-slate-600'}`}>Tagging</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setInboundFilter('transit')}
                    className={`px-2.5 py-0.5 rounded-full border ${inboundFilter === 'transit' ? 'bg-[#994bff] border-[#994bff]' : 'bg-white border-slate-200'}`}
                  >
                    <Text className={`font-bold text-[11px] ${inboundFilter === 'transit' ? 'text-white' : 'text-slate-600'}`}>In Transit</Text>
                  </TouchableOpacity>
                </View>
                </ScrollView>
              </View>

              {/* Cards Grid */}
              {filteredInbound.length === 0 ? (
                <View className="bg-white rounded-2xl p-6 border border-slate-200/80 items-center justify-center">
                  <PackageOpen size={32} color="#cbd5e1" />
                  <Text className="text-slate-400 font-semibold text-xs mt-2">No orders in this category</Text>
                </View>
              ) : (
                <View className={isDesktop || isTablet ? "flex-row flex-wrap -mx-1" : ""}>
                  {filteredInbound.map(o => (
                    <View key={o.id} className={isWideDesktop ? "w-1/3 px-1" : isDesktop || isTablet ? "w-1/2 px-1" : "w-full"}>
                      {renderInboundCard(o)}
                    </View>
                  ))}
                </View>
              )}
            </View>

            {/* Right Column: Control & Operations Widgets */}
            <View className={isDesktop ? "w-[360px] shrink-0" : "w-full"}>

              {/* Widget 1: Live Order Pipeline (Workflow Distribution) */}
              <View className="bg-white rounded-2xl p-3.5 border border-slate-200/90 mb-3 shadow-2xs">
                <View className="flex-row items-center justify-between mb-2">
                  <View className="flex-row items-center">
                    <Layers size={14} color="#994bff" className="mr-1.5" />
                    <Text className="text-slate-900 font-extrabold text-xs">Live Order Pipeline</Text>
                  </View>
                  <Text className="text-slate-400 text-[11px] font-semibold">{pipeline.totalActive} active on floor</Text>
                </View>
                
                {/* Visual Pipeline Bar */}
                <View className="flex-row h-1.5 rounded-full overflow-hidden mb-2.5 bg-slate-100">
                  {pipeline.stages.map(p => {
                    const widthPct = pipeline.totalActive > 0 ? (p.n / pipeline.totalActive) * 100 : 0;
                    if (widthPct === 0) return null;
                    return (
                      <View key={p.key} style={{ width: `${widthPct}%` }} className={p.barColor} />
                    );
                  })}
                </View>

                {/* 2x2 Grid for compact stage counts */}
                <View className="flex-row flex-wrap -mx-1 gap-y-1.5">
                  {pipeline.stages.map((p) => (
                    <View key={p.key} className="w-1/2 px-1">
                      <View className="flex-row items-center justify-between bg-slate-50 px-2 py-1 rounded-lg border border-slate-100">
                        <View className="flex-row items-center">
                          <View className={`w-1.5 h-1.5 rounded-full mr-1.5 ${p.barColor}`} />
                          <Text className="text-slate-700 font-medium text-[10px]" numberOfLines={1}>{p.label}</Text>
                        </View>
                        <Text className="font-black text-xs text-slate-900 ml-1">{p.n}</Text>
                      </View>
                    </View>
                  ))}
                </View>

                {/* Delivered Today Metric */}
                <View className="flex-row items-center justify-between pt-1.5 mt-2 border-t border-slate-100">
                  <View className="flex-row items-center">
                    <CheckCircle2 size={12} color="#10b981" className="mr-1" />
                    <Text className="text-slate-600 font-semibold text-[11px]">Delivered Today</Text>
                  </View>
                  <View className="px-2 py-0.2 rounded bg-emerald-50 border border-emerald-200">
                    <Text className="font-extrabold text-[11px] text-emerald-800">{pipeline.deliveredToday}</Text>
                  </View>
                </View>
              </View>

              {/* Widget 2: Floor Roster Deployment */}
              <View className="bg-white rounded-2xl p-3.5 border border-slate-200/90 mb-3 shadow-2xs">
                <View className="flex-row items-center justify-between mb-2.5">
                  <View className="flex-row items-center">
                    <Users size={14} color="#994bff" className="mr-1.5" />
                    <Text className="text-slate-900 font-extrabold text-xs">Floor Roster Deployment</Text>
                  </View>
                  <Text className="text-slate-500 text-[10px] font-bold">
                    {roster.helpers.length} Helpers · {roster.riders.length} Riders
                  </Text>
                </View>

                <View className="gap-1.5">
                  {roster.helpers.map(h => {
                    const liveTasks = getHelperLiveTasks(h, processes);
                    const topTask = liveTasks[0];
                    const topSummary = topTask
                      ? `${topTask.stageLabel} · ${topTask.tokens.length > 0 ? `T-${topTask.tokens[0]}` : `#${topTask.orderNumber}`}`
                      : h.phone || 'On floor shift';

                    return (
                      <TouchableOpacity
                        key={h.uid}
                        onPress={() => setSelectedRosterHelper(h)}
                        activeOpacity={0.8}
                        className="flex-row items-center justify-between bg-slate-50 px-2.5 py-2 rounded-xl border border-slate-200/80 active:bg-slate-100"
                      >
                        <View className="flex-row items-center flex-1 mr-2">
                          <View className="w-7 h-7 rounded-full bg-purple-100 items-center justify-center mr-2 border border-purple-200 shrink-0">
                            <Text className="text-purple-800 font-black text-[10px]">
                              {h.name ? h.name.charAt(0).toUpperCase() : 'H'}
                            </Text>
                          </View>
                          <View className="flex-1">
                            <Text className="text-slate-900 font-bold text-xs" numberOfLines={1}>
                              {formatStaffName(h.name, 'Helper')}
                            </Text>
                            <Text
                              className={`text-[10px] mt-0.5 ${
                                topTask ? 'text-purple-700 font-semibold' : 'text-slate-400 font-medium'
                              }`}
                              numberOfLines={1}
                            >
                              {topSummary}
                            </Text>
                          </View>
                        </View>

                        <View className="flex-row items-center gap-1 shrink-0">
                          {liveTasks.length > 0 ? (
                            <View className="bg-purple-100 border border-purple-200 px-2 py-0.5 rounded-full">
                              <Text className="text-purple-800 font-extrabold text-[10px]">
                                {liveTasks.length} {liveTasks.length === 1 ? 'Order' : 'Orders'}
                              </Text>
                            </View>
                          ) : (
                            <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                              <Text className="text-emerald-700 font-bold text-[10px]">Idle</Text>
                            </View>
                          )}
                          <ChevronRight size={12} color="#64748B" />
                        </View>
                      </TouchableOpacity>
                    );
                  })}

                  {roster.riders.map(r => {
                    const counts = getRiderActiveCounts(r.uid);
                    const breakdown =
                      counts.total > 0
                        ? [
                            counts.pickups > 0 ? `${counts.pickups} Pickup${counts.pickups > 1 ? 's' : ''}` : null,
                            counts.deliveries > 0 ? `${counts.deliveries} Deliv.` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        : r.phone || 'Delivery partner';

                    return (
                      <TouchableOpacity
                        key={r.uid}
                        onPress={() => setSelectedRosterRider(r)}
                        activeOpacity={0.8}
                        className="flex-row items-center justify-between bg-slate-50 px-2.5 py-2 rounded-xl border border-slate-200/80 active:bg-slate-100"
                      >
                        <View className="flex-row items-center flex-1 mr-2">
                          <View className="w-7 h-7 rounded-full bg-blue-100 items-center justify-center mr-2 border border-blue-200 shrink-0">
                            <Truck size={12} color="#1d4ed8" />
                          </View>
                          <View className="flex-1">
                            <Text className="text-slate-900 font-bold text-xs" numberOfLines={1}>
                              {formatStaffName(r.name, 'Rider')}
                            </Text>
                            <Text
                              className={`text-[10px] mt-0.5 ${
                                counts.total > 0 ? 'text-blue-700 font-semibold' : 'text-slate-400 font-medium'
                              }`}
                              numberOfLines={1}
                            >
                              {breakdown}
                            </Text>
                          </View>
                        </View>

                        <View className="flex-row items-center gap-1 shrink-0">
                          {counts.total > 0 ? (
                            <View className="bg-blue-100 border border-blue-200 px-2 py-0.5 rounded-full">
                              <Text className="text-blue-800 font-extrabold text-[10px]">
                                {counts.total} {counts.total === 1 ? 'Order' : 'Orders'}
                              </Text>
                            </View>
                          ) : (
                            <View className="bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                              <Text className="text-emerald-700 font-bold text-[10px]">Idle</Text>
                            </View>
                          )}
                          <ChevronRight size={12} color="#64748B" />
                        </View>
                      </TouchableOpacity>
                    );
                  })}

                  {roster.helpers.length === 0 && roster.riders.length === 0 && (
                    <View className="py-4 items-center justify-center bg-slate-50 rounded-xl border border-dashed border-slate-200">
                      <Text className="text-slate-400 text-[11px] font-medium">No staff currently clocked in</Text>
                    </View>
                  )}
                </View>
              </View>

              {/* Widget 3: Stage Timing Benchmarks with 1D / 7D / 15D / 30D Filter */}
              <View className="bg-white rounded-2xl p-3.5 border border-slate-200/90 mb-3 shadow-2xs">
                <View className="flex-row items-center justify-between mb-2.5">
                  <View className="flex-row items-center">
                    <Timer size={13} color="#994bff" className="mr-1.5" />
                    <Text className="text-slate-900 font-extrabold text-xs">Stage Timing Benchmarks</Text>
                  </View>
                  <View className="flex-row items-center gap-1 bg-slate-100 p-0.5 rounded-lg">
                    {(['1d', '7d', '15d', '30d'] as const).map(f => (
                      <TouchableOpacity
                        key={f}
                        onPress={() => setBenchmarkFilter(f)}
                        className={`px-1.5 py-0.5 rounded ${benchmarkFilter === f ? 'bg-white shadow-2xs' : ''}`}
                      >
                        <Text className={`text-[9px] font-bold uppercase ${benchmarkFilter === f ? 'text-purple-700' : 'text-slate-400'}`}>
                          {f}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
                <View className="flex-row flex-wrap gap-1.5">
                  {stageBenchmarks.stages.map(s => {
                    const displayVal = s.completedAvg !== null ? `${s.completedAvg}m` : '—';
                    const isAboveTarget = s.completedAvg !== null && s.completedAvg > s.target;
                    const isWithinTarget = s.completedAvg !== null && s.completedAvg <= s.target;

                    return (
                      <View key={s.key} className={`flex-1 min-w-[60px] p-1.5 rounded-xl border items-center ${
                        isAboveTarget
                          ? 'bg-amber-50/70 border-amber-200'
                          : isWithinTarget
                          ? 'bg-emerald-50/60 border-emerald-200'
                          : 'bg-slate-50 border-slate-100'
                      }`}>
                        <Text className="text-slate-400 text-[9px] font-bold uppercase">{s.label}</Text>

                        <Text className={`font-black text-xs mt-0.5 ${
                          isAboveTarget ? 'text-amber-800' : isWithinTarget ? 'text-emerald-800' : 'text-slate-400'
                        }`}>
                          {displayVal}
                        </Text>

                        <Text className="text-slate-400 text-[8px] mt-0.5">
                          {s.completedCount > 0 ? `${s.completedCount} ord` : `${s.target}m tgt`}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {/* Pickup & Delivery Benchmarks */}
                <View className="flex-row gap-1.5 mt-2 pt-2 border-t border-slate-100">
                  <View className="flex-1 bg-blue-50/70 rounded-xl p-2 border border-blue-200 items-center">
                    <View className="flex-row items-center gap-1">
                      <Truck size={9} color="#2563eb" />
                      <Text className="text-blue-600 text-[9px] font-bold uppercase">Pickup</Text>
                    </View>
                    <Text className="font-black text-xs text-blue-800 mt-0.5">
                      {stageBenchmarks.pickupAvg !== null ? `${stageBenchmarks.pickupAvg}m` : '—'}
                    </Text>
                    <Text className="text-blue-500 text-[8px] mt-0.5">
                      {stageBenchmarks.pickupCount > 0 ? `${stageBenchmarks.pickupCount} ord` : 'no data'}
                    </Text>
                  </View>
                  <View className="flex-1 bg-emerald-50/70 rounded-xl p-2 border border-emerald-200 items-center">
                    <View className="flex-row items-center gap-1">
                      <CheckCircle2 size={9} color="#059669" />
                      <Text className="text-emerald-600 text-[9px] font-bold uppercase">Delivery</Text>
                    </View>
                    <Text className="font-black text-xs text-emerald-800 mt-0.5">
                      {stageBenchmarks.deliveryAvg !== null ? `${stageBenchmarks.deliveryAvg}m` : '—'}
                    </Text>
                    <Text className="text-emerald-500 text-[8px] mt-0.5">
                      {stageBenchmarks.deliveryCount > 0 ? `${stageBenchmarks.deliveryCount} ord` : 'no data'}
                    </Text>
                  </View>
                </View>
              </View>

              {/* Widget 4: Auto-Assignment Rules (managed dynamically in Settings) */}
              <View className="bg-bgSurface rounded-2xl p-3.5 border border-white/10 shadow-2xs">
                <View className="flex-row items-center justify-between mb-1.5">
                  <View className="flex-row items-center">
                    <Zap size={13} color="#994BFF" className="mr-1.5" />
                    <Text className="text-textPrimary text-xs font-extrabold tracking-tight">
                      Auto-Assignment Rules
                    </Text>
                  </View>
                  <View className="bg-emerald-500/15 border border-emerald-400/30 px-2 py-0.5 rounded-full">
                    <Text className="text-emerald-300 font-bold text-[9px] uppercase">Dynamic</Text>
                  </View>
                </View>
                <Text className="text-textSecondary text-[11px] leading-4 mb-2.5">
                  Stage-to-staff routing rules are configured live in Settings and automatically apply to new floor tasks.
                </Text>
                <TouchableOpacity
                  onPress={() => (navigation as any).navigate('Settings')}
                  activeOpacity={0.85}
                  className="bg-bgSurfaceLight border border-white/10 rounded-xl px-3 py-2 flex-row items-center justify-between active:opacity-80"
                >
                  <View className="flex-row items-center gap-1.5">
                    <SlidersHorizontal size={13} color="#994BFF" />
                    <Text className="text-textPrimary font-bold text-xs">Open Settings</Text>
                  </View>
                  <ChevronRight size={14} color="#94A3B8" />
                </TouchableOpacity>
              </View>

            </View>

          </View>

        </View>
      </ScrollView>

      <SupervisorHelperTasksModal
        visible={!!selectedRosterHelper}
        helper={selectedRosterHelper}
        tasks={selectedHelperTasks}
        onClose={() => setSelectedRosterHelper(null)}
        onSelectOrder={(orderId, processId) => {
          setSelectedRosterHelper(null);
          navigation.navigate('OrderDetail', { orderId, processId });
        }}
      />

      <SupervisorRiderRouteModal
        visible={!!selectedRosterRider}
        rider={selectedRosterRider}
        orders={orders}
        onClose={() => setSelectedRosterRider(null)}
        onOpenOrder={(orderId) => navigation.navigate('OrderDetail', { orderId })}
      />

      <Modal visible={showRecordSheet} animationType="slide" onRequestClose={() => setShowRecordSheet(false)}>
        <OperationsRecordSheet onClose={() => setShowRecordSheet(false)} />
      </Modal>

      <Modal visible={showWorkloadSheet} animationType="slide" onRequestClose={() => setShowWorkloadSheet(false)}>
        <FloorWorkloadSheet
          onClose={() => setShowWorkloadSheet(false)}
          onOpenOrder={(orderId, processId) => {
            setShowWorkloadSheet(false);
            navigation.navigate('OrderDetail', { orderId, processId });
          }}
        />
      </Modal>

      <AssignRiderModal
        visible={showCardAssignRider}
        onClose={() => setShowCardAssignRider(false)}
        onAssign={async (riderId) => {
          const res = await useOpsProcessStore.getState().assignTaskToRider(cardAssignOrderId, cardAssignUserId, riderId, cardAssignIsDelivery);
          if (!res.ok) console.warn('assignTaskToRider failed:', res.error);
        }}
        orderId={cardAssignOrderId}
        isDelivery={cardAssignIsDelivery}
      />
    </SafeAreaView>
  );
}

