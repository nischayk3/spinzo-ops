import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, Linking } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft, Phone, MessageCircle } from 'lucide-react-native';
import { db, collection, collectionGroup, getDocs, query, where, limit } from '../../config/firebase';
import { useOrderFeedStore } from '../../store/orderFeedStore';
import { customerIndex, FeedOrder, parseOrderTokens } from '../../utils/orderFeed';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/RootNavigator';

type Props = NativeStackScreenProps<RootStackParamList, 'CustomerDetail'>;

const digitsLast10 = (p?: string): string => {
  if (!p) return '';
  const d = p.replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
};

const parseCustomerOrderDoc = (d: any, fallbackUserId: string, fallbackPhone: string): FeedOrder => {
  const data = (d.data() || {}) as any;
  const userId = data.userId || (d.ref?.parent?.parent as any)?.id || fallbackUserId;
  return {
    id: d.id,
    userId,
    vendorId: data.vendorId,
    status: data.status,
    customerName: data.customerName || data.userName,
    customerPhone: data.customerPhone || data.userPhone || fallbackPhone,
    items: data.items || [],
    totalAmount: data.totalAmount || data.billDetails?.total || data.cartTotal,
    billDetails: data.billDetails,
    paymentStatus: data.paymentStatus || data.paymentMethod,
    paymentMode: data.paymentMode || data.paymentMethod,
    tokenNumber: data.tokenNumber,
    tokens: data.tokens,
    deliveryDate: data.deliveryDate,
    deliveryTime: data.deliveryTime,
    deliveredAt: data.deliveredAt || data.deliveryCompletedAt || data.opsDetails?.deliveredAt,
    pickedUpAt: data.pickedUpAt || data.pickupCompletedAt || data.opsDetails?.pickedUpAt,
    updatedAt: data.updatedAt,
    createdAt: data.createdAt,
  };
};

export function CustomerDetailScreen({ route, navigation }: Props) {
  const { phone } = route.params;
  const paramUserId = (route.params as { phone: string; userId?: string }).userId;
  const orders = useOrderFeedStore(s => s.orders);
  const historicalOrders = useOrderFeedStore(s => s.historicalOrders);

  const [fetchedOrders, setFetchedOrders] = useState<FeedOrder[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const targetDigits = useMemo(() => digitsLast10(phone), [phone]);

  // Resolve customer's userId from route params or any matching live/cached order
  const resolvedUserId = useMemo(() => {
    if (paramUserId) return paramUserId;
    const matchOrder = (o: FeedOrder) => {
      if (!o.userId) return false;
      if (o.customerPhone === phone) return true;
      return Boolean(targetDigits && digitsLast10(o.customerPhone) === targetDigits);
    };
    const found = orders.find(matchOrder) || historicalOrders.find(matchOrder);
    return found?.userId || null;
  }, [paramUserId, orders, historicalOrders, phone, targetDigits]);

  // Directly fetch the customer's full order history (including past delivered/cancelled orders)
  useEffect(() => {
    let cancelled = false;
    setLoadingHistory(true);

    (async () => {
      try {
        let uid = resolvedUserId;
        const collected = new Map<string, FeedOrder>();

        // If userId isn't known yet from live/cached orders, discover it via bounded indexed phone query
        if (!uid && phone) {
          const phoneQ = query(
            collectionGroup(db, 'orders'),
            where('customerPhone', '==', phone),
            limit(50)
          );
          const phoneSnap = await getDocs(phoneQ);
          if (cancelled) return;
          phoneSnap.forEach((d) => {
            if (!d.ref.path.startsWith('users/')) return;
            const parsed = parseCustomerOrderDoc(d, '', phone);
            collected.set(parsed.id, parsed);
            if (!uid && parsed.userId) uid = parsed.userId;
          });
        }

        // Direct indexed subcollection read for this customer's complete order history
        if (uid) {
          const userOrdersSnap = await getDocs(collection(db, 'users', uid, 'orders'));
          if (cancelled) return;
          userOrdersSnap.forEach((d) => {
            const parsed = parseCustomerOrderDoc(d, uid!, phone);
            collected.set(parsed.id, parsed);
          });
        }

        if (!cancelled) {
          setFetchedOrders(Array.from(collected.values()));
        }
      } catch (err) {
        console.warn('[CustomerDetail] Failed to load customer order history:', err);
      } finally {
        if (!cancelled) setLoadingHistory(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [resolvedUserId, phone]);

  // Merge fetched customer history + session historicalOrders + live orders (deduped by id, live wins)
  const customer = useMemo(() => {
    const merged = new Map<string, FeedOrder>();
    const matchesCustomer = (o: FeedOrder) => {
      if (resolvedUserId && o.userId === resolvedUserId) return true;
      if (o.customerPhone === phone) return true;
      return Boolean(targetDigits && digitsLast10(o.customerPhone) === targetDigits);
    };

    for (const o of fetchedOrders) {
      merged.set(o.id, { ...o, customerPhone: phone });
    }
    for (const o of historicalOrders) {
      if (matchesCustomer(o)) {
        merged.set(o.id, { ...o, customerPhone: phone });
      }
    }
    for (const o of orders) {
      if (matchesCustomer(o)) {
        merged.set(o.id, { ...o, customerPhone: phone });
      }
    }

    const idx = customerIndex(Array.from(merged.values()));
    return idx.get(phone) || null;
  }, [fetchedOrders, historicalOrders, orders, phone, resolvedUserId, targetDigits]);

  if (!customer) {
    if (loadingHistory) {
      return (
        <SafeAreaView className="flex-1 bg-gray-50 items-center justify-center">
          <ActivityIndicator size="large" color="#994bff" />
        </SafeAreaView>
      );
    }
    return (
      <SafeAreaView className="flex-1 bg-gray-50">
        <View className="px-6 pt-4 pb-4 flex-row items-center justify-between bg-white border-b border-gray-100">
          <TouchableOpacity onPress={() => navigation.goBack()} className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
            <ArrowLeft size={20} color="#64748b" />
          </TouchableOpacity>
          <Text className="text-gray-900 font-bold text-lg">Customer</Text>
          <View style={{ width: 40 }} />
        </View>
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-gray-500 font-semibold text-sm">No orders found for {phone}.</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-gray-50">
      <View className="px-6 pt-4 pb-4 flex-row items-center justify-between bg-white border-b border-gray-100">
        <TouchableOpacity onPress={() => navigation.goBack()} className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
          <ArrowLeft size={20} color="#64748b" />
        </TouchableOpacity>
        <Text className="text-gray-900 font-bold text-lg">Customer</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        <View className="bg-white rounded-2xl p-5 shadow-sm border border-gray-100 mb-6">
          <Text className="text-gray-900 text-2xl font-bold mb-1">{customer.name}</Text>
          <Text className="text-gray-500 text-sm mb-4">{customer.phone}</Text>
          <View className="flex-row gap-3 mb-4">
            <TouchableOpacity onPress={() => Linking.openURL(`tel:${customer.phone}`)} className="flex-1 h-12 bg-purple-50 rounded-xl items-center justify-center flex-row border border-purple-200">
              <Phone size={16} color="#994bff" className="mr-2" />
              <Text className="text-purple-700 font-bold">Call</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                const p = customer.phone.replace(/\D/g, '');
                const fp = p.startsWith('91') ? p : `91${p}`;
                Linking.openURL(`https://wa.me/${fp}`);
              }}
              className="flex-1 h-12 bg-green-50 rounded-xl items-center justify-center flex-row border border-green-200"
            >
              <MessageCircle size={16} color="#22c55e" className="mr-2" />
              <Text className="text-green-700 font-bold">WhatsApp</Text>
            </TouchableOpacity>
          </View>
          <View className="flex-row justify-between px-4 py-3 bg-gray-50 rounded-xl">
            <View className="items-center">
              <Text className="text-gray-900 font-bold text-xl">{customer.totalOrders}</Text>
              <Text className="text-gray-500 text-xs">Orders</Text>
            </View>
            <View className="items-center">
              <Text className="text-gray-900 font-bold text-xl">₹{customer.totalRevenue}</Text>
              <Text className="text-gray-500 text-xs">Revenue</Text>
            </View>
          </View>
        </View>

        <View className="flex-row items-center justify-between mb-4">
          <Text className="text-gray-900 font-bold text-base">Order History</Text>
          {loadingHistory && <ActivityIndicator size="small" color="#994bff" />}
        </View>
        {customer.orders.map((o) => {
          const statusLabel = (o.status || '').replace(/_/g, ' ');
          return (
            <TouchableOpacity
              key={o.orderId}
              onPress={() => navigation.navigate('OrderDetail', { orderId: o.orderId })}
              className="bg-white rounded-2xl p-4 border border-gray-100 mb-3"
            >
              <View className="flex-row justify-between items-center mb-2">
                <Text className="text-gray-900 font-bold text-lg">#{o.orderId.slice(-6).toUpperCase()}</Text>
                <Text className="text-gray-500 text-sm uppercase font-bold">{statusLabel}</Text>
              </View>
              <Text className="text-gray-500 text-sm mb-1">₹{o.total}</Text>
              {(() => {
                const chips = parseOrderTokens(o.tokens, o.tokenNumber, o.items);
                if (chips.length === 0) return null;
                return (
                  <View className="flex-row flex-wrap gap-1 mb-1">
                    {chips.map((c, i) => (
                      <View key={i} className="bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                        <Text className="text-amber-800 font-bold text-xs">
                          Token #{c.token}{c.serviceLabel ? ` · ${c.serviceLabel}` : ''}
                        </Text>
                      </View>
                    ))}
                  </View>
                );
              })()}
              {o.items && o.items.length > 0 && (
                <Text className="text-gray-400 text-xs" numberOfLines={1}>
                  {o.items.map((i: any) => `${i.serviceName || i.serviceType}`).join(', ')}
                </Text>
              )}
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}