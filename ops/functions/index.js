const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, onRequest } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
let initializeFirestore = null;
try {
  ({ initializeFirestore } = require('firebase-admin/firestore'));
} catch (_) {
  initializeFirestore = null;
}
const { pickRider, pickupGuard, normalizePhone, isAwaitingPickup, taskTransition, opsStepsForOrder, isProductionStep, firstProductionStep, parseGarmentQr, generateLabels, stepsForServiceType, splitOrderIntoServices, SERVICE_LABELS, checkPaymentGate, IRONING_PRIORITY_PHONES, isIroningEligible, isHelperAllowedForStage, extractHelperRulesFromDoc, isWashRequiringService, getOccupiedMachines, selectHelperForStage, getTodayDateString, isDeliveryDueToday, isSlotDueForDispatch, isStaffAvailableForAutoAssign, isOrderEditable, applyExpressPricing, isMachineNudgeDue, isMachineUnloadNudgeDue, isHandsOnStageNudgeDue, washerChemicalNudgeDue, resolveToken, extractCleanTokens, extractCleanTokenNumber, formatTokenForHindiSpeech, buildHindiVoicePrompt, isOrderUpdateGpsOrTimestampOnly, classifyOpsProcessUpdate, needsPickupRiderOrderSync, needsDeliveryRiderOrderSync, extractBearerToken, isAuthorizedAdminOrSupervisor, generateBundleLabels } = require('./dispatch');

// Shared Cloud Run Gen 2 option presets:
// - concurrency > 1 (e.g. 80) REQUIRES cpu >= 1.
// - cpu: 0.25 triggers/crons MUST set concurrency: 1.
const LEGACY_CALLABLE_OPTS = {
  region: 'us-central1',
  cpu: 1,
  memory: '256MiB',
  concurrency: 80,
  cors: true,
  invoker: 'public',
};

const ASIA_CALLABLE_OPTS = {
  region: 'asia-south1',
  cpu: 1,
  memory: '256MiB',
  concurrency: 80,
  cors: true,
  invoker: 'public',
};

const ASIA_HOT_CALLABLE_OPTS = {
  ...ASIA_CALLABLE_OPTS,
  minInstances: 1,
};

const ASIA_TRIGGER_OPTS = {
  region: 'asia-south1',
  cpu: 0.25,
  memory: '256MiB',
  concurrency: 1,
};

// Which steps a role may claim/start. Supervisors/admins bypass.
// Consults dynamic config/helperAssignmentRules when provided; falls back to default eligibility.
function stageRoleGate(step, role, phone, helperRules = null) {
  if (role === 'supervisor' || role === 'admin') return true;
  if (role !== 'helper' && role !== 'iron') return false;
  if (phone) {
    return isHelperAllowedForStage(phone, step, helperRules);
  }
  return step !== 'getting_ironed';
}

const app = admin.initializeApp();
let db;
if (typeof initializeFirestore === 'function') {
  try {
    db = initializeFirestore(app, { preferRest: true, ignoreUndefinedProperties: true });
  } catch (initErr) {
    console.warn('[init] initializeFirestore(preferRest) failed, falling back to admin.firestore():', initErr?.message || initErr);
    db = admin.firestore();
    db.settings({ ignoreUndefinedProperties: true });
  }
} else {
  db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });
}
const TS = () => admin.firestore.FieldValue.serverTimestamp();

async function loadHelperAssignmentRules() {
  try {
    const snap = await db.doc('config/helperAssignmentRules').get();
    return snap.exists ? extractHelperRulesFromDoc(snap.data()) : null;
  } catch (err) {
    console.warn('[loadHelperAssignmentRules] Failed reading config/helperAssignmentRules:', err);
    return null;
  }
}

async function resolveProcessTokenFallback(procData) {
  const rawToken = (procData && procData.tokenNumber) || '';
  const rawMap = (procData && procData.tokens) || null;
  if (extractCleanTokenNumber(rawToken, rawMap)) {
    return { tokenNumber: rawToken, tokensMap: rawMap };
  }
  const uid = procData && procData.userId;
  const oid = (procData && (procData.parentOrderId || procData.orderId)) || '';
  if (uid && oid) {
    try {
      const oSnap = await db.doc(`users/${uid}/orders/${oid}`).get();
      if (oSnap.exists) {
        const od = oSnap.data() || {};
        return {
          tokenNumber: od.tokenNumber || '',
          tokensMap: od.tokens || null,
        };
      }
    } catch (err) {
      console.warn(`[resolveProcessTokenFallback] Failed reading order ${oid}:`, err);
    }
  }
  return { tokenNumber: rawToken, tokensMap: rawMap };
}

async function resolveOrderBundleInfo(orderId, orderData) {
  let sum = 0;
  const bundleLabels = [];
  try {
    let procDocs = [];
    const parentSnap = await db.collection('ops_process')
      .where('parentOrderId', '==', orderId)
      .get();
    if (!parentSnap.empty) {
      procDocs = parentSnap.docs;
    } else {
      const legacySnap = await db.doc(`ops_process/${orderId}`).get();
      if (legacySnap.exists) {
        procDocs = [legacySnap];
      }
    }

    for (const doc of procDocs) {
      const p = doc.data();
      const pk = p && p.stages && p.stages.packaging;
      if (!pk) continue;
      const bCount = Number(pk.qualityProof?.bundles ?? pk.bundleCount) || 0;
      if (bCount > 0) sum += bCount;
      if (Array.isArray(pk.bundleLabels) && pk.bundleLabels.length > 0) {
        bundleLabels.push(...pk.bundleLabels);
      }
    }
  } catch (err) {
    console.warn(`[resolveOrderBundleInfo] Failed reading ops_process for ${orderId}:`, err);
  }

  const bundleCount =
    Number(orderData?.packagingProof?.bundles) ||
    Number(orderData?.opsDetails?.bundles) ||
    Number(orderData?.opsDetails?.packagingProof?.bundles) ||
    sum ||
    1;

  return { bundleCount, bundleLabels };
}

// Generate a random 4-digit OTP (matching production Livfresh generateOTP).
function generateOTP() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function pickupAddressFromOrder(order) {
  const a = order && order.address;
  if (!a) return '';
  if (typeof a === 'string') return a;
  return a.formattedAddress || a.address || a.fullAddress || a.line1 || [a.houseNumber, a.building, a.street, a.area, a.city].filter(Boolean).join(', ') || '';
}

function toValidCoordNum(val) {
  if (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) > 0.0001) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n) && Math.abs(n) > 0.0001) return n;
  }
  return null;
}

function extractLatitudeFromOrder(order) {
  if (!order) return null;
  const a = order.address && typeof order.address === 'object' ? order.address : null;
  const loc = order.location && typeof order.location === 'object' ? order.location : null;
  const candidates = [order.latitude, order.lat, a && a.latitude, a && a.lat, loc && loc.latitude, loc && loc.lat];
  for (const c of candidates) {
    const n = toValidCoordNum(c);
    if (n !== null && n >= -90 && n <= 90) return n;
  }
  return null;
}

function extractLongitudeFromOrder(order) {
  if (!order) return null;
  const a = order.address && typeof order.address === 'object' ? order.address : null;
  const loc = order.location && typeof order.location === 'object' ? order.location : null;
  const candidates = [order.longitude, order.lng, a && a.longitude, a && a.lng, loc && loc.longitude, loc && loc.lng];
  for (const c of candidates) {
    const n = toValidCoordNum(c);
    if (n !== null && n >= -180 && n <= 180) return n;
  }
  return null;
}

function extractGeoFromOrder(order) {
  if (!order) return null;
  const lat = extractLatitudeFromOrder(order);
  const lng = extractLongitudeFromOrder(order);
  if (lat === null || lng === null) return null;
  return { lat, lng };
}

function nonEmptyItems(primary, fallback) {
  if (Array.isArray(primary) && primary.length > 0) return primary;
  if (Array.isArray(fallback) && fallback.length > 0) return fallback;
  return [];
}

function isOrderExpress(order) {
  if (!order) return false;
  if (order.isExpress === true || order.turnaroundMode === 'express_6_8h') return true;
  if (order.pickupDetails && order.pickupDetails.isExpress === true) return true;
  if (order.pickupSlot && order.pickupSlot.isExpress === true) return true;
  if (order.billDetails && order.billDetails.isExpress === true) return true;
  if (Array.isArray(order.items) && order.items.some((i) => i && i.isExpress === true)) return true;
  return false;
}

/**
 * Send high-priority FCM data message to staff member's device for native overlay/heads-up alert.
 * Payload MUST be DATA-ONLY (no top-level notification object) to ensure Android wakes up onMessageReceived in background.
 */
async function sendFCMOrderAssignment({
  staffId,
  orderId,
  taskType = 'pickup',
  customerName = '',
  address = '',
  slot = '',
  isInstant = false,
  stepName = '',
  step = '',
  assignedBySupervisor = false,
  isSupervisorOverride = false,
  tokenNumber = '',
  tokensMap = null,
  voiceText = '',
}) {
  if (!staffId) return;
  try {
    const staffDoc = await db.doc(`ops_staff/${staffId}`).get();
    if (!staffDoc.exists) {
      console.log(`[FCM] Staff doc not found for: ${staffId}`);
      return;
    }
    const staffData = staffDoc.data();
    const effectiveSupervisorOverride = Boolean(isSupervisorOverride || assignedBySupervisor);
    // Never push order alerts to clocked-out staff; only supervisor overrides may alert on-break staff.
    if (staffData.onShift !== true) {
      console.log(`[FCM] Skipping assignment push to off-shift staff ${staffId}`);
      return;
    }
    if (!effectiveSupervisorOverride && !isStaffAvailableForAutoAssign(staffData)) {
      console.log(`[FCM] Skipping auto-assignment push to on-break staff ${staffId}`);
      return;
    }
    const fcmToken = staffData.fcmToken;
    if (!fcmToken) {
      console.log(`[FCM] Staff ${staffId} has no fcmToken registered`);
      return;
    }

    const resolvedStep = step || stepName || '';
    const cleanToken = extractCleanTokenNumber(tokenNumber, tokensMap);
    const taskTypeLower = String(taskType || '').toLowerCase();
    const kind =
      taskType === 'step'
        ? 'helper_assignment'
        : taskTypeLower.includes('delivery')
        ? 'delivery'
        : 'pickup';
    const isExpressTask =
      taskTypeLower.includes('express') ||
      String(slot || '').toLowerCase().includes('express') ||
      (kind === 'delivery' && Boolean(isInstant));
    const computedVoiceText =
      voiceText ||
      buildHindiVoicePrompt({
        kind,
        step: resolvedStep,
        tokenNumber,
        tokensMap,
        isExpress: isExpressTask,
      });

    const message = {
      token: fcmToken,
      data: {
        type: 'order_assignment',
        orderId: String(orderId || ''),
        taskType: String(taskType || 'pickup'),
        customerName: String(customerName || ''),
        address: String(address || ''),
        slot: String(slot || ''),
        isInstant: String(isInstant ? 'true' : 'false'),
        stepName: String(stepName || resolvedStep || ''),
        step: String(resolvedStep || ''),
        assignedBySupervisor: effectiveSupervisorOverride ? 'true' : 'false',
        isSupervisorOverride: effectiveSupervisorOverride ? 'true' : 'false',
        tokenNumber: String(cleanToken || ''),
        voiceText: String(computedVoiceText || ''),
      },
      android: {
        priority: 'high',
        ttl: 300 * 1000,
      },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { 'content-available': 1, sound: 'default' } },
      },
    };

    const response = await admin.messaging().send(message);
    console.log(`[FCM] Sent assignment push to ${staffId} for #${orderId}:`, response);
  } catch (err) {
    console.error(`[FCM] Failed to send assignment push to ${staffId}:`, err);
    if (
      err?.code === 'messaging/registration-token-not-registered' ||
      err?.code === 'messaging/invalid-registration-token'
    ) {
      db.doc(`ops_staff/${staffId}`)
        .update({ fcmToken: admin.firestore.FieldValue.delete() })
        .catch(() => {});
    }
  }
}

/**
 * Send high-priority FCM stage nudge message to staff member's device.
 * Triggers native overlay / heads-up alert outside the app even when app is closed.
 */
async function sendFCMStageNudge({
  staffId,
  orderId,
  title = 'Washing Status Check',
  message = 'Are you still doing pre-stain treatment, or ready to load and start the washer?',
  step = 'getting_washed',
  phase = 'accepted',
  actionLabel = 'START WASHER',
  tokenNumber = '',
  tokensMap = null,
  voiceText = '',
  isSupervisorOverride = false,
}) {
  if (!staffId) return;
  try {
    const staffDoc = await db.doc(`ops_staff/${staffId}`).get();
    if (!staffDoc.exists) {
      console.log(`[FCM] Staff doc not found for: ${staffId}`);
      return;
    }
    const staffData = staffDoc.data();
    if (staffData.onShift !== true) {
      console.log(`[FCM] Skipping stage nudge to off-shift staff ${staffId}`);
      return;
    }
    if (!isSupervisorOverride && !isStaffAvailableForAutoAssign(staffData)) {
      console.log(`[FCM] Skipping stage nudge to on-break staff ${staffId}`);
      return;
    }
    const fcmToken = staffData.fcmToken;
    if (!fcmToken) {
      console.log(`[FCM] Staff ${staffId} has no fcmToken registered`);
      return;
    }

    const cleanToken = extractCleanTokenNumber(tokenNumber, tokensMap);
    const computedVoiceText =
      voiceText ||
      buildHindiVoicePrompt({
        kind: phase === 'idle_alert' ? 'idle_alert' : 'nudge',
        step,
        phase,
        tokenNumber,
        tokensMap,
      });

    const payload = {
      token: fcmToken,
      data: {
        type: 'stage_nudge',
        taskType: 'stage_nudge',
        orderId: String(orderId || ''),
        customerName: String(title || ''),
        title: String(title || ''),
        address: String(message || ''),
        stepName: String(actionLabel || 'START MACHINE'),
        step: String(step || ''),
        phase: String(phase || 'accepted'),
        isSupervisorOverride: isSupervisorOverride ? 'true' : 'false',
        tokenNumber: String(cleanToken || ''),
        voiceText: String(computedVoiceText || ''),
      },
      android: {
        priority: 'high',
        ttl: 300 * 1000,
      },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { 'content-available': 1, sound: 'default' } },
      },
    };

    const response = await admin.messaging().send(payload);
    console.log(`[FCM] Sent stage nudge push to ${staffId} for #${orderId} (${step}_${phase}):`, response);
  } catch (err) {
    console.error(`[FCM] Failed to send stage nudge push to ${staffId}:`, err);
    if (
      err?.code === 'messaging/registration-token-not-registered' ||
      err?.code === 'messaging/invalid-registration-token'
    ) {
      db.doc(`ops_staff/${staffId}`)
        .update({ fcmToken: admin.firestore.FieldValue.delete() })
        .catch(() => {});
    }
  }
}

async function selectRider(orderGeo = null, preloaded = null) {
  // Authorized rider phones from the roster + on-shift riders (fetched in parallel unless preloaded).
  let rosterPhones = preloaded && preloaded.rosterPhones ? preloaded.rosterPhones : null;
  let candidates = [];

  if (preloaded && Array.isArray(preloaded.onShiftRiders)) {
    if (!rosterPhones) {
      const rosterSnap = await db.doc('config/opsStaff').get();
      rosterPhones = rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {};
    }
    candidates = preloaded.onShiftRiders.map((d) => ({
      uid: d.uid,
      phone: d.phone || '',
      onShift: d.onShift === true,
      onBreak: d.onBreak === true,
      attendanceStatus: d.attendanceStatus || 'working',
      shiftStartAt: d.shiftStartAt && typeof d.shiftStartAt.toMillis === 'function' ? d.shiftStartAt.toMillis() : (typeof d.shiftStartAt === 'number' ? d.shiftStartAt : 0),
      lastLocation: d.lastLocation || null,
      location: d.location || null,
    }));
  } else {
    const [rosterSnap, riders] = await Promise.all([
      rosterPhones ? Promise.resolve(null) : db.doc('config/opsStaff').get(),
      db.collection('ops_staff').where('role', '==', 'rider').get(),
    ]);
    if (!rosterPhones) {
      rosterPhones = rosterSnap && rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {};
    }
    for (const doc of riders.docs) {
      const d = doc.data();
      if (!isStaffAvailableForAutoAssign(d)) continue;
      candidates.push({
        uid: doc.id,
        phone: d.phone || '',
        onShift: d.onShift === true,
        onBreak: d.onBreak === true,
        attendanceStatus: d.attendanceStatus || 'working',
        shiftStartAt: d.shiftStartAt && typeof d.shiftStartAt.toMillis === 'function' ? d.shiftStartAt.toMillis() : 0,
        lastLocation: d.lastLocation || null,
        location: d.location || null,
      });
    }
  }
  if (candidates.length === 0) return null;

  // Bounded active-only queries using composite indexes (assignee ASC, status ASC), parallelized across candidates.
  const taskCounts = {};
  const riderStopCoords = {};
  await Promise.all(
    candidates.map(async (c) => {
      const [pickupTasks, deliveryTasks] = await Promise.all([
        db.collection('ops_tasks')
          .where('assignee', '==', c.uid)
          .where('status', 'in', ['pending', 'assigned', 'in_transit_to_store'])
          .get(),
        db.collection('ops_delivery_tasks')
          .where('assignee', '==', c.uid)
          .where('status', 'in', ['pending', 'assigned', 'out_for_delivery'])
          .get(),
      ]);
      let pending = 0;
      const coords = [];
      pickupTasks.forEach((t) => {
        const td = t.data();
        if (td.status === 'pending' || td.status === 'assigned') {
          pending += 1;
          const geo = extractGeoFromOrder(td);
          if (geo) coords.push(geo);
        }
      });
      deliveryTasks.forEach((t) => {
        const td = t.data();
        if (td.status === 'pending' || td.status === 'assigned' || td.status === 'out_for_delivery') {
          pending += 1;
          const geo = extractGeoFromOrder(td);
          if (geo) coords.push(geo);
        }
      });
      taskCounts[c.uid] = pending;
      riderStopCoords[c.uid] = coords;
    })
  );

  return pickRider(candidates, taskCounts, rosterPhones, orderGeo, riderStopCoords);
}

function taskPayload(orderId, order, assignee, userId, vendorId) {
  const addr = pickupAddressFromOrder(order);
  const total = (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || 0;
  const isExpress = isOrderExpress(order);
  return {
    orderId,
    userId,
    vendorId,
    assignee,
    status: 'pending',
    customerName: (order && (order.customerName || order.userName)) || '',
    customerPhone: (order && (order.customerPhone || order.userPhone)) || '',
    pickupAddress: addr,
    pickupSlot: (order && order.pickupDetails) || null,
    isExpress,
    turnaroundMode: (order && order.turnaroundMode) || (isExpress ? 'express_6_8h' : 'standard_24_48h'),
    tokenNumber: (order && order.tokenNumber) || null,
    tokens: (order && order.tokens) || null,
    pickupOTP: (order && order.pickupOTP) || null,
    items: (order && Array.isArray(order.items) && order.items) || [],
    totalAmount: total,
    billDetails: (order && order.billDetails) || null,
    paymentStatus: (order && (order.paymentStatus || order.paymentMethod)) || 'pending',
    paymentMode: (order && (order.paymentMode || order.paymentMethod)) || '',
    notes: (order && (order.notes || order.instruction)) || '',
    latitude: extractLatitudeFromOrder(order),
    longitude: extractLongitudeFromOrder(order),
    assignedAt: TS(),
    createdAt: TS(),
  };
}

// Fires once per order (triggers only watch the user path, not the vendor mirror).
exports.autoAssignRider = onDocumentCreated({ document: 'users/{userId}/orders/{orderId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return; // doc deleted before delivery
  const orderId = event.params.orderId;
  const order = event.data.data();

  const isExpress = isOrderExpress(order);
  const rawPickupSlot = (order && (order.pickupDetails || order.pickup)) || null;
  const pickupSlot = rawPickupSlot && isExpress ? { ...rawPickupSlot, isExpress: true } : rawPickupSlot;
  const isDueForDispatch = isSlotDueForDispatch(pickupSlot || (isExpress ? { isExpress: true } : null), 20);
  const assignee = isDueForDispatch ? await selectRider(extractGeoFromOrder(order)) : null;
  const userId = event.params.userId;
  const vendorId = order.vendorId || 'default';
  const total = (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || 0;
  const payload = assignee
    ? { ...taskPayload(orderId, order, assignee, userId, vendorId), fcmSent: true }
    : {
        orderId,
        userId,
        vendorId,
        status: isDueForDispatch ? 'pending' : 'scheduled',
        customerName: (order && (order.customerName || order.userName)) || '',
        customerPhone: (order && (order.customerPhone || order.userPhone)) || '',
        pickupAddress: pickupAddressFromOrder(order),
        pickupSlot,
        isExpress,
        turnaroundMode: (order && order.turnaroundMode) || (isExpress ? 'express_6_8h' : 'standard_24_48h'),
        tokenNumber: (order && order.tokenNumber) || null,
        tokens: (order && order.tokens) || null,
        pickupOTP: (order && order.pickupOTP) || null,
        items: (order && Array.isArray(order.items) && order.items) || [],
        totalAmount: total,
        billDetails: (order && order.billDetails) || null,
        paymentStatus: (order && (order.paymentStatus || order.paymentMethod)) || 'pending',
        paymentMode: (order && (order.paymentMode || order.paymentMethod)) || '',
        notes: (order && (order.notes || order.instruction)) || '',
        latitude: extractLatitudeFromOrder(order),
        longitude: extractLongitudeFromOrder(order),
        createdAt: TS(),
      };

  // Atomic: re-read the task inside the tx so concurrent deliveries can't double-assign
  // or park an already-assigned order (triggers are at-least-once).
  await db.runTransaction(async (tx) => {
    const existing = await tx.get(db.doc(`ops_tasks/${orderId}`));
    if (existing.exists) return;
    const queueExists = (await tx.get(db.doc(`ops_queue/${orderId}`))).exists;
    if (queueExists) return;
    tx.set(assignee ? db.doc(`ops_tasks/${orderId}`) : db.doc(`ops_queue/${orderId}`), payload);
  });

  if (assignee) {
    const isInstant = Boolean(order && order.pickupDetails && order.pickupDetails.isInstant);
    const slot = isExpress
      ? `⚡ Express 6-8h${pickupSlot && pickupSlot.scheduledTime ? ` • ${pickupSlot.scheduledTime}` : ''}`
      : (order && order.pickupDetails && order.pickupDetails.type === 'instant')
      ? 'Instant Pickup'
      : (order && order.pickupDetails && order.pickupDetails.scheduledTime) || '';
    await sendFCMOrderAssignment({
      staffId: assignee,
      orderId,
      taskType: isExpress ? '⚡ Express Pickup (6-8h)' : (isInstant ? 'Instant Pickup' : 'Pickup'),
      customerName: (order && (order.customerName || order.userName)) || '',
      address: pickupAddressFromOrder(order),
      slot,
      isInstant: isInstant || isExpress,
      tokenNumber: (order && order.tokenNumber) || '',
      tokensMap: (order && order.tokens) || null,
    });

    // Dual-write rider details directly to customer's order doc for real-time app tracking
    try {
      const staffSnap = await db.doc(`ops_staff/${assignee}`).get();
      const staffData = staffSnap.exists ? staffSnap.data() : null;
      const rName = staffData?.name || 'SpinZo Pickup Partner';
      const rPhone = staffData?.phone || '';
      await db.doc(`users/${userId}/orders/${orderId}`).set({
        riderId: assignee,
        riderName: rName,
        riderPhone: rPhone,
        pickupRider: { id: assignee, name: rName, phone: rPhone },
      }, { merge: true });
    } catch (rSyncErr) {
      console.warn('[autoAssignRider] Sync rider to order failed:', rSyncErr);
    }
  } else if (!isDueForDispatch) {
    console.log(`[autoAssignRider] Order ${orderId} scheduled for later (${(pickupSlot && pickupSlot.scheduledDate) || ''} ${(pickupSlot && pickupSlot.scheduledTime) || ''}). Parked in ops_queue.`);
  }
});

// When a rider goes on shift, claim any parked orders.
exports.onShiftCatchUp = onDocumentUpdated({ document: 'ops_staff/{staffId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return; // doc deleted before delivery
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!after) return;
  const wentOnShift = before && before.onShift !== true && after.onShift === true;
  const returnedFromBreak =
    before &&
    after.onShift === true &&
    (before.onBreak === true || before.attendanceStatus === 'lunch' || before.attendanceStatus === 'short_break') &&
    after.onBreak !== true &&
    after.attendanceStatus !== 'lunch' &&
    after.attendanceStatus !== 'short_break';
  if ((!wentOnShift && !returnedFromBreak) || !isStaffAvailableForAutoAssign(after)) return;

  // Helper or Iron specialist went on shift: drain all waiting stage queues
  if (after.role === 'helper' || after.role === 'iron') {
    const helperUid = event.params.staffId;
    const helperName = after.name || '';
    try {
      await drainWaitingOpsQueues();
      console.log(`[onShiftCatchUp] Drained waiting ops queues for newly on-shift helper/iron specialist ${helperName}`);
    } catch (hErr) {
      console.error(`[onShiftCatchUp] Failed for helper ${helperUid}:`, hErr);
    }
    return;
  }

  if (after.role !== 'rider') return;

  // Reassign stale pickups: orders placed on a PREVIOUS day (or earlier) that are
  // still `pending` but whose original assignee is no longer on shift. This brings
  // scheduled pickups (e.g. placed 3 days ago for today) into the queue of the
  // rider(s) who are actually on shift now.
  const newRiderUid = event.params.staffId;
  const taskQuery = await db.collection('ops_tasks').where('status', 'in', ['pending', 'assigned']).limit(200).get();
  for (const taskDoc of taskQuery.docs) {
    const td = taskDoc.data();
    if (td.assignee === newRiderUid) continue;
    // If the original assignee is still on shift, leave it — don't steal their task.
    if (td.assignee) {
      const orig = await db.doc(`ops_staff/${td.assignee}`).get();
      if (orig.exists && orig.data().onShift === true) continue;
    }
    // ⚠️ STATE SYNC: don't re-point a pickup whose order has already progressed
    // past placed/confirmed (already picked up, processing, ready, …). Without
    // this, stale tasks are re-assigned to the newly on-shift rider.
    if (td.userId) {
      const orderSnap = await db.doc(`users/${td.userId}/orders/${taskDoc.id}`).get();
      if (orderSnap.exists && !isAwaitingPickup(orderSnap.data().status)) {
        await db.doc(`ops_tasks/${taskDoc.id}`).delete();
        continue;
      }
    }
    // Re-point the pending pickup to the newly on-shift rider.
    try {
      await db.doc(`ops_tasks/${taskDoc.id}`).update({
        assignee: newRiderUid,
        assignedBy: admin.firestore.FieldValue.delete(),
        fcmSent: true,
        assignedAt: TS(),
        acceptedAt: admin.firestore.FieldValue.delete(),
      });
      const isExp = isOrderExpress(td);
      const isInstant = Boolean(td.pickupSlot && td.pickupSlot.isInstant);
      const slot = isExp
        ? `⚡ Express 6-8h${td.pickupSlot && td.pickupSlot.scheduledTime ? ` • ${td.pickupSlot.scheduledTime}` : ''}`
        : (td.pickupSlot && td.pickupSlot.type === 'instant')
        ? 'Instant Pickup'
        : (td.pickupSlot && td.pickupSlot.scheduledTime) || '';
      await sendFCMOrderAssignment({
        staffId: newRiderUid,
        orderId: taskDoc.id,
        taskType: isExp ? '⚡ Express Pickup (6-8h)' : (isInstant ? 'Instant Pickup' : 'Pickup'),
        customerName: td.customerName || '',
        address: td.pickupAddress || '',
        slot,
        isInstant: isInstant || isExp,
        tokenNumber: td.tokenNumber || '',
        tokensMap: td.tokens || null,
      });
    } catch (err) {
      console.error(`onShiftCatchUp: reassign ${taskDoc.id} failed`, err);
    }
  }

  // Oldest parked orders first (top-level collection, single-field index — no composite index).
  const queue = await db.collection('ops_queue').orderBy('createdAt', 'asc').limit(50).get();
  const pending = queue.docs.filter((d) => {
    const entryData = d.data();
    if (entryData.manualHold === true || entryData.status === 'manual_hold') return false;
    if (entryData.status !== 'pending' && entryData.status !== 'scheduled') return false;
    const isExp = isOrderExpress(entryData);
    const slotForCheck = entryData.pickupSlot && isExp
      ? { ...entryData.pickupSlot, isExpress: true }
      : (entryData.pickupSlot || (isExp ? { isExpress: true } : null));
    return isSlotDueForDispatch(slotForCheck, 20);
  });

  for (const entry of pending) {
    const orderId = entry.id;
    const data = entry.data();
    try {
      const userId = data.userId;
      // ⚠️ STATE SYNC: only assign a parked pickup to a rider if the order is
      // STILL waiting for pickup. A parked order that has already transitioned out of
      // placed/confirmed (pickup_completed/processing/ready/...) must NOT be offered
      // as a new pickup. Without this, old orders flood the rider queue on shift start.
      if (userId) {
        const orderSnap = await db.doc(`users/${userId}/orders/${orderId}`).get();
        if (orderSnap.exists && !isAwaitingPickup(orderSnap.data().status)) {
          // Pickup already done or order progressed — drop the stale parked entry.
          await db.doc(`ops_queue/${orderId}`).delete();
          continue;
        }
      }
      const assignee = await selectRider(extractGeoFromOrder(data));
      if (!assignee) continue; // still no eligible rider; leave parked
      const isExp = isOrderExpress(data);
      await db.runTransaction(async (tx) => {
        const taskRef = db.doc(`ops_tasks/${orderId}`);
        const taskSnap = await tx.get(taskRef);
        if (taskSnap.exists) {
          tx.delete(entry.ref);
          return;
        }
        tx.set(taskRef, {
          orderId,
          userId: data.userId || null,
          vendorId: data.vendorId || null,
          assignee,
          status: 'pending',
          customerName: data.customerName || '',
          customerPhone: data.customerPhone || '',
          pickupAddress: data.pickupAddress || '',
          pickupSlot: data.pickupSlot || null,
          isExpress: isExp,
          turnaroundMode: data.turnaroundMode || (isExp ? 'express_6_8h' : 'standard_24_48h'),
          tokenNumber: data.tokenNumber || null,
          tokens: data.tokens || null,
          pickupOTP: data.pickupOTP || null,
          items: data.items || [],
          totalAmount: data.totalAmount || 0,
          paymentStatus: data.paymentStatus || 'pending',
          paymentMode: data.paymentMode || '',
          notes: data.notes || '',
          latitude: data.latitude || null,
          longitude: data.longitude || null,
          assignedAt: TS(),
          createdAt: data.createdAt || TS(),
        });
        tx.delete(entry.ref);
      });
    } catch (err) {
      console.error(`catch-up failed for ${orderId}`, err);
    }
  }

  // Also catch up any pending unassigned outbound delivery tasks
  try {
    const pendingDelSnap = await db.collection('ops_delivery_tasks')
      .where('status', 'in', ['pending', 'scheduled'])
      .limit(50)
      .get();

    for (const delDoc of pendingDelSnap.docs) {
      const delData = delDoc.data();
      if (delData.manualHold === true || delData.status === 'manual_hold') continue;
      if (delData.userId) {
        const orderSnap = await db.doc(`users/${delData.userId}/orders/${delDoc.id}`).get();
        if (orderSnap.exists && orderSnap.data().manualDeliveryHold === true) continue;
      }
      const isExp = isOrderExpress(delData);
      // Only assign if the customer HAS picked a slot (or Express order) AND that slot is due NOW
      if (!delData.assignee && (delData.deliveryDate || isExp) && isSlotDueForDispatch({ deliveryDate: delData.deliveryDate, deliveryTime: delData.deliveryTime, isExpress: isExp }, 20)) {
        const nowTs = TS();
        const rName = after.name || 'SpinZo Delivery Partner';
        const rPhone = after.phone || '';
        await delDoc.ref.update({
          assignee: newRiderUid,
          status: 'out_for_delivery',
          fcmSent: true,
          assignedAt: nowTs,
          acceptedAt: admin.firestore.FieldValue.delete(),
          updatedAt: nowTs,
        });
        if (delData.userId) {
          const orderPatch = {
            status: 'out_for_delivery',
            outForDeliveryAt: nowTs,
            deliveryRiderId: newRiderUid,
            deliveryRiderName: rName,
            deliveryRiderPhone: rPhone,
            deliveryRider: { id: newRiderUid, name: rName, phone: rPhone },
            riderId: newRiderUid,
            riderName: rName,
            updatedAt: nowTs,
          };
          await db.doc(`users/${delData.userId}/orders/${delDoc.id}`).set(orderPatch, { merge: true });
          const vId = delData.vendorId || 'default';
          await db.doc(`vendors/${vId}/orders/${delDoc.id}`).set(orderPatch, { merge: true });
        }
        await sendFCMOrderAssignment({
          staffId: newRiderUid,
          orderId: delDoc.id,
          taskType: isExp ? '⚡ Express Delivery (6-8h)' : 'delivery',
          customerName: delData.customerName || '',
          address: delData.deliveryAddress || '',
          slot: `${delData.deliveryDate || ''} ${delData.deliveryTime || ''}`.trim() || (isExp ? '⚡ Express 6-8h Priority' : ''),
          isInstant: isExp,
          tokenNumber: delData.tokenNumber || '',
          tokensMap: delData.tokens || null,
        });
        console.log(`[onShiftCatchUp] Assigned due delivery ${delDoc.id} (${delData.deliveryDate}) to newly on-shift rider ${newRiderUid}`);
      }
    }
  } catch (delErr) {
    console.error('[onShiftCatchUp] Failed assigning pending deliveries:', delErr);
  }
});

// Shift hours are dynamic (helpers/riders clock in and out explicitly via QR).
// Scheduled 11:30 PM force-logout removed.

// Max failed OTP attempts per order before verification is locked.
const MAX_OTP_ATTEMPTS = 5;

async function handleOpsStatusSync(request) {
  // --- Auth: must be a logged-in ops staff phone user with role rider or supervisor.
  const auth = request.auth;
  if (!auth) return { ok: false, error: 'unauthorized' };
  const phone = normalizePhone(auth.token && auth.token.phone_number);
  if (!phone) return { ok: false, error: 'unauthorized' };

  const rosterSnap = await db.doc('config/opsStaff').get();
  const rosterPhones = rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {};
  const role = rosterPhones[phone];
  if (role !== 'rider' && role !== 'supervisor') return { ok: false, error: 'unauthorized' };

  // --- Input validation.
  const data = request.data || {};
  const orderId = data.orderId;
  const action = data.action || 'verifyPickup'; // default to original behavior
  const otp = String(data.otp || '');
  const isDelivery = Boolean(data.isDelivery);

  if (!orderId || typeof orderId !== 'string') {
    return { ok: false, error: 'invalid_input' };
  }

  // --- Route by action ---
  if (action === 'acceptTask') {
    const rawId = String(orderId || '');
    const cleanId = rawId.includes('__') ? rawId.split('__')[0] : rawId;
    const taskId = String(data.taskId || '');

    const candidateIds = Array.from(new Set([rawId, cleanId, taskId].filter(Boolean)));
    const collections = isDelivery ? ['ops_delivery_tasks', 'ops_tasks'] : ['ops_tasks', 'ops_delivery_tasks'];

    const candidateRefs = [];
    for (const coll of collections) {
      for (const id of candidateIds) {
        candidateRefs.push(db.doc(`${coll}/${id}`));
      }
    }
    const candidateSnaps = await Promise.all(candidateRefs.map((ref) => ref.get()));
    let targetDocRef = null;
    let targetTask = null;
    for (let i = 0; i < candidateSnaps.length; i++) {
      if (candidateSnaps[i].exists) {
        targetDocRef = candidateRefs[i];
        targetTask = candidateSnaps[i].data();
        break;
      }
    }

    if (!targetDocRef || !targetTask) return { ok: false, error: 'not_found' };

    if (targetTask.assignee && targetTask.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin') {
      return { ok: false, error: 'unauthorized' };
    }

    if (targetTask.acceptedAt) return { ok: true, alreadyDone: true };

    try {
      const updatePayload = {
        acceptedAt: admin.firestore.Timestamp.now(),
      };
      if (!targetTask.assignee) {
        updatePayload.assignee = auth.uid;
      }
      await targetDocRef.update(updatePayload);
      return { ok: true };
    } catch (err) {
      console.error('opsStatusSync acceptTask failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'updatePickupMeta') {
    const isUrgent = typeof data.isUrgent === 'boolean' ? data.isUrgent : undefined;
    const pickupNote = typeof data.pickupNote === 'string' ? data.pickupNote.trim() : undefined;

    const taskRef = db.doc(`ops_tasks/${orderId}`);
    const taskSnap = await taskRef.get();
    if (!taskSnap.exists && role !== 'supervisor') return { ok: false, error: 'not_found' };

    const task = taskSnap.exists ? taskSnap.data() : null;
    if (task && role === 'rider' && task.assignee && task.assignee !== auth.uid) {
      return { ok: false, error: 'unauthorized' };
    }

    const now = admin.firestore.Timestamp.now();
    const taskPatch = {};
    const orderPatch = {};

    if (isUrgent !== undefined) {
      taskPatch.isUrgent = isUrgent;
      orderPatch['opsMeta.isUrgent'] = isUrgent;
      orderPatch.isUrgent = isUrgent;
      orderPatch['opsMeta.urgentUpdatedAt'] = now;
      orderPatch['opsMeta.urgentUpdatedBy'] = auth.uid;
    }
    if (pickupNote !== undefined) {
      taskPatch.pickupNote = pickupNote;
      orderPatch['opsMeta.pickupNote'] = pickupNote;
      orderPatch.pickupNote = pickupNote;
      orderPatch['opsMeta.pickupNoteUpdatedAt'] = now;
      orderPatch['opsMeta.pickupNoteUpdatedBy'] = auth.uid;
    }

    if (taskSnap.exists && Object.keys(taskPatch).length > 0) {
      await taskRef.set(taskPatch, { merge: true });
    }

    const userId = task?.userId || data.userId;
    if (userId && Object.keys(orderPatch).length > 0) {
      const orderRef = db.doc(`users/${userId}/orders/${orderId}`);
      await orderRef.set(orderPatch, { merge: true });
      const vendorId = task?.vendorId || data.vendorId || 'default';
      await db.doc(`vendors/${vendorId}/orders/${orderId}`).set(orderPatch, { merge: true });
    }

    // Sync to all active ops_process documents so floor helpers see the rider note immediately
    try {
      const processSnap = await db.collection('ops_process').where('parentOrderId', '==', orderId).get();
      if (!processSnap.empty) {
        const processBatch = db.batch();
        const procPatch = {};
        if (isUrgent !== undefined) procPatch.isUrgent = isUrgent;
        if (pickupNote !== undefined) procPatch.pickupNote = pickupNote;
        processSnap.forEach(d => processBatch.update(d.ref, procPatch));
        await processBatch.commit();
      }
    } catch (procErr) {
      console.warn('[updatePickupMeta] Failed to sync ops_process:', procErr);
    }

    return { ok: true, isUrgent, pickupNote };
  }

  // OTP is only required for pickup/store verification, not for acceptTask or updatePickupMeta
  if ((action === 'verifyPickup' || action === 'verifyStoreOTP') && !/^\d{4}$/.test(otp)) {
    return { ok: false, error: 'invalid_input' };
  }

  // --- Soft assignee gate: riders may only verify their own task; supervisors bypass.
  const taskSnap = await db.doc(`ops_tasks/${orderId}`).get();
  let task = null;
  if (taskSnap.exists) {
    task = taskSnap.data();
    if (role === 'rider' && task.assignee && task.assignee !== auth.uid) {
      return { ok: false, error: 'unauthorized' };
    }
  } else if (role === 'rider') {
    // No task assigned to this order; only a supervisor may verify it.
    return { ok: false, error: 'unauthorized' };
  }

  if (action === 'verifyStoreOTP') {
    const attempts = Number(task && task.otpAttempts) || 0;
    if (attempts >= MAX_OTP_ATTEMPTS) return { ok: false, error: 'locked' };

    const userId = task && task.userId;
    if (!userId) return { ok: false, error: 'not_found' };
    const now = admin.firestore.Timestamp.now();

    try {
      const result = await db.runTransaction(async (tx) => {
        const orderRef = db.doc(`users/${userId}/orders/${orderId}`);
        const snap = await tx.get(orderRef);
        if (!snap.exists) return { ok: false, error: 'not_found' };
        const current = snap.data();

        if (current.status === 'pickup_completed') return { ok: true, alreadyDone: true };
        if (current.status !== 'in_transit_to_store') return { ok: false, error: 'invalid_state' };

        if (String(otp) !== String(current.storeOTP)) {
          if (task) tx.update(db.doc(`ops_tasks/${orderId}`), { otpAttempts: admin.firestore.FieldValue.increment(1) });
          return { ok: false, error: 'invalid_otp' };
        }

        const vendorId = current.vendorId || (task && task.vendorId) || 'default';
        const updateData = { status: 'pickup_completed', updatedAt: now };
        tx.update(orderRef, updateData);
        tx.set(db.doc(`vendors/${vendorId}/orders/${orderId}`), updateData, { merge: true });

        if (task) {
          tx.update(db.doc(`ops_tasks/${orderId}`), {
            status: 'picked_up',
            otpAttempts: admin.firestore.FieldValue.delete(),
          });
        }
        return { ok: true };
      });

      // Note: syncTaskFromOrder handles autoAssignTaggingOnPickup asynchronously when status -> 'pickup_completed'.
      return result;
    } catch (err) {
      console.error('opsStatusSync verifyStoreOTP failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  // --- Rate-limit: fail closed on repeated wrong OTPs (fail-open if no counter yet).
  const attempts = Number(task && task.otpAttempts) || 0;
  if (attempts >= MAX_OTP_ATTEMPTS) return { ok: false, error: 'locked' };

  // --- Resolve the order via the task's userId (task docs carry it from Phase 3).
  // A direct doc read avoids the collection-group documentId lookup, which the
  // Admin SDK rejects for bare ids.
  const userId = task && task.userId;
  if (!userId) return { ok: false, error: 'not_found' };
  const now = admin.firestore.Timestamp.now();

  // --- Transaction: re-read + status guard + OTP re-verify + dual write + task flip.
  try {
    const result = await db.runTransaction(async (tx) => {
      const orderRef = db.doc(`users/${userId}/orders/${orderId}`);
      const snap = await tx.get(orderRef);
      if (!snap.exists) return { ok: false, error: 'not_found' };
      const current = snap.data();
      const vendorId = current.vendorId || (task && task.vendorId) || 'default';

      const guard = pickupGuard(current.status);
      if (guard === 'alreadyDone') return { ok: true, alreadyDone: true };
      if (guard === 'invalidState') return { ok: false, error: 'invalid_state' };

      // Re-verify the OTP against the freshly-read doc inside the tx (no stale-OTP race).
      if (String(otp) !== String(current.pickupOTP)) {
        if (task) {
          tx.update(db.doc(`ops_tasks/${orderId}`), { otpAttempts: admin.firestore.FieldValue.increment(1) });
        }
        return { ok: false, error: 'invalid_otp' };
      }

      // The assigned rider always has a task doc; if none exists (supervisor verifying a
      // parked order), proceed without the task flip rather than aborting the whole write.
      const storeOTP = generateOTP();
      const updateData = {
        status: 'in_transit_to_store',
        pickupVerified: true,
        pickedUpAt: now,
        storeOTP,
        updatedAt: now,
        riderLocation: admin.firestore.FieldValue.delete(),
      };
      const tokenList = data.tokens && typeof data.tokens === 'object'
        ? Object.values(data.tokens).filter(Boolean)
        : [];
      const allTokensString = tokenList.length > 0 ? tokenList.join(', ') : '';
      const tokenNumber = allTokensString || data.tokenNumber || current.tokenNumber;
      if (tokenNumber) updateData.tokenNumber = tokenNumber;
      if (data.tokens && typeof data.tokens === 'object') {
        const enriched = { ...data.tokens };
        const byBase = {};
        for (const [k, v] of Object.entries(data.tokens)) {
          if (!v || typeof v !== 'string') continue;
          const base = k.split('__')[0];
          if (!byBase[base]) byBase[base] = [];
          byBase[base].push(v.trim());
        }
        for (const [base, vals] of Object.entries(byBase)) {
          if (!enriched[base] && vals.length > 0) {
            enriched[base] = vals.join(', ');
          }
        }
        updateData.tokens = enriched;
      }

      tx.update(orderRef, updateData);
      tx.set(db.doc(`vendors/${vendorId}/orders/${orderId}`), updateData, { merge: true });
      if (task) {
        const taskUpdate = {
          status: 'in_transit_to_store',
          pickedUpAt: now,
          otpAttempts: admin.firestore.FieldValue.delete(),
        };
        if (tokenNumber) taskUpdate.tokenNumber = tokenNumber;
        if (data.tokens && typeof data.tokens === 'object') taskUpdate.tokens = data.tokens;
        tx.update(db.doc(`ops_tasks/${orderId}`), taskUpdate);
      }
      return { ok: true };
    });
    return result;
  } catch (err) {
    console.error('opsStatusSync failed', err);
    return { ok: false, error: 'server_error' };
  }
}

exports.opsStatusSync = onCall(LEGACY_CALLABLE_OPTS, handleOpsStatusSync);
exports.opsStatusSyncAsia = onCall(ASIA_CALLABLE_OPTS, handleOpsStatusSync);

/**
 * Aggregate garments, bundles, packaging media, stageTimings, and per-load loadTimings
 * across all sibling `ops_process` docs for a parent order so multi-load (>8kg) orders
 * never overwrite Load 1 with Load 2.
 */
function buildAggregatedOrderOpsFields(siblingDocs, now = TS()) {
  let combinedGarmentCount = 0;
  let combinedRegisteredGarments = [];
  let totalBundles = 0;
  const photoSet = new Set();
  const packagingVideos = [];
  const videoSeen = new Set();
  const stageTimings = {};
  const loadTimings = {};
  let latestPackagingProof = null;

  (siblingDocs || []).forEach((d) => {
    const p = typeof d.data === 'function' ? d.data() : d;
    if (!p) return;
    const processId = d.id || p.id || `${p.orderId || 'order'}__${p.serviceType || 'load'}`;

    if (p.garments) {
      if (p.garments.count) combinedGarmentCount += Number(p.garments.count) || 0;
      if (Array.isArray(p.garments.registered)) {
        combinedRegisteredGarments.push(...p.garments.registered);
      }
    }

    const loadLabel = p.serviceLabel || SERVICE_LABELS[p.serviceType] || p.serviceType || 'Load';
    const perLoadStages = {};

    if (p.stages && typeof p.stages === 'object') {
      Object.keys(p.stages).forEach((step) => {
        const s = p.stages[step];
        if (!s) return;

        // Preserve full per-load stage timing details
        const cleanStage = {
          ...(s.assignedAt ? { assignedAt: s.assignedAt } : {}),
          ...(s.acceptedAt ? { acceptedAt: s.acceptedAt } : {}),
          ...(s.startedAt ? { startedAt: s.startedAt } : {}),
          ...(s.completedAt ? { completedAt: s.completedAt } : {}),
          ...(s.assignee ? { assignee: s.assignee } : {}),
          ...(s.assigneeName ? { assigneeName: s.assigneeName } : {}),
          ...(s.machineName ? { machineName: s.machineName } : {}),
          ...(typeof s.durationMs === 'number' ? { durationMs: s.durationMs } : {}),
          ...(typeof s.acceptToCompleteMin === 'number' ? { acceptToCompleteMin: s.acceptToCompleteMin } : {}),
          ...(typeof s.startToCompleteMin === 'number' ? { startToCompleteMin: s.startToCompleteMin } : {}),
          ...(s.detergentAddedAt ? { detergentAddedAt: s.detergentAddedAt } : {}),
          ...(s.softenerAddedAt ? { softenerAddedAt: s.softenerAddedAt } : {}),
          ...(s.lateStartSync ? { lateStartSync: s.lateStartSync } : {}),
          ...(s.qualityProof?.bundles ? { bundles: s.qualityProof.bundles } : {}),
        };
        if (Object.keys(cleanStage).length > 0) {
          perLoadStages[step] = cleanStage;
        }

        stageTimings[step] = {
          ...(stageTimings[step] || {}),
          ...cleanStage,
        };

        if (step === 'packaging' && s.qualityProof) {
          latestPackagingProof = s.qualityProof;
          if (s.qualityProof.bundles) {
            totalBundles += Number(s.qualityProof.bundles) || 0;
          }
          if (Array.isArray(s.qualityProof.photos)) {
            s.qualityProof.photos.forEach((url) => {
              if (url && typeof url === 'string') photoSet.add(url);
            });
          }
          const pushVideo = (url) => {
            if (!url || typeof url !== 'string') return;
            const key = `${processId}::${url}`;
            if (videoSeen.has(key)) return;
            videoSeen.add(key);
            packagingVideos.push({ url, processId, label: loadLabel });
          };
          if (s.qualityProof.videoUrl) pushVideo(s.qualityProof.videoUrl);
          if (Array.isArray(s.qualityProof.videos)) {
            s.qualityProof.videos.forEach((v) => pushVideo(typeof v === 'string' ? v : v && v.url));
          }
        }
      });
    }

    const perLoadGarmentCount = p.garments && Number(p.garments.count) > 0 ? Number(p.garments.count) : null;
    loadTimings[processId] = {
      label: loadLabel,
      serviceType: p.serviceType || 'wash_fold',
      loadIndex: p.loadIndex || 1,
      loadCount: p.loadCount || 1,
      ...(perLoadGarmentCount !== null ? { garmentCount: perLoadGarmentCount } : {}),
      stages: perLoadStages,
    };
  });

  const packagingPhotos = Array.from(photoSet);
  const aggregatedPackagingProof = latestPackagingProof
    ? {
        ...latestPackagingProof,
        photos: packagingPhotos,
        ...(totalBundles > 0 ? { bundles: totalBundles } : {}),
        ...(packagingVideos.length > 0 ? { videoUrl: packagingVideos[0].url, videos: packagingVideos } : {}),
      }
    : null;

  const opsUpdate = {
    updatedAt: now,
  };
  if (combinedGarmentCount > 0) {
    opsUpdate.garmentCount = combinedGarmentCount;
    opsUpdate.registeredGarmentsCount = combinedRegisteredGarments.length;
  }
  if (combinedRegisteredGarments.length > 0) {
    opsUpdate.opsGarments = combinedRegisteredGarments;
  }
  if (packagingPhotos.length > 0) {
    opsUpdate.qualityPhotos = packagingPhotos;
    opsUpdate.packagingPhotos = packagingPhotos;
    opsUpdate.proofUrl = packagingPhotos[0];
  }
  if (packagingVideos.length > 0) {
    opsUpdate.packagingVideos = packagingVideos;
  }
  if (aggregatedPackagingProof) {
    opsUpdate.packagingProof = aggregatedPackagingProof;
  }
  if (Object.keys(stageTimings).length > 0) {
    opsUpdate.stageTimings = stageTimings;
  }
  if (Object.keys(loadTimings).length > 0) {
    opsUpdate.loadTimings = loadTimings;
  }
  opsUpdate.opsDetails = {
    garmentCount: combinedGarmentCount,
    registeredGarmentsCount: combinedRegisteredGarments.length,
    qualityPhotos: packagingPhotos,
    packagingPhotos,
    packagingVideos,
    packagingProof: aggregatedPackagingProof || null,
    stageTimings,
    loadTimings,
    ...(totalBundles > 0 ? { bundles: totalBundles } : {}),
  };

  return opsUpdate;
}

async function persistOpsDetailsToOrder(orderId, optUserId, optVendorId) {
  try {
    const processDocs = await db.collection('ops_process')
      .where('parentOrderId', '==', orderId).get();
    if (processDocs.empty) return;

    let userId = optUserId;
    let vendorId = optVendorId;
    processDocs.forEach((d) => {
      const p = d.data();
      if (!userId && p.userId) userId = p.userId;
      if (!vendorId && p.vendorId) vendorId = p.vendorId;
    });

    if (!userId) {
      const tSnap = await db.doc(`ops_tasks/${orderId}`).get();
      if (tSnap.exists) {
        userId = tSnap.data().userId;
        if (!vendorId) vendorId = tSnap.data().vendorId;
      }
    }

    if (!userId) {
      const qSnap = await db.doc(`ops_queue/${orderId}`).get();
      if (qSnap.exists) {
        userId = qSnap.data().userId;
        if (!vendorId) vendorId = qSnap.data().vendorId;
      }
    }

    if (!userId) {
      const cg = await db.collectionGroup('orders')
        .where(admin.firestore.FieldPath.documentId(), '==', orderId)
        .limit(1)
        .get();
      if (!cg.empty) {
        const od = cg.docs[0].data();
        userId = od.userId || (cg.docs[0].ref.parent && cg.docs[0].ref.parent.parent && cg.docs[0].ref.parent.parent.id);
        if (!vendorId) vendorId = od.vendorId;
      }
    }

    if (userId) {
      const opsUpdate = buildAggregatedOrderOpsFields(processDocs.docs, TS());
      const uOrderRef = db.doc(`users/${userId}/orders/${orderId}`);
      await uOrderRef.set(opsUpdate, { merge: true });
      if (vendorId) {
        await db.doc(`vendors/${vendorId}/orders/${orderId}`).set(opsUpdate, { merge: true });
      }
    }
  } catch (err) {
    console.error(`persistOpsDetailsToOrder(${orderId}) failed:`, err);
  }
}

async function deleteProcessDocs(orderId, userId, vendorId) {
  try {
    await persistOpsDetailsToOrder(orderId, userId, vendorId);
    const processDocs = await db.collection('ops_process')
      .where('parentOrderId', '==', orderId).get();
    const batch = db.batch();
    processDocs.forEach((d) => batch.delete(d.ref));
    if (!processDocs.empty) await batch.commit();
  } catch (err) {
    console.error(`deleteProcessDocs(${orderId}) failed`, err);
  }
}

async function autoAssignTaggingOnPickup(orderId, order, userId, vendorId) {
  try {
    let serviceGroups = splitOrderIntoServices(order);
    if (!serviceGroups || serviceGroups.length === 0) {
      const sType = order.serviceType || 'wash_fold';
      serviceGroups = [{ serviceType: sType, label: SERVICE_LABELS[sType] || 'Wash & Fold' }];
    }

    // Check if ops_process already exists
    const existingSnap = await db.collection('ops_process')
      .where('orderId', '==', orderId)
      .limit(1)
      .get();

    if (!existingSnap.empty) {
      console.log(`[AutoAssignTagging] Process docs already exist for ${orderId}`);
      return;
    }

    // Fetch store resources
    const resSnap = await db.doc('config/storeResources').get();
    const resources = resSnap.exists ? resSnap.data() : { washers: 2, dryers: 2, ironingStations: 2 };

    // Find on-shift helpers and iron specialists from ops_staff
    const staffSnap = await db.collection('ops_staff')
      .where('onShift', '==', true)
      .get();

    const onShiftHelpers = [];
    staffSnap.forEach(d => {
      const data = d.data();
      if ((data.role === 'helper' || data.role === 'iron') && isStaffAvailableForAutoAssign(data)) {
        onShiftHelpers.push({ uid: d.id, ...data });
      }
    });

    // Fetch active live processes to determine real-time hands-on occupancy
    const liveSnap = await db.collection('ops_process')
      .where('status', 'in', ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'])
      .get();
    const liveProcesses = [];
    liveSnap.forEach(d => liveProcesses.push({ id: d.id, ...d.data() }));

    // Self-healing: identify which staff are actually assigned to active uncompleted stages
    const trulyActiveStaffUids = new Set();
    liveProcesses.forEach(p => {
      const cur = p.steps ? p.steps[p.currentIndex] : p.status;
      if (!cur || p.status === 'done' || p.status === 'cancelled') return;
      const stg = p.stages && p.stages[cur];
      if (stg && stg.assignee && !stg.completedAt) {
        trulyActiveStaffUids.add(stg.assignee);
      }
    });

    // Clean up any stale activeHelperTask on ops_staff docs so helpers don't get ghost-locked
    for (const h of onShiftHelpers) {
      if (h.activeHelperTask && !trulyActiveStaffUids.has(h.uid)) {
        try {
          await db.doc(`ops_staff/${h.uid}`).update({
            activeHelperTask: admin.firestore.FieldValue.delete()
          });
          h.activeHelperTask = null;
        } catch (cleanupErr) {
          console.warn(`[AutoAssignTagging] Stale task cleanup failed for ${h.uid}:`, cleanupErr);
        }
      }
    }

    // Select helper using balanced, workload-aware dispatch rules + dynamic config/helperAssignmentRules
    const helperRules = await loadHelperAssignmentRules();
    const primaryWashGroup = serviceGroups.find((g) => isWashRequiringService(g.serviceType));
    const taggingServiceType = primaryWashGroup
      ? primaryWashGroup.serviceType
      : (serviceGroups[0]?.serviceType || order.serviceType || null);
    const decision = selectHelperForStage(
      'tagging',
      onShiftHelpers,
      liveProcesses,
      resources,
      { serviceType: taggingServiceType },
      helperRules
    );
    const selectedHelper = (decision && decision.ok && decision.helper) ? decision.helper : null;

    const now = TS();
    const tokens = order.tokens || {};
    const prodStep = firstProductionStep(opsStepsForOrder(order));

    // Create process docs for all services
    const batch = db.batch();
    let primaryTokenNumber = '';
    const groupTokens = [];
    for (const group of serviceGroups) {
      const processKey = group.processKey || group.serviceType;
      const processId = `${orderId}__${processKey}`;
      const steps = stepsForServiceType(group.serviceType);
      const pRef = db.doc(`ops_process/${processId}`);
      const tokenKey = group.tokenKey || group.processKey || group.serviceType;
      const procTokenNumber = resolveToken(tokens, tokenKey) || resolveToken(tokens, group.serviceType) || order.tokenNumber || '';
      if (!primaryTokenNumber && procTokenNumber) primaryTokenNumber = procTokenNumber;
      if (procTokenNumber) groupTokens.push(procTokenNumber);

      batch.set(pRef, {
        id: processId,
        orderId,
        parentOrderId: orderId,
        serviceType: group.serviceType,
        serviceLabel: group.label,
        userId: userId || order.userId || '',
        vendorId: vendorId || order.vendorId || 'default',
        steps,
        currentIndex: 0,
        status: steps[0],
        tokenNumber: procTokenNumber,
        siblingCount: serviceGroups.length,
        loadIndex: group.loadIndex || 1,
        loadCount: group.loadCount || 1,
        stages: {
          tagging: {
            assignee: selectedHelper ? selectedHelper.uid : null,
            assigneeName: selectedHelper ? (selectedHelper.name || '') : '',
            queuedAt: now,
            assignedAt: selectedHelper ? now : null,
            assignedBy: selectedHelper ? 'system_auto' : null,
          }
        },
        garments: { count: null, labelsPrintedAt: null, labels: [], registered: [], submittedAt: null },
        createdAt: now,
        customerName: order.customerName || order.userName || '',
        isUrgent: Boolean(order.opsMeta?.isUrgent ?? order.isUrgent ?? false),
        pickupNote: String(order.opsMeta?.pickupNote ?? order.pickupNote ?? ''),
      });
    }

    // If selectedHelper was free, record activeHelperTask
    if (selectedHelper && (!selectedHelper.activeHelperTask || !selectedHelper.activeHelperTask.orderId)) {
      const staffRef = db.doc(`ops_staff/${selectedHelper.uid}`);
      batch.update(staffRef, {
        activeHelperTask: { orderId, step: 'tagging' }
      });
    }

    // Update customer and vendor order docs to 'processing'
    const targetUserId = userId || order.userId;
    const targetVendorId = vendorId || order.vendorId || 'default';
    if (targetUserId) {
      const orderRef = db.doc(`users/${targetUserId}/orders/${orderId}`);
      const vendorRef = db.doc(`vendors/${targetVendorId}/orders/${orderId}`);
      const updateData = {
        status: 'processing',
        updatedAt: now,
        subProcessCount: serviceGroups.length,
        processingStep: prodStep || 'tagging'
      };
      batch.update(orderRef, updateData);
      batch.set(vendorRef, updateData, { merge: true });
    }

    await batch.commit();
    console.log(`[AutoAssignTagging] Auto-created ops_process and assigned ${orderId} to ${selectedHelper ? selectedHelper.name : 'unassigned'}`);

    if (selectedHelper) {
      const combinedGroupToken = groupTokens.join(', ');
      await sendFCMOrderAssignment({
        staffId: selectedHelper.uid,
        orderId,
        taskType: 'step',
        customerName: order.customerName || order.userName || '',
        step: 'tagging',
        stepName: 'tagging',
        tokenNumber: serviceGroups.length > 1
          ? (order.tokenNumber || combinedGroupToken || '')
          : (primaryTokenNumber || order.tokenNumber || ''),
        tokensMap: tokens,
      });
    }
  } catch (err) {
    console.error(`[AutoAssignTagging] Failed for ${orderId}:`, err);
  }
}

const ACTIVE_OPS_STAGES = ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging'];

/**
 * Single-fetch shared snapshot for cron ticks, `onOpsProcessUpdated`, and `drainWaitingOpsQueues`.
 * Returns `null` immediately when zero staff are on shift (1 read/min overnight).
 */
async function loadSharedOpsContext({ includeProcesses = true } = {}) {
  const onShiftSnap = await db.collection('ops_staff').where('onShift', '==', true).get();
  if (onShiftSnap.empty) return null;

  const staffMap = new Map();
  const onShiftHelpers = [];
  const onShiftRiders = [];
  const onShiftSupervisors = [];

  onShiftSnap.forEach((sDoc) => {
    const sd = sDoc.data();
    staffMap.set(sDoc.id, sd);
    if ((sd.role === 'helper' || sd.role === 'iron') && isStaffAvailableForAutoAssign(sd)) {
      onShiftHelpers.push({ uid: sDoc.id, ...sd });
    } else if (sd.role === 'rider' && isStaffAvailableForAutoAssign(sd)) {
      onShiftRiders.push({ uid: sDoc.id, ...sd });
    } else if ((sd.role === 'supervisor' || sd.role === 'admin') && isStaffAvailableForAutoAssign(sd)) {
      onShiftSupervisors.push({ uid: sDoc.id, ...sd });
    }
  });

  let resources = { washers: 2, dryers: 2, ironingStations: 2 };
  let helperRules = null;
  let liveProcesses = [];

  if (includeProcesses && onShiftHelpers.length > 0) {
    const [resSnap, activeSnap, rules] = await Promise.all([
      db.doc('config/storeResources').get(),
      db.collection('ops_process')
        .where('status', 'in', ACTIVE_OPS_STAGES)
        .get(),
      loadHelperAssignmentRules(),
    ]);
    if (resSnap.exists) resources = resSnap.data();
    helperRules = rules;
    activeSnap.forEach((d) => liveProcesses.push({ id: d.id, ...d.data() }));
  }

  return {
    staffMap,
    onShiftHelpers,
    onShiftRiders,
    onShiftSupervisors,
    resources,
    helperRules,
    liveProcesses,
    cleanedStaleTasks: false,
  };
}

/**
 * Auto-assign an ops_process stage to an eligible on-shift helper based on store preferences.
 * - Tagging: Tier 1 Abdul & Tahirul (Primary, least-loaded) -> Tier 2 Abdur -> Tier 3 Samsul (if no iron)
 * - Washing: Any free helper (requires available washer) + sets machineName ('Washer 1' / 'Washer 2')
 * - Drying: Any free helper / previousAssignee (requires available dryer) + sets machineName ('Dryer 1' / 'Dryer 2')
 * - Ironing: Samsul (Station 1) -> Abdur / Abdul (Station 2) parallel (Tahirul blocked)
 * - Packaging: Tier 1 Abdul & Tahirul (Primary, least-loaded) -> Tier 2 Abdur -> Tier 3 Samsul (if no iron)
 *
 * When `options.sharedContext` is passed, reuses pre-fetched `{ liveProcesses, onShiftHelpers, resources, helperRules }`
 * with ZERO Firestore reads on queued/failed tiers and updates in-memory state on assignment.
 */
async function autoAssignStage(processId, targetStage, options = {}, helperRulesOverride = undefined) {
  try {
    if (!processId || !targetStage || targetStage === 'done') return { ok: false };

    const sharedContext = options.sharedContext || null;
    const procRef = db.doc(`ops_process/${processId}`);

    let pData = null;
    if (sharedContext && Array.isArray(sharedContext.liveProcesses)) {
      pData = sharedContext.liveProcesses.find((p) => p.id === processId) || null;
    }
    if (!pData) {
      const procSnap = await procRef.get();
      if (!procSnap.exists) return { ok: false, error: 'process_not_found' };
      pData = procSnap.data();
    }

    // If stage already has an assignee, do not overwrite
    if (pData.stages?.[targetStage]?.assignee) {
      return { ok: true, alreadyAssigned: true, assignee: pData.stages[targetStage].assignee };
    }

    // If supervisor explicitly put this order in queue (unassigned), do not auto-assign unless force flag is passed
    if (pData.stages?.[targetStage]?.heldInQueue && !options.force) {
      if (!options.quiet) {
        console.log(`[AutoAssignStage] ${processId} (${targetStage}) is explicitly held in queue by supervisor. Skipping.`);
      }
      return { ok: false, error: 'held_in_queue', shouldQueue: true };
    }

    // 1-3. Reuse sharedContext if provided, else fetch storeResources, onShiftHelpers, and liveProcesses in parallel.
    let resources;
    let onShiftHelpers;
    let liveProcesses;
    let helperRules;

    if (sharedContext) {
      resources = sharedContext.resources || { washers: 2, dryers: 2, ironingStations: 2 };
      onShiftHelpers = sharedContext.onShiftHelpers || [];
      liveProcesses = sharedContext.liveProcesses || [];
      helperRules =
        helperRulesOverride !== undefined
          ? helperRulesOverride
          : options.helperRules !== undefined
            ? options.helperRules
            : sharedContext.helperRules;
    } else {
      const [resSnap, staffSnap, liveSnap, fetchedRules] = await Promise.all([
        db.doc('config/storeResources').get(),
        db.collection('ops_staff').where('onShift', '==', true).get(),
        db.collection('ops_process').where('status', 'in', ACTIVE_OPS_STAGES).get(),
        helperRulesOverride !== undefined
          ? Promise.resolve(helperRulesOverride)
          : options.helperRules !== undefined
            ? Promise.resolve(options.helperRules)
            : loadHelperAssignmentRules(),
      ]);
      resources = resSnap.exists ? resSnap.data() : { washers: 2, dryers: 2, ironingStations: 2 };
      onShiftHelpers = [];
      staffSnap.forEach((d) => {
        const data = d.data();
        if ((data.role === 'helper' || data.role === 'iron') && isStaffAvailableForAutoAssign(data)) {
          onShiftHelpers.push({ uid: d.id, ...data });
        }
      });
      liveProcesses = [];
      liveSnap.forEach((d) => liveProcesses.push({ id: d.id, ...d.data() }));
      helperRules = fetchedRules;
    }

    if (onShiftHelpers.length === 0) {
      if (!options.quiet) {
        console.log(`[AutoAssignStage] No helpers on shift for ${processId} (${targetStage})`);
      }
      return { ok: false, error: 'no_helpers_on_shift' };
    }

    // Self-healing: clear stale activeHelperTask at most once per sharedContext
    if (!sharedContext || !sharedContext.cleanedStaleTasks) {
      if (sharedContext) sharedContext.cleanedStaleTasks = true;
      const trulyActiveStaffUids = new Set();
      liveProcesses.forEach((p) => {
        const cur = p.steps ? p.steps[p.currentIndex] : p.status;
        if (!cur || p.status === 'done' || p.status === 'cancelled') return;
        const stg = p.stages && p.stages[cur];
        if (stg && stg.assignee && !stg.completedAt) {
          trulyActiveStaffUids.add(stg.assignee);
        }
      });

      const staleCleanupPromises = [];
      for (const h of onShiftHelpers) {
        if (h.activeHelperTask && !trulyActiveStaffUids.has(h.uid)) {
          h.activeHelperTask = null;
          staleCleanupPromises.push(
            db.doc(`ops_staff/${h.uid}`).update({
              activeHelperTask: admin.firestore.FieldValue.delete()
            }).catch((cleanupErr) => {
              console.warn(`[AutoAssignStage] Stale task cleanup failed for ${h.uid}:`, cleanupErr);
            })
          );
        }
      }
      if (staleCleanupPromises.length > 0) {
        await Promise.all(staleCleanupPromises);
      }
    }

    // 4. Select helper using pure dispatch rules + dynamic config/helperAssignmentRules
    const effectiveOptions = {
      ...options,
      serviceType: options.serviceType || pData.serviceType || null,
      previousAssignee: options.previousAssignee || pData.stages?.getting_washed?.assignee,
    };
    const decision = selectHelperForStage(targetStage, onShiftHelpers, liveProcesses, resources, effectiveOptions, helperRules);
    if (!decision.ok || !decision.helper) {
      if (!options.quiet) {
        console.log(`[AutoAssignStage] Could not auto-assign ${processId} (${targetStage}): ${decision.error || 'queued'}`);
      }
      return decision;
    }

    // Re-verify freshness right before writing when operating from sharedContext to avoid clobbering concurrent claims
    if (sharedContext) {
      const freshSnap = await procRef.get();
      if (!freshSnap.exists) return { ok: false, error: 'process_not_found' };
      const freshData = freshSnap.data();
      if (freshData.status !== targetStage) {
        return { ok: false, error: 'stage_progressed' };
      }
      if (freshData.stages?.[targetStage]?.assignee) {
        return { ok: true, alreadyAssigned: true, assignee: freshData.stages[targetStage].assignee };
      }
      if (freshData.stages?.[targetStage]?.heldInQueue && !options.force) {
        return { ok: false, error: 'held_in_queue', shouldQueue: true };
      }
      pData = freshData;
    }

    const selectedHelper = decision.helper;
    const machineName = decision.machineName || null;
    const now = TS();

    const stageUpdate = {
      [`stages.${targetStage}.assignee`]: selectedHelper.uid,
      [`stages.${targetStage}.assigneeName`]: selectedHelper.name || '',
      [`stages.${targetStage}.assignedAt`]: now,
      [`stages.${targetStage}.assignedBy`]: 'system_auto',
      [`stages.${targetStage}.heldInQueue`]: admin.firestore.FieldValue.delete(),
    };
    if (machineName) {
      stageUpdate[`stages.${targetStage}.machineName`] = machineName;
    }

    const batch = db.batch();
    batch.update(procRef, stageUpdate);

    // Update staff activeHelperTask for hands-on tasks or active loading when helper was free
    if (!decision.isMicroTask && !decision.isStarvationOverride) {
      batch.update(db.doc(`ops_staff/${selectedHelper.uid}`), {
        activeHelperTask: { orderId: pData.orderId || processId, step: targetStage }
      });
    }

    await batch.commit();

    // Keep sharedContext in-memory snapshot consistent for subsequent loop iterations & nudges
    if (sharedContext) {
      const inMemProc = sharedContext.liveProcesses.find((p) => p.id === processId);
      if (inMemProc) {
        inMemProc.stages = {
          ...(inMemProc.stages || {}),
          [targetStage]: {
            ...(inMemProc.stages?.[targetStage] || {}),
            assignee: selectedHelper.uid,
            assigneeName: selectedHelper.name || '',
            assignedAt: Date.now(),
            assignedBy: 'system_auto',
            ...(machineName ? { machineName } : {}),
          },
        };
        delete inMemProc.stages[targetStage].heldInQueue;
      }
      if (!decision.isMicroTask && !decision.isStarvationOverride) {
        selectedHelper.activeHelperTask = { orderId: pData.orderId || processId, step: targetStage };
        const staffEntry = sharedContext.staffMap && sharedContext.staffMap.get(selectedHelper.uid);
        if (staffEntry) {
          staffEntry.activeHelperTask = selectedHelper.activeHelperTask;
        }
      }
    }

    console.log(`[AutoAssignStage] Auto-assigned ${processId} (${targetStage}) to ${selectedHelper.name}${machineName ? ` on ${machineName}` : ''}`);

    const tokInfo = await resolveProcessTokenFallback(pData);
    await sendFCMOrderAssignment({
      staffId: selectedHelper.uid,
      orderId: pData.orderId || processId,
      taskType: 'step',
      customerName: pData.customerName || '',
      step: targetStage,
      stepName: targetStage,
      tokenNumber: tokInfo.tokenNumber,
      tokensMap: tokInfo.tokensMap,
    });

    return { ok: true, helper: selectedHelper, machineName };
  } catch (err) {
    console.error(`[AutoAssignStage] Error assigning ${processId} (${targetStage}):`, err);
    return { ok: false, error: err.message };
  }
}

/**
 * Drain waiting unassigned ops queues using a single pre-fetched shared snapshot
 * (zero redundant ops_process / ops_staff / config reads inside the loop).
 */
async function drainWaitingOpsQueues(stageList = null, options = {}) {
  try {
    const targetStages = Array.isArray(stageList) && stageList.length > 0 ? stageList : ACTIVE_OPS_STAGES;
    const allowedStages = new Set(targetStages);

    const sharedContext = options.sharedContext || await loadSharedOpsContext({ includeProcesses: true });
    if (!sharedContext || sharedContext.onShiftHelpers.length === 0) return;

    const allActiveProcs = sharedContext.liveProcesses || [];
    if (allActiveProcs.length === 0) return;

    const resources = sharedContext.resources || { washers: 2, dryers: 2, ironingStations: 2 };
    const maxWashers = resources.washers || 2;
    const helperRules = sharedContext.helperRules;

    const occupiedWashers = getOccupiedMachines('getting_washed', allActiveProcs);
    const hasEmptyWasher = occupiedWashers.length < maxWashers;

    const toMs = (t) => (!t ? 0 : typeof t.toMillis === 'function' ? t.toMillis() : typeof t === 'number' ? t : new Date(t).getTime());

    // Strict Drum-Buffer-Rope priority ordering:
    // 1. getting_washed
    // 2. getting_dried
    // 3. tagging (wash-requiring orders when a washer is empty)
    // 4. getting_ironed
    // 5. tagging (all other orders)
    // 6. packaging
    // Within each priority tier: Express orders first, then oldest createdAt / pickedUpAt (FIFO).
    const candidates = [];
    for (const p of allActiveProcs) {
      const stg = p.status;
      if (!allowedStages.has(stg)) continue;
      const s = p.stages?.[stg];
      if (s?.assignee) continue;
      if (s?.heldInQueue && !options.force) continue;

      let priority = 6;
      if (stg === 'getting_washed') {
        priority = 1;
      } else if (stg === 'getting_dried') {
        priority = 2;
      } else if (stg === 'tagging' && hasEmptyWasher && isWashRequiringService(p.serviceType)) {
        priority = 3;
      } else if (stg === 'getting_ironed') {
        priority = 4;
      } else if (stg === 'tagging') {
        priority = 5;
      } else if (stg === 'packaging') {
        priority = 6;
      }

      const isExp = isOrderExpress(p) ? 1 : 0;
      const fifoMs = toMs(p.pickedUpAt) || toMs(p.createdAt) || toMs(s?.queuedAt) || 0;
      candidates.push({
        id: p.id,
        stage: stg,
        serviceType: p.serviceType || null,
        priority,
        isExp,
        fifoMs,
      });
    }

    candidates.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.isExp !== b.isExp) return b.isExp - a.isExp;
      return a.fifoMs - b.fifoMs;
    });

    const failedTiers = new Set();
    for (const item of candidates) {
      if (failedTiers.has(item.priority)) continue;
      const res = await autoAssignStage(
        item.id,
        item.stage,
        {
          ...options,
          serviceType: item.serviceType,
          sharedContext,
        },
        helperRules
      );
      if (!res.ok) {
        // Capacity reached or helpers busy for this priority tier; skip remaining items in the same tier
        failedTiers.add(item.priority);
      }
    }
  } catch (err) {
    console.error('[drainWaitingOpsQueues] Error draining queues:', err);
  }
}

/**
 * Automatically drains scheduled/parked pickup and delivery tasks as soon as their
 * time slot enters the advance dispatch window.
 * Checks `isSlotDueForDispatch()` BEFORE reading `users/{uid}/orders/{id}` so future-dated
 * orders incur zero order reads per minute.
 */
async function drainScheduledRiderTasks(sharedContext = null) {
  try {
    if (sharedContext && Array.isArray(sharedContext.onShiftRiders) && sharedContext.onShiftRiders.length === 0) {
      return; // No riders on shift -> skip queue/delivery scans
    }

    const preloadedRiders = sharedContext ? { onShiftRiders: sharedContext.onShiftRiders } : null;

    // 1. DRAIN DUE PICKUPS FROM ops_queue
    const [queueSnap, pendingDelSnap] = await Promise.all([
      db.collection('ops_queue').limit(50).get(),
      db.collection('ops_delivery_tasks')
        .where('status', 'in', ['pending', 'scheduled'])
        .limit(50)
        .get(),
    ]);

    for (const entry of queueSnap.docs) {
      const data = entry.data();
      const orderId = entry.id;
      if (data.manualHold === true || data.status === 'manual_hold') continue;

      // Check if slot is due FIRST before reading the customer order doc
      const isExp = isOrderExpress(data);
      const slotForCheck = data.pickupSlot && isExp
        ? { ...data.pickupSlot, isExpress: true }
        : (data.pickupSlot || (isExp ? { isExpress: true } : null));
      if (!isSlotDueForDispatch(slotForCheck, 20)) {
        continue; // not due yet, keep parked (0 order reads!)
      }

      // Now verify order is still awaiting pickup
      if (data.userId) {
        const orderSnap = await db.doc(`users/${data.userId}/orders/${orderId}`).get();
        if (orderSnap.exists && !isAwaitingPickup(orderSnap.data().status)) {
          await entry.ref.delete();
          continue;
        }
      }

      const assignee = await selectRider(extractGeoFromOrder(data), preloadedRiders);
      if (!assignee) continue; // no rider on shift right now

      let assignedSuccessfully = false;
      await db.runTransaction(async (tx) => {
        const taskRef = db.doc(`ops_tasks/${orderId}`);
        const taskSnap = await tx.get(taskRef);
        if (taskSnap.exists) {
          tx.delete(entry.ref);
          return;
        }
        tx.set(taskRef, {
          orderId,
          userId: data.userId || null,
          vendorId: data.vendorId || null,
          assignee,
          status: 'pending',
          customerName: data.customerName || '',
          customerPhone: data.customerPhone || '',
          pickupAddress: data.pickupAddress || '',
          pickupSlot: data.pickupSlot || null,
          isExpress: isExp,
          turnaroundMode: data.turnaroundMode || (isExp ? 'express_6_8h' : 'standard_24_48h'),
          tokenNumber: data.tokenNumber || null,
          tokens: data.tokens || null,
          pickupOTP: data.pickupOTP || null,
          items: data.items || [],
          totalAmount: data.totalAmount || 0,
          paymentStatus: data.paymentStatus || 'pending',
          paymentMode: data.paymentMode || '',
          notes: data.notes || '',
          latitude: data.latitude || null,
          longitude: data.longitude || null,
          fcmSent: true,
          assignedAt: TS(),
          createdAt: data.createdAt || TS(),
        });
        tx.delete(entry.ref);
        assignedSuccessfully = true;
      });

      if (assignedSuccessfully) {
        const isInstant = Boolean(data.pickupSlot && data.pickupSlot.isInstant);
        const slot = isExp
          ? `⚡ Express 6-8h${data.pickupSlot && data.pickupSlot.scheduledTime ? ` • ${data.pickupSlot.scheduledTime}` : ''}`
          : (data.pickupSlot && data.pickupSlot.type === 'instant')
          ? 'Instant Pickup'
          : (data.pickupSlot && data.pickupSlot.scheduledTime) || '';
        await sendFCMOrderAssignment({
          staffId: assignee,
          orderId,
          taskType: isExp ? '⚡ Express Pickup (6-8h)' : (isInstant ? 'Instant Pickup' : 'Pickup'),
          customerName: data.customerName || '',
          address: data.pickupAddress || '',
          slot,
          isInstant: isInstant || isExp,
          tokenNumber: data.tokenNumber || '',
          tokensMap: data.tokens || null,
        });
        console.log(`[drainScheduledRiderTasks] Auto-dispatched due pickup ${orderId} (slot: ${slot}) to rider ${assignee}`);
      }
    }

    // 2. DRAIN DUE DELIVERIES FROM ops_delivery_tasks
    for (const delDoc of pendingDelSnap.docs) {
      const delData = delDoc.data();
      if (delData.assignee) continue; // already assigned
      if (delData.manualHold === true || delData.status === 'manual_hold') continue;

      const isExp = isOrderExpress(delData);
      if (!delData.deliveryDate && !isExp) continue; // customer hasn't selected a date yet (awaiting_slot)

      // Check if slot has arrived / is within 20 min (or Express immediate) BEFORE reading customer order doc!
      if (!isSlotDueForDispatch({ deliveryDate: delData.deliveryDate, deliveryTime: delData.deliveryTime, isExpress: isExp }, 20)) {
        continue; // not due yet, keep holding on store shelf (0 order reads!)
      }

      if (delData.userId) {
        const orderSnap = await db.doc(`users/${delData.userId}/orders/${delDoc.id}`).get();
        if (orderSnap.exists && orderSnap.data().manualDeliveryHold === true) continue;
      }

      const riderUid = await selectRider(extractGeoFromOrder(delData), preloadedRiders);
      if (!riderUid) continue; // no rider on shift right now

      const nowTs = TS();
      const staffFromCtx = sharedContext && sharedContext.staffMap ? sharedContext.staffMap.get(riderUid) : null;
      let riderStaffData = staffFromCtx || null;
      if (!riderStaffData) {
        const riderStaffSnap = await db.doc(`ops_staff/${riderUid}`).get();
        riderStaffData = riderStaffSnap.exists ? riderStaffSnap.data() : null;
      }
      const rName = riderStaffData?.name || 'SpinZo Delivery Partner';
      const rPhone = riderStaffData?.phone || '';

      await delDoc.ref.update({
        assignee: riderUid,
        status: 'out_for_delivery',
        fcmSent: true,
        assignedAt: nowTs,
        acceptedAt: admin.firestore.FieldValue.delete(),
        updatedAt: nowTs,
      });

      if (delData.userId) {
        const orderPatch = {
          status: 'out_for_delivery',
          outForDeliveryAt: nowTs,
          deliveryRiderId: riderUid,
          deliveryRiderName: rName,
          deliveryRiderPhone: rPhone,
          deliveryRider: { id: riderUid, name: rName, phone: rPhone },
          riderId: riderUid,
          riderName: rName,
          updatedAt: nowTs,
        };
        await Promise.all([
          db.doc(`users/${delData.userId}/orders/${delDoc.id}`).set(orderPatch, { merge: true }),
          db.doc(`vendors/${delData.vendorId || 'default'}/orders/${delDoc.id}`).set(orderPatch, { merge: true }),
        ]);
      }

      await sendFCMOrderAssignment({
        staffId: riderUid,
        orderId: delDoc.id,
        taskType: isExp ? '⚡ Express Delivery (6-8h)' : 'delivery',
        customerName: delData.customerName || '',
        address: delData.deliveryAddress || '',
        slot: `${delData.deliveryDate || ''} ${delData.deliveryTime || ''}`.trim() || (isExp ? '⚡ Express 6-8h Priority' : ''),
        isInstant: isExp,
        tokenNumber: delData.tokenNumber || '',
        tokensMap: delData.tokens || null,
      });
      console.log(`[drainScheduledRiderTasks] Auto-dispatched due delivery ${delDoc.id} (slot: ${delData.deliveryDate} ${delData.deliveryTime}) to rider ${riderUid}`);
    }
  } catch (err) {
    console.error('[drainScheduledRiderTasks] Error dispatching scheduled tasks:', err);
  }
}

/**
 * 1-minute cron check: identifies active wash/dry/tagging/packaging stages due for nudges
 * and idle machine autopilot alerts. Reuses the single `ops_process` snapshot from
 * `sharedContext` when invoked by `scheduleDrainWaitingQueues`.
 */
async function checkUnstartedMachineNudges(sharedContext = null) {
  try {
    const ctx = sharedContext || await loadSharedOpsContext({ includeProcesses: true });
    if (!ctx) return;

    const { staffMap, onShiftHelpers: workingFloorHelpers, onShiftSupervisors, helperRules, resources } = ctx;

    // If no floor helpers are actively working (e.g. everyone is on lunch/short break or off-shift), send nothing.
    if (workingFloorHelpers.length === 0) return;

    const isDoingHandsOn = (sd) =>
      Boolean(sd?.activeHelperTask && ['tagging', 'getting_ironed', 'packaging'].includes(sd.activeHelperTask.step));

    const eligibleFloorHelpersForStep = (step) =>
      workingFloorHelpers.filter((h) => !step || isHelperAllowedForStage(h.phone, step, helperRules));

    const resolveRecipient = (assigneeId, step) => {
      const sd = staffMap.get(assigneeId);
      if (sd && isStaffAvailableForAutoAssign(sd)) {
        return isDoingHandsOn(sd) ? null : assigneeId;
      }
      const candidates = eligibleFloorHelpersForStep(step);
      const fallback = candidates.find((h) => !isDoingHandsOn(h));
      return fallback ? fallback.uid : null;
    };

    const resolveUrgentRecipient = (assigneeId, step) => {
      const sd = staffMap.get(assigneeId);
      if (sd && isStaffAvailableForAutoAssign(sd)) {
        return assigneeId;
      }
      const candidates = eligibleFloorHelpersForStep(step);
      const freeFallback = candidates.find((h) => !isDoingHandsOn(h));
      if (freeFallback) return freeFallback.uid;
      return candidates.length > 0 ? candidates[0].uid : null;
    };

    const now = Date.now();
    const activeProcs = ctx.liveProcesses || [];

    // 1-3. Machine nudges (getting_washed, getting_dried) from shared snapshot
    for (const p of activeProcs) {
      const step = p.status;
      if (step !== 'getting_washed' && step !== 'getting_dried') continue;
      const stageData = p.stages?.[step];
      if (!stageData || !stageData.assignee) continue;
      const docRef = db.doc(`ops_process/${p.id}`);

      // 1. Unstarted Machine Nudge (Assigned >= 5m ago, but not started)
      if (isMachineNudgeDue(stageData, step, now)) {
        const targetStaffId = resolveRecipient(stageData.assignee, step);
        if (!targetStaffId) continue;

        const isWash = step === 'getting_washed';
        const title = isWash ? 'Washing Status Check' : 'Drying Status Check';
        const message = isWash
          ? 'It has been 5+ minutes since this wash task was assigned. Are you still doing pre-stain treatment, or ready to load and start the washer?'
          : 'It has been 5+ minutes since this drying task was assigned. Are you still transferring/sorting clothes, or ready to start the dryer?';
        const actionLabel = isWash ? 'START WASHING' : 'START DRYING';

        console.log(`[StageNudge] Dispatching FCM unstarted nudge to helper ${targetStaffId} for order ${p.orderId || p.id} (${step})`);

        const tokInfo = await resolveProcessTokenFallback(p);
        await sendFCMStageNudge({
          staffId: targetStaffId,
          orderId: p.orderId || p.id,
          title,
          message,
          step,
          phase: 'accepted',
          actionLabel,
          tokenNumber: tokInfo.tokenNumber,
          tokensMap: tokInfo.tokensMap,
        });

        await docRef.set({
          stages: {
            [step]: {
              nudge: {
                accepted: {
                  lastSentAt: admin.firestore.Timestamp.now(),
                  sendCount: admin.firestore.FieldValue.increment(1),
                }
              }
            }
          }
        }, { merge: true });
      }
      // 2. Unloaded Machine Nudge (Wash cycle 36m / Dry cycle 40m elapsed, but not unloaded)
      else if (isMachineUnloadNudgeDue(stageData, step, now)) {
        const targetStaffId = resolveUrgentRecipient(stageData.assignee, step);
        if (!targetStaffId) continue;

        const isWash = step === 'getting_washed';
        const shortId = (p.orderId || p.id).slice(-6).toUpperCase();
        const title = isWash ? 'Washing Cycle Complete' : 'Drying Cycle Complete';
        const message = isWash
          ? `The 36-minute wash cycle has finished for Order #${shortId}. Please unload the washing machine and transfer load to dryer.`
          : `The 40-minute dry cycle has finished for Order #${shortId}. Please unload the dryer and transfer load to iron/packaging.`;
        const actionLabel = 'COMPLETE & UNLOAD';

        console.log(`[StageNudge] Dispatching FCM unload machine nudge to helper ${targetStaffId} for order #${shortId} (${step})`);

        const tokInfo = await resolveProcessTokenFallback(p);
        await sendFCMStageNudge({
          staffId: targetStaffId,
          orderId: p.orderId || p.id,
          title,
          message,
          step,
          phase: 'started',
          actionLabel,
          tokenNumber: tokInfo.tokenNumber,
          tokensMap: tokInfo.tokensMap,
        });

        await docRef.set({
          stages: {
            [step]: {
              nudge: {
                started: {
                  lastSentAt: admin.firestore.Timestamp.now(),
                  sendCount: admin.firestore.FieldValue.increment(1),
                }
              }
            }
          }
        }, { merge: true });
      }
      // 3. Washer chemical milestones (3m detergent / 21m softener) — mirrors in-app WasherReminderModal
      else if (step === 'getting_washed') {
        const chemical = washerChemicalNudgeDue(stageData, now);
        if (!chemical) continue;
        const targetStaffId = resolveUrgentRecipient(stageData.assignee, step);
        if (!targetStaffId) continue;

        const shortId = (p.orderId || p.id).slice(-6).toUpperCase();
        const isDetergent = chemical === 'detergent';

        console.log(`[StageNudge] Dispatching FCM ${chemical} nudge to helper ${targetStaffId} for order #${shortId}`);

        const tokInfo = await resolveProcessTokenFallback(p);
        await sendFCMStageNudge({
          staffId: targetStaffId,
          orderId: p.orderId || p.id,
          title: isDetergent ? 'Add Detergent (3 Min)' : 'Add Softener (21 Min)',
          message: isDetergent
            ? `Order #${shortId} has reached 3 minutes in the wash cycle. Please add detergent to Washer now.`
            : `Order #${shortId} has reached 21 minutes (rinse cycle started). Please add fabric softener now.`,
          step,
          phase: chemical,
          actionLabel: isDetergent ? 'ADD DETERGENT NOW' : 'ADD SOFTENER NOW',
          tokenNumber: tokInfo.tokenNumber,
          tokensMap: tokInfo.tokensMap,
        });

        await docRef.set({
          stages: { [step]: { nudge: { [chemical]: {
            lastSentAt: admin.firestore.Timestamp.now(),
            sendCount: admin.firestore.FieldValue.increment(1),
          } } } },
        }, { merge: true });
      }
    }

    // 4. Hands-on stage reminders for Tagging & Packaging (10m initial, then every 5m) from shared snapshot
    for (const p of activeProcs) {
      const step = p.status;
      if (step !== 'tagging' && step !== 'packaging') continue;
      const stageData = p.stages?.[step];
      if (!stageData || !stageData.assignee) continue;

      if (!isHandsOnStageNudgeDue(stageData, step, now)) continue;

      const sd = staffMap.get(stageData.assignee);
      if (!sd || !isStaffAvailableForAutoAssign(sd)) continue;

      const targetStaffId = stageData.assignee;
      const shortId = (p.orderId || p.id).slice(-6).toUpperCase();
      const isTagging = step === 'tagging';
      const title = isTagging ? 'Tagging Reminder' : 'Packaging Reminder';
      const message = isTagging
        ? `Order #${shortId} has been in Tagging for 10+ minutes. Please finish tagging and submit to move it to the washer.`
        : `Order #${shortId} has been in Packaging for 10+ minutes. Please complete packaging and quality photos.`;
      const actionLabel = isTagging ? 'OPEN TAGGING' : 'COMPLETE PACKAGING';

      console.log(`[StageNudge] Dispatching FCM hands_on (${step}) reminder to helper ${targetStaffId} for order #${shortId}`);

      const tokInfo = await resolveProcessTokenFallback(p);
      await sendFCMStageNudge({
        staffId: targetStaffId,
        orderId: p.orderId || p.id,
        title,
        message,
        step,
        phase: 'hands_on',
        actionLabel,
        tokenNumber: tokInfo.tokenNumber,
        tokensMap: tokInfo.tokensMap,
      });

      await db.doc(`ops_process/${p.id}`).set({
        stages: {
          [step]: {
            nudge: {
              hands_on: {
                lastSentAt: admin.firestore.Timestamp.now(),
                sendCount: admin.firestore.FieldValue.increment(1),
              }
            }
          }
        }
      }, { merge: true });
    }

    // 5. Idle Machine Autopilot Alert (10-minute throttle per machine type via config/autopilotAlerts)
    const maxWashers = (resources && resources.washers) || 2;
    const maxDryers = (resources && resources.dryers) || 2;

    const occupiedWashers = getOccupiedMachines('getting_washed', activeProcs).length;
    const occupiedDryers = getOccupiedMachines('getting_dried', activeProcs).length;

    let waitingWashCount = 0;
    let waitingDryCount = 0;
    for (const p of activeProcs) {
      const cur = p.steps ? p.steps[p.currentIndex] : p.status;
      if (!cur || p.status === 'done' || p.status === 'cancelled') continue;
      const stg = p.stages?.[cur];
      if (stg?.completedAt) continue;

      if (cur === 'getting_washed' && !stg?.assignee) {
        waitingWashCount += 1;
      } else if (cur === 'tagging' && isWashRequiringService(p.serviceType) && (!stg?.assignee || !stg?.startedAt)) {
        waitingWashCount += 1;
      } else if (cur === 'getting_dried' && (!stg?.assignee || !stg?.startedAt)) {
        waitingDryCount += 1;
      }
    }

    const washerIdleCandidate = occupiedWashers < maxWashers && waitingWashCount > 0;
    const dryerIdleCandidate = occupiedDryers < maxDryers && waitingDryCount > 0;
    if (!washerIdleCandidate && !dryerIdleCandidate) return;

    const alertSnap = await db.doc('config/autopilotAlerts').get();
    const alertData = alertSnap.exists ? alertSnap.data() : {};

    const toMs = (t) => (!t ? 0 : typeof t.toMillis === 'function' ? t.toMillis() : typeof t === 'number' ? t : new Date(t).getTime());
    const IDLE_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
    const lastWasherAlertMs = toMs(alertData.lastWasherIdleAlertAt);
    const lastDryerAlertMs = toMs(alertData.lastDryerIdleAlertAt);

    const getIdleAlertRecipients = (step) => {
      const allowedHelpers = eligibleFloorHelpersForStep(step);
      const freeAllowed = allowedHelpers.filter((h) => !isDoingHandsOn(h));
      return Array.from(new Set([
        ...onShiftSupervisors.map((s) => s.uid),
        ...(freeAllowed.length > 0 ? freeAllowed : allowedHelpers).map((h) => h.uid),
      ]));
    };

    const alertPatch = {};

    if (washerIdleCandidate && now - lastWasherAlertMs >= IDLE_ALERT_COOLDOWN_MS) {
      const washRecipientIds = getIdleAlertRecipients('getting_washed');
      const emptyWashers = maxWashers - occupiedWashers;
      const msg = `⚡ Washer Idle! ${emptyWashers}/${maxWashers} washers empty with ${waitingWashCount} wash ${waitingWashCount === 1 ? 'order' : 'orders'} waiting on floor — tag & load now.`;
      console.log(`[AutopilotAlert] ${msg} (recipients: ${washRecipientIds.length})`);
      await Promise.allSettled(
        washRecipientIds.map((staffId) =>
          sendFCMStageNudge({
            staffId,
            orderId: 'autopilot_washer_idle',
            title: '⚡ Washer Idle!',
            message: msg,
            step: 'getting_washed',
            phase: 'idle_alert',
            actionLabel: 'LOAD WASHER',
          })
        )
      );
      alertPatch.lastWasherIdleAlertAt = admin.firestore.Timestamp.now();
    }

    if (dryerIdleCandidate && now - lastDryerAlertMs >= IDLE_ALERT_COOLDOWN_MS) {
      const dryRecipientIds = getIdleAlertRecipients('getting_dried');
      const emptyDryers = maxDryers - occupiedDryers;
      const msg = `⚡ Dryer Idle! ${emptyDryers}/${maxDryers} dryers empty with ${waitingDryCount} ${waitingDryCount === 1 ? 'order' : 'orders'} ready to dry.`;
      console.log(`[AutopilotAlert] ${msg} (recipients: ${dryRecipientIds.length})`);
      await Promise.allSettled(
        dryRecipientIds.map((staffId) =>
          sendFCMStageNudge({
            staffId,
            orderId: 'autopilot_dryer_idle',
            title: '⚡ Dryer Idle!',
            message: msg,
            step: 'getting_dried',
            phase: 'idle_alert',
            actionLabel: 'LOAD DRYER',
          })
        )
      );
      alertPatch.lastDryerIdleAlertAt = admin.firestore.Timestamp.now();
    }

    if (Object.keys(alertPatch).length > 0) {
      await db.doc('config/autopilotAlerts').set(alertPatch, { merge: true });
    }
  } catch (err) {
    console.error('[checkUnstartedMachineNudges] Error checking unstarted/unloaded machine nudges:', err);
  }
}

/**
 * 1-minute heartbeat cron (co-located in asia-south1, cpu: 0.25, concurrency: 1):
 * - Early-exits in 1 read overnight when zero staff are on shift.
 * - Shares a single ops_process snapshot across queue draining and stage/machine nudges.
 */
exports.scheduleDrainWaitingQueues = onSchedule({
  schedule: 'every 1 minutes',
  timeZone: 'Asia/Kolkata',
  ...ASIA_TRIGGER_OPTS,
}, async () => {
  const sharedContext = await loadSharedOpsContext({ includeProcesses: true });
  if (!sharedContext) return; // Zero staff on shift (1 read/min overnight)

  await Promise.allSettled([
    drainWaitingOpsQueues(null, { sharedContext, quiet: true }),
    drainScheduledRiderTasks(sharedContext),
  ]);
  await checkUnstartedMachineNudges(sharedContext);
});

// Keep the rider's task/queue in sync when an order's status changes elsewhere
// (e.g. canceled, or pickup_completed via the admin panel instead of opsStatusSync),
// or when an order is deleted entirely from the main Livfresh admin panel.
exports.syncTaskFromOrder = onDocumentWritten({ document: 'users/{userId}/orders/{orderId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return;

  const orderId = event.params.orderId;

  // If the order document was deleted from the main app/admin panel, clean up ops tasks
  if (!event.data.after.exists) {
    console.log(`[OrderDeleted] Order ${orderId} was deleted. Cleaning up ops tasks.`);
    try {
      const taskRef = db.doc(`ops_tasks/${orderId}`);
      const snap = await taskRef.get();
      if (snap.exists && snap.data().status !== 'cancelled') {
        await taskRef.update({ status: 'cancelled', cancelledAt: TS() });
      }
      await Promise.allSettled([
        db.doc(`ops_queue/${orderId}`).delete(),
        db.doc(`ops_delivery_tasks/${orderId}`).delete(),
        db.doc(`ops_process/${orderId}`).delete(),
        deleteProcessDocs(orderId),
      ]);
    } catch (err) {
      console.error(`syncTaskFromOrder cleanup on delete failed for ${orderId}:`, err);
    }
    return;
  }

  if (!event.data.before.exists) return; // creation is handled by autoAssignRider
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!before || !after) return;

  // Early-exit immediately on GPS/timestamp-only writes or unchanged status (0 Firestore reads)
  if (isOrderUpdateGpsOrTimestampOnly(before, after) || before.status === after.status) return;

  const trans = taskTransition(before.status, after.status);
  if (!trans) return;

  if (trans.dropQueue) {
    try {
      await db.doc(`ops_queue/${orderId}`).delete();
    } catch (err) {
      // Best-effort; a leftover queue entry is harmless (re-checked on catch-up).
      console.error(`syncTaskFromOrder: queue delete failed for ${orderId}`, err);
    }
    try {
      await db.doc(`ops_process/${orderId}`).delete();
    } catch (err) {
      console.error(`syncTaskFromOrder: process delete failed for ${orderId}`, err);
    }
  }

  if (trans.taskStatus) {
    try {
      const taskRef = db.doc(`ops_tasks/${orderId}`);
      const snap = await taskRef.get();
      // Cancel tasks in any non-cancelled state (not just 'pending') so that
      // orders cancelled from the main admin panel are properly cleaned up
      // even if the rider has already picked them up.
      if (snap.exists && snap.data().status !== 'cancelled') {
        await taskRef.update({
          status: trans.taskStatus,
          ...(trans.taskStatus === 'picked_up' ? { pickedUpAt: TS() } : { cancelledAt: TS() }),
        });
      }
    } catch (err) {
      console.error(`syncTaskFromOrder failed for ${orderId}`, err);
    }
  }

  const userId = event.params.userId;
  const vendorId = after?.vendorId || before?.vendorId;

  // Auto-assign tagging order to helpers on reaching pickup_completed
  if (trans.taskStatus === 'picked_up' || (after.status === 'pickup_completed' && before.status !== 'pickup_completed')) {
    await autoAssignTaggingOnPickup(orderId, after, userId, vendorId);
  }

    // Clean up delivery tasks when an order is cancelled.
    if (trans.dropQueue) {
      try {
        const delTaskRef = db.doc(`ops_delivery_tasks/${orderId}`);
        const delSnap = await delTaskRef.get();
        if (delSnap.exists) {
          await delTaskRef.delete();
        }
      } catch (err) {
        console.error(`syncTaskFromOrder: delivery task delete failed for ${orderId}`, err);
      }

      // Also clean up any ops_process docs for this order.
      await deleteProcessDocs(orderId, userId, vendorId);
    }

    if (trans.dropProcess) {
      try {
        const delTaskRef = db.doc(`ops_delivery_tasks/${orderId}`);
        const delSnap = await delTaskRef.get();
        if (delSnap.exists) {
          await delTaskRef.update({ status: 'delivered', deliveredAt: TS() });
        }
      } catch (err) {
        console.error(`syncTaskFromOrder: delivery task update failed for ${orderId}`, err);
      }
      
      try {
        await db.doc(`ops_queue/${orderId}`).delete();
      } catch (err) {}

      await deleteProcessDocs(orderId, userId, vendorId);
    }

    if (trans.cleanupProcess) {
      // Order became 'ready': remove any stuck ops_process docs so helpers stop
      // being offered tagging/processing steps for an already-finished order.
      // Do NOT touch the delivery task — syncDeliveryTask creates it as 'pending'.
      await deleteProcessDocs(orderId, userId, vendorId);
    }
  });

// When an order becomes 'ready' or has its delivery slot scheduled, sync delivery task for rider dispatch.
exports.syncDeliveryTask = onDocumentUpdated({ document: 'users/{userId}/orders/{orderId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return;
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!before || !after) return;

  // Early-exit immediately on GPS/timestamp-only writes (0 Firestore reads)
  if (isOrderUpdateGpsOrTimestampOnly(before, after)) return;

  const orderId = event.params.orderId;
  const userId = event.params.userId;

  // We care about two events:
  // 1. Status became 'ready'
  // 2. Status IS 'ready' and customer scheduled or changed deliveryDate / deliveryTime
  const justBecameReady = before.status !== 'ready' && after.status === 'ready';
  const slotUpdatedWhileReady = after.status === 'ready' && (
    before.deliveryDate !== after.deliveryDate ||
    before.deliveryTime !== after.deliveryTime ||
    before.deliverySlot !== after.deliverySlot
  );

  if (!justBecameReady && !slotUpdatedWhileReady) return;

  try {
    const deliveryTaskRef = db.doc(`ops_delivery_tasks/${orderId}`);
    const taskSnap = await deliveryTaskRef.get();
    const existingTask = taskSnap.exists ? taskSnap.data() : null;

    // R15: Never auto-assign orders placed on manual hold by a supervisor
    if (
      after.manualDeliveryHold === true ||
      (existingTask && (existingTask.manualHold === true || existingTask.status === 'manual_hold'))
    ) {
      console.log(`[syncDeliveryTask] Order ${orderId} is on manual delivery hold. Skipping auto-assign.`);
      return;
    }

    const deliveryAddress = pickupAddressFromOrder(after); // reuse same address helper
    const { bundleCount, bundleLabels } = await resolveOrderBundleInfo(orderId, after);

    const isExpress = isOrderExpress(after);
    const explicitSlot = Boolean(after.deliveryDate || after.deliverySlot);
    const deliveryDate = after.deliveryDate || after.deliverySlot || (isExpress ? getTodayDateString() : null);
    const deliveryTime = after.deliveryTime || (isExpress && !explicitSlot ? 'Express 6–8h Priority' : null);

    const hasSlot = Boolean(deliveryDate);
    const isDueForDispatch = hasSlot && isSlotDueForDispatch({ deliveryDate, deliveryTime, isExpress }, 20);

    // 1. If customer has NOT picked a slot yet (standard non-express orders):
    // Order sits on store rack waiting for customer to select slot.
    // Rider must NOT be assigned or notified.
    if (!hasSlot) {
      const payload = {
        orderId,
        userId,
        vendorId: after.vendorId || 'default',
        type: 'delivery',
        status: 'awaiting_slot',
        isExpress,
        assignee: null,
        assignedAt: null,
        acceptedAt: admin.firestore.FieldValue.delete(),
        deliveryAddress,
        latitude: extractLatitudeFromOrder(after) || (existingTask && extractLatitudeFromOrder(existingTask)) || null,
        longitude: extractLongitudeFromOrder(after) || (existingTask && extractLongitudeFromOrder(existingTask)) || null,
        deliveryDate: null,
        deliveryTime: null,
        deliveryOTP: after.deliveryOTP || null,
        customerName: after.customerName || after.userName || '',
        customerPhone: after.customerPhone || after.userPhone || '',
        items: nonEmptyItems(after.items, existingTask && existingTask.items),
        totalAmount: (after.totalAmount || (after.billDetails && after.billDetails.total) || after.cartTotal || (existingTask && existingTask.totalAmount)) || 0,
        billDetails: after.billDetails || (existingTask && existingTask.billDetails) || null,
        paymentStatus: after.paymentStatus || after.paymentMethod || 'pending',
        paymentMode: after.paymentMode || after.paymentMethod || '',
        bundleCount,
        bundleLabels,
        tokenNumber: after.tokenNumber || null,
        tokens: after.tokens || null,
        updatedAt: TS(),
        ...(!existingTask ? { createdAt: TS() } : {}),
      };
      await deliveryTaskRef.set(payload, { merge: true });
      console.log(`[syncDeliveryTask] Order ${orderId} is ready, awaiting customer slot selection on store rack.`);
      return;
    }

    // 2. Customer picked a slot, but it is NOT DUE YET (future date or later today):
    // Keep in store holding, do not dispatch to rider until dispatch window opens (20 mins before slot).
    if (!isDueForDispatch) {
      const payload = {
        orderId,
        userId,
        vendorId: after.vendorId || 'default',
        type: 'delivery',
        status: 'scheduled',
        isExpress,
        assignee: null,
        assignedAt: null,
        acceptedAt: admin.firestore.FieldValue.delete(),
        deliveryAddress,
        latitude: extractLatitudeFromOrder(after) || (existingTask && extractLatitudeFromOrder(existingTask)) || null,
        longitude: extractLongitudeFromOrder(after) || (existingTask && extractLongitudeFromOrder(existingTask)) || null,
        deliveryDate,
        deliveryTime,
        deliveryOTP: after.deliveryOTP || null,
        customerName: after.customerName || after.userName || '',
        customerPhone: after.customerPhone || after.userPhone || '',
        items: nonEmptyItems(after.items, existingTask && existingTask.items),
        totalAmount: (after.totalAmount || (after.billDetails && after.billDetails.total) || after.cartTotal || (existingTask && existingTask.totalAmount)) || 0,
        billDetails: after.billDetails || (existingTask && existingTask.billDetails) || null,
        paymentStatus: after.paymentStatus || after.paymentMethod || 'pending',
        paymentMode: after.paymentMode || after.paymentMethod || '',
        bundleCount,
        bundleLabels,
        tokenNumber: after.tokenNumber || null,
        tokens: after.tokens || null,
        updatedAt: TS(),
        ...(!existingTask ? { createdAt: TS() } : {}),
      };
      await deliveryTaskRef.set(payload, { merge: true });
      console.log(`[syncDeliveryTask] Order ${orderId} scheduled for later (${deliveryDate} ${deliveryTime || ''}). Holding on shelf.`);
      return;
    }

    // 3. Customer scheduled slot is DUE NOW (within 20 mins, overdue, or Express 6-8h):
    // Auto-dispatch to on-shift rider now!
    let riderUid = existingTask?.assignee || null;
    if (riderUid) {
      const riderSnap = await db.doc(`ops_staff/${riderUid}`).get();
      if (!riderSnap.exists || !isStaffAvailableForAutoAssign(riderSnap.data())) {
        riderUid = null;
      }
    }
    if (!riderUid) {
      riderUid = await selectRider(extractGeoFromOrder(after) || extractGeoFromOrder(existingTask));
    }

    const isNewlyAssignedRider = Boolean(riderUid && (!existingTask || existingTask.assignee !== riderUid));
    const nowTs = TS();
    const payload = {
      orderId,
      userId,
      vendorId: after.vendorId || 'default',
      type: 'delivery',
      status: riderUid ? 'out_for_delivery' : 'pending',
      isExpress,
      assignee: riderUid || null,
      ...(isNewlyAssignedRider ? { fcmSent: true } : {}),
      assignedAt: riderUid ? (isNewlyAssignedRider ? nowTs : (existingTask.assignedAt || nowTs)) : null,
      ...(isNewlyAssignedRider || !riderUid ? { acceptedAt: admin.firestore.FieldValue.delete() } : {}),
      deliveryAddress,
      latitude: extractLatitudeFromOrder(after) || (existingTask && extractLatitudeFromOrder(existingTask)) || null,
      longitude: extractLongitudeFromOrder(after) || (existingTask && extractLongitudeFromOrder(existingTask)) || null,
      deliveryDate,
      deliveryTime,
      deliveryOTP: after.deliveryOTP || null,
      customerName: after.customerName || after.userName || '',
      customerPhone: after.customerPhone || after.userPhone || '',
      items: nonEmptyItems(after.items, existingTask && existingTask.items),
      totalAmount: (after.totalAmount || (after.billDetails && after.billDetails.total) || after.cartTotal || (existingTask && existingTask.totalAmount)) || 0,
      billDetails: after.billDetails || (existingTask && existingTask.billDetails) || null,
      paymentStatus: after.paymentStatus || after.paymentMethod || 'pending',
      paymentMode: after.paymentMode || after.paymentMethod || '',
      bundleCount,
      bundleLabels,
      tokenNumber: after.tokenNumber || null,
      tokens: after.tokens || null,
      updatedAt: nowTs,
      ...(!existingTask ? { createdAt: nowTs } : {}),
    };

    await deliveryTaskRef.set(payload, { merge: true });

    if (riderUid) {
      const rStaffSnap = await db.doc(`ops_staff/${riderUid}`).get();
      const rStaffData = rStaffSnap.exists ? rStaffSnap.data() : null;
      const rName = rStaffData?.name || 'SpinZo Delivery Partner';
      const rPhone = rStaffData?.phone || '';
      const orderPatch = {
        status: 'out_for_delivery',
        outForDeliveryAt: nowTs,
        deliveryRiderId: riderUid,
        deliveryRiderName: rName,
        deliveryRiderPhone: rPhone,
        deliveryRider: { id: riderUid, name: rName, phone: rPhone },
        riderId: riderUid,
        riderName: rName,
        updatedAt: nowTs,
      };
      await db.doc(`users/${userId}/orders/${orderId}`).set(orderPatch, { merge: true });
      const vId = after.vendorId || 'default';
      await db.doc(`vendors/${vId}/orders/${orderId}`).set(orderPatch, { merge: true });
    }

    if (riderUid && (!existingTask || existingTask.assignee !== riderUid)) {
      await sendFCMOrderAssignment({
        staffId: riderUid,
        orderId,
        taskType: isExpress ? '⚡ Express Delivery (6-8h)' : 'delivery',
        customerName: after.customerName || after.userName || '',
        address: deliveryAddress,
        slot: `${deliveryDate || ''} ${deliveryTime || ''}`.trim(),
        isInstant: isExpress,
        tokenNumber: after.tokenNumber || '',
        tokensMap: after.tokens || null,
      });
      console.log(`[syncDeliveryTask] Outbound delivery for order ${orderId} (slot: ${deliveryDate} ${deliveryTime}) auto-assigned to rider ${riderUid}`);
    } else if (!riderUid) {
      console.log(`[syncDeliveryTask] Order ${orderId} due today (${deliveryDate}), but no rider currently on-shift. Set to pending.`);
    }
  } catch (err) {
    console.error(`syncDeliveryTask failed for ${orderId}`, err);
  }
});

async function handleOpsProcessing(request) {
  try {
    const auth = request.auth;
    if (!auth) return { ok: false, error: 'unauthorized' };
    const phone = normalizePhone(auth.token && auth.token.phone_number);
    if (!phone) return { ok: false, error: 'unauthorized' };

    const data = request.data || {};
    const action = data.action;
    const orderId = (typeof data.orderId === 'string' && data.orderId)
      ? data.orderId
      : (typeof data.processId === 'string' && data.processId ? data.processId : '');
    if (!orderId || typeof orderId !== 'string') return { ok: false, error: 'invalid_input' };
    if (!['claim', 'acceptStep', 'startStep', 'completeStep', 'completePackaging', 'printLabels', 'scanGarment', 'scanGarmentsBatch', 'tagAllGarments', 'unregisterGarment', 'submitTagging', 'printBundleLabels', 'editOrder', 'markChemicalAdded', 'snoozeNudge', 'reportDamage'].includes(action)) {
      return { ok: false, error: 'invalid_input' };
    }

    // Sanitize orderId and processId (handling composite IDs like orderId__wash_fold)
    let realOrderId = orderId;
    if (realOrderId.includes('__')) {
      realOrderId = realOrderId.split('__')[0];
    }
    const processId = data.processId || orderId;
    const processRef = db.doc(`ops_process/${processId}`);

    const processOnlyActions = new Set([
      'acceptStep',
      'printLabels',
      'printBundleLabels',
      'scanGarment',
      'scanGarmentsBatch',
      'tagAllGarments',
      'unregisterGarment',
      'markChemicalAdded',
      'snoozeNudge',
    ]);
    const needTaskLookup = !data.userId || (!data.vendorId && !processOnlyActions.has(action));
    const needCallerStaff = ['claim', 'acceptStep', 'startStep', 'reportDamage'].includes(action);

    // Parallel preamble: 1 RTT instead of 3-4 sequential reads
    const [rosterSnap, processSnap, initialTaskSnap, initialCallerStaffSnap] = await Promise.all([
      db.doc('config/opsStaff').get(),
      processRef.get(),
      needTaskLookup ? db.doc(`ops_tasks/${realOrderId}`).get() : Promise.resolve(null),
      needCallerStaff ? db.doc(`ops_staff/${auth.uid}`).get() : Promise.resolve(null),
    ]);

    const rosterPhones = rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {};
    let role = rosterPhones[phone];
    let callerStaffSnap = initialCallerStaffSnap;
    if (!role) {
      if (!callerStaffSnap) {
        callerStaffSnap = await db.doc(`ops_staff/${auth.uid}`).get();
      }
      if (callerStaffSnap.exists) {
        role = callerStaffSnap.data().role;
      }
    }
    if (role !== 'helper' && role !== 'iron' && role !== 'supervisor' && role !== 'rider' && role !== 'admin') return { ok: false, error: 'unauthorized' };

    // Riders may only use editOrder via this endpoint; all other actions are helper/supervisor/iron only.
    if (role === 'rider' && action !== 'editOrder') {
      return { ok: false, error: 'unauthorized' };
    }

    let taskSnap = initialTaskSnap;
    if (needTaskLookup && (!taskSnap || !taskSnap.exists) && realOrderId !== orderId) {
      taskSnap = await db.doc(`ops_tasks/${orderId}`).get();
    }
    const task = taskSnap && taskSnap.exists ? taskSnap.data() : null;
    let userId = (data.userId && typeof data.userId === 'string' ? data.userId : null) || (task && task.userId);
    let vendorId = (data.vendorId && typeof data.vendorId === 'string' ? data.vendorId : null);

    if (processSnap.exists) {
      const pd = processSnap.data();
      if (pd.orderId && !pd.orderId.includes('__')) realOrderId = pd.orderId;
      if (pd.parentOrderId && !pd.parentOrderId.includes('__')) realOrderId = pd.parentOrderId;
      if (!userId) userId = pd.userId;
      if (!vendorId && pd.vendorId) vendorId = pd.vendorId;
    }

    // Fallback 1: try ops_queue (parked orders awaiting pickup or helper claim)
    if (!userId && !processOnlyActions.has(action)) {
      let queueSnap = await db.doc(`ops_queue/${realOrderId}`).get();
      if (!queueSnap.exists && realOrderId !== orderId) {
        queueSnap = await db.doc(`ops_queue/${orderId}`).get();
      }
      if (queueSnap.exists) {
        const qd = queueSnap.data();
        userId = qd.userId;
        if (!vendorId && qd.vendorId) vendorId = qd.vendorId;
      }
    }

    // Fallback 2: collectionGroup search across orders if task/process docs were not present
    if (!userId && !processOnlyActions.has(action)) {
      try {
        const cgSnap = await db.collectionGroup('orders')
          .where(admin.firestore.FieldPath.documentId(), '==', realOrderId)
          .limit(1)
          .get();
        if (!cgSnap.empty) {
          const orderDoc = cgSnap.docs[0];
          const od = orderDoc.data();
          userId = od.userId || (orderDoc.ref.parent && orderDoc.ref.parent.parent && orderDoc.ref.parent.parent.id);
          if (!vendorId && od.vendorId) vendorId = od.vendorId;
        }
      } catch (e) {
        console.warn('collectionGroup fallback for realOrderId failed:', e);
      }
    }

    // Process-only actions operate directly on ops_process and don't strictly require userId
    if (!userId && processOnlyActions.has(action)) {
      userId = 'ops_internal';
    }

    if (!userId) return { ok: false, error: 'not_found' };

    const orderRef = db.doc(`users/${userId}/orders/${realOrderId}`);
    if (!vendorId && !processOnlyActions.has(action)) {
      const orderSnap = await orderRef.get();
      if (orderSnap.exists && orderSnap.data().vendorId) {
        vendorId = orderSnap.data().vendorId;
      }
    }
    if (!vendorId && task && task.vendorId) vendorId = task.vendorId;
    if (!vendorId) vendorId = 'default';
    const now = admin.firestore.Timestamp.now();

    // ── Edit Order ──────────────────────────────────────────────────────────
    // Allows riders/supervisors to modify order items (weight, piece count) before processing.
    if (action === 'editOrder') {
    const { items, totalAmount, billDetails } = data;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return { ok: false, error: 'invalid_input' };
    }

    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) return { ok: false, error: 'not_found' };
    const order = orderSnap.data();

    // Check if order is editable: allowed during pre-processing or actively in tagging stage
    let procDocs = [];
    if (order.status === 'processing') {
      const procSnap = await db.collection('ops_process')
        .where('orderId', '==', realOrderId)
        .get();
      if (!procSnap.empty) {
        procDocs = procSnap.docs.map(d => d.data());
      }
    }

    // Supervisors/admins may correct weights at any active stage (e.g. weight
    // re-checked after tagging); riders/helpers stay limited to pre-processing/tagging.
    const isSupervisorRole = role === 'supervisor' || role === 'admin';
    const supervisorEditable = isSupervisorRole && ['processing', 'ready'].includes(order.status);
    if (!supervisorEditable && !isOrderEditable(order, procDocs)) {
      return { ok: false, error: 'order_already_processing' };
    }

    try {
      // Server-side guard: Express orders are always billed at 1.55x, even if
      // an older client app sends standard-rate prices.
      const express = isOrderExpress(order);
      let finalItems = items;
      let finalBill = billDetails || order.billDetails || null;
      let resolvedTotal = totalAmount !== undefined ? totalAmount : (order.totalAmount ?? 0);
      if (express) {
        const baseBill = billDetails || order.billDetails || {};
        const priced = applyExpressPricing(items, baseBill);
        finalItems = priced.items;
        resolvedTotal = priced.total;
        finalBill = { ...baseBill, isExpress: true, itemTotal: priced.itemTotal, total: priced.total };
      }
      const updateData = {
        items: finalItems,
        totalAmount: resolvedTotal,
        billDetails: finalBill || { total: resolvedTotal, itemTotal: resolvedTotal, deliveryFee: 0, discount: 0 },
        updatedAt: admin.firestore.Timestamp.now(),
        lastEditedBy: auth.uid,
      };
      if (order.totalAmount === 0 && resolvedTotal > 0 && order.paymentStatus === 'paid') {
        updateData.paymentStatus = 'pending';
      } else if (resolvedTotal === 0 && (order.paymentMode === 'credit' || (Array.isArray(order.items) && order.items.every(i => i && i.isCreditItem)))) {
        updateData.paymentStatus = 'paid';
      }
      await orderRef.update(updateData);
      // Also update the vendor mirror
      await db.doc(`vendors/${vendorId}/orders/${realOrderId}`).set(updateData, { merge: true });

      // Update rider task mirror if it exists
      try {
        const taskRef = db.doc(`ops_tasks/${realOrderId}`);
        const tSnap = await taskRef.get();
        if (tSnap.exists) {
          await taskRef.set({
            items: updateData.items,
            totalAmount: updateData.totalAmount,
            billDetails: updateData.billDetails,
            updatedAt: updateData.updatedAt,
          }, { merge: true });
        }
      } catch (taskErr) {
        console.warn('Failed to mirror editOrder to ops_tasks', taskErr);
      }

      // Update ops_queue mirror if it exists
      try {
        const queueRef = db.doc(`ops_queue/${realOrderId}`);
        const qSnap = await queueRef.get();
        if (qSnap.exists) {
          await queueRef.set({
            items: updateData.items,
            totalAmount: updateData.totalAmount,
            billDetails: updateData.billDetails,
            updatedAt: updateData.updatedAt,
          }, { merge: true });
        }
      } catch (queueErr) {
        console.warn('Failed to mirror editOrder to ops_queue', queueErr);
      }

      return { ok: true, totalAmount: updateData.totalAmount, isExpress: express };
    } catch (err) {
      console.error('opsProcessing editOrder failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'claim') {
    // Claim = start the tagging stage. A helper claiming an order begins tagging it.
    // If a supervisor/admin specifies data.helperId, assign directly to that helper!
    const isSupervisor = role === 'supervisor' || role === 'admin';
    const targetUid = (isSupervisor && data.helperId) ? data.helperId : auth.uid;

    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) return { ok: false, error: 'not_found' };
    const order = orderSnap.data();
    if (order.status !== 'pickup_completed') return { ok: false, error: 'invalid_state' };

    // Get tokens assigned at pickup (map: serviceType → tokenNumber)
    const tokens = order.tokens || {};

    // Split into service groups
    const serviceGroups = splitOrderIntoServices(order);
    const prodStep = firstProductionStep(opsStepsForOrder(order)); // For backwards compatibility
    const helperRules = await loadHelperAssignmentRules();

    try {
      const result = await db.runTransaction(async (tx) => {
        const orderFresh = (await tx.get(orderRef)).data();
        if (orderFresh.status !== 'pickup_completed') return { ok: false, error: 'invalid_state' };

        // Check none already claimed
        for (const group of serviceGroups) {
          const processKey = group.processKey || group.serviceType;
          const processId = `${orderId}__${processKey}`;
          const snap = await tx.get(db.doc(`ops_process/${processId}`));
          if (snap.exists) return { ok: false, error: 'already_claimed' };
        }

        const staffSnap = await tx.get(db.doc(`ops_staff/${targetUid}`));
        const targetStaff = staffSnap.exists ? staffSnap.data() : {};
        const targetName = targetStaff.name || '';

        // Create N process docs
        for (const group of serviceGroups) {
          const processKey = group.processKey || group.serviceType;
          const processId = `${orderId}__${processKey}`;
          const steps = stepsForServiceType(group.serviceType);
          const tokenKey = group.tokenKey || group.processKey || group.serviceType;
          
          if (!isSupervisor && !stageRoleGate(steps[0], targetStaff.role || role, targetStaff.phone || phone, helperRules)) {
             // Rollback/error if helper role is unauthorized for tagging
             throw new Error('unauthorized');
          }

          tx.set(db.doc(`ops_process/${processId}`), {
            id: processId,
            orderId,
            parentOrderId: orderId,
            serviceType: group.serviceType,
            serviceLabel: group.label,
            userId,
            vendorId,
            steps,
            currentIndex: 0,
            status: steps[0],
            tokenNumber: resolveToken(tokens, tokenKey) || resolveToken(tokens, group.serviceType) || data.tokenNumber || order.tokenNumber || '',
            siblingCount: serviceGroups.length,
            loadIndex: group.loadIndex || 1,
            loadCount: group.loadCount || 1,
            stages: {
              [steps[0]]: {
                assignee: targetUid,
                assigneeName: targetName,
                acceptedAt: now,
                startedAt: now,
                queuedAt: now,
                assignedAt: now,
                assignedBy: isSupervisor ? auth.uid : 'self_claim',
              }
            },
            garments: { count: null, labelsPrintedAt: null, labels: [], registered: [], submittedAt: null },
            claimedAt: now,
            customerName: order.customerName || order.userName || '',
          });
        }

        // Update target helper's active task
        tx.update(db.doc(`ops_staff/${targetUid}`), {
          activeHelperTask: { orderId, step: 'tagging' }
        });

        // Update customer order to 'processing'
        const updateData = { 
          status: 'processing', 
          updatedAt: now, 
          subProcessCount: serviceGroups.length 
        };
        if (prodStep) updateData.processingStep = prodStep;
        
        tx.update(orderRef, updateData);
        tx.set(db.doc(`vendors/${vendorId}/orders/${orderId}`), updateData, { merge: true });
        
        return { ok: true };
      });

      if (result.ok && targetUid && targetUid !== auth.uid) {
        try {
          const isSupPush = Boolean(isSupervisor && data.helperId);
          await sendFCMOrderAssignment({
            staffId: targetUid,
            orderId,
            taskType: 'step',
            customerName: order.customerName || order.userName || '',
            step: 'tagging',
            stepName: 'tagging',
            assignedBySupervisor: isSupPush,
            isSupervisorOverride: isSupPush,
            tokenNumber: data.tokenNumber || order.tokenNumber || '',
            tokensMap: tokens,
          });
        } catch (fcmErr) {
          console.warn('[claim] FCM send error:', fcmErr);
        }
      }

      return result;
    } catch (err) {
      if (err.message === 'unauthorized') return { ok: false, error: 'unauthorized' };
      console.error('opsProcessing claim failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'acceptStep') {
    if (!processSnap.exists) return { ok: false, error: 'not_found' };
    const process = processSnap.data();
    const step = process.steps[process.currentIndex];
    if (!step) return { ok: false, error: 'invalid_state' };

    const stage = process.stages && process.stages[step];
    const isSupervisorPushed = Boolean(
      stage &&
      stage.assignee === auth.uid &&
      stage.assignedBy &&
      stage.assignedBy !== 'system_auto' &&
      stage.assignedBy !== 'self_claim'
    );
    if (!isSupervisorPushed) {
      const helperRules = await loadHelperAssignmentRules();
      if (!stageRoleGate(step, role, phone, helperRules)) return { ok: false, error: 'unauthorized' };
    }

    if (stage && stage.assignee && stage.assignee !== auth.uid) return { ok: false, error: 'already_claimed' };

    const staffSnap = callerStaffSnap || await db.doc(`ops_staff/${auth.uid}`).get();
    const name = staffSnap.exists ? staffSnap.data().name || '' : '';
    const hasStaffDoc = staffSnap.exists;

    try {
      const result = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(processRef);
        if (!freshSnap.exists) return { ok: false, error: 'not_found' };
        const fresh = freshSnap.data();
        const freshStep = fresh.steps[fresh.currentIndex];
        if (freshStep !== step) return { ok: false, error: 'invalid_state' };
        const s = fresh.stages && fresh.stages[step];
        if (s && s.assignee && s.assignee !== auth.uid) return { ok: false, error: 'already_claimed' };

        const isMachineTask = step === 'getting_washed' || step === 'getting_dried';
        tx.update(processRef, {
          stages: {
            ...(fresh.stages || {}),
            [step]: {
              ...(s || {}),
              assignee: auth.uid,
              assigneeName: name,
              acceptedAt: now,
              queuedAt: s?.queuedAt || now,
              ...(isMachineTask ? {} : { startedAt: s?.startedAt || now })
            },
          },
        });

        // Fold activeHelperTask update directly into the acceptStep transaction
        if (hasStaffDoc) {
          tx.update(db.doc(`ops_staff/${auth.uid}`), {
            activeHelperTask: { orderId: fresh.orderId || realOrderId, step }
          });
        }

        return { ok: true };
      });
      return result;
    } catch (err) {
      console.error('opsProcessing acceptStep failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'startStep') {
    if (!processSnap.exists) return { ok: false, error: 'not_found' };
    const process = processSnap.data();
    const steps = Array.isArray(process.steps) ? process.steps : [];
    const step = steps[process.currentIndex];
    if (!step) return { ok: false, error: 'invalid_state' };

    const stage = process.stages && process.stages[step];
    const isSupervisorPushed = Boolean(
      stage &&
      stage.assignee === auth.uid &&
      stage.assignedBy &&
      stage.assignedBy !== 'system_auto' &&
      stage.assignedBy !== 'self_claim'
    );
    if (!isSupervisorPushed) {
      const helperRules = await loadHelperAssignmentRules();
      if (!stageRoleGate(step, role, phone, helperRules)) return { ok: false, error: 'unauthorized' };
    }

    if (stage && stage.startedAt) return { ok: true, status: 'already_started', step };

    const lateStartSyncInput = data.lateStartSync && typeof data.lateStartSync === 'object' ? data.lateStartSync : null;
    let parsedSync = null;
    if (lateStartSyncInput) {
      if (step !== 'getting_washed' && step !== 'getting_dried') {
        return { ok: false, error: 'sync_not_supported', message: 'Timer sync is only available for washing and drying.' };
      }
      const cycleDurationMin = step === 'getting_washed' ? 36 : 40;
      const remainingMin = Math.round(Number(lateStartSyncInput.remainingMinutes));
      if (!Number.isFinite(remainingMin) || remainingMin < 1 || remainingMin >= cycleDurationMin) {
        return { ok: false, error: 'invalid_remaining_minutes', message: `Remaining minutes must be between 1 and ${cycleDurationMin - 1}.` };
      }
      const displayPhotoUrl = typeof lateStartSyncInput.displayPhotoUrl === 'string' ? lateStartSyncInput.displayPhotoUrl.trim() : '';
      if (!displayPhotoUrl) {
        return { ok: false, error: 'display_photo_required', message: 'Please capture a photo of the machine timer display.' };
      }
      parsedSync = {
        cycleDurationMin,
        remainingMin,
        displayPhotoUrl,
        detergentAlreadyAdded: Boolean(lateStartSyncInput.detergentAlreadyAdded),
        fineAmount: 50,
      };
    }

    const staffSnap = callerStaffSnap || await db.doc(`ops_staff/${auth.uid}`).get();
    const staffData = staffSnap.exists ? staffSnap.data() : null;
    const name = staffData ? (staffData.name || '') : '';
    const shouldClearActiveTask =
      (step === 'getting_washed' || step === 'getting_dried') &&
      Boolean(staffData && staffData.activeHelperTask && staffData.activeHelperTask.step === step);

    try {
      const result = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(processRef);
        if (!freshSnap.exists) return { ok: false, error: 'not_found' };
        const fresh = freshSnap.data();
        const fSteps = Array.isArray(fresh.steps) ? fresh.steps : [];
        const freshStep = fSteps[fresh.currentIndex];
        if (freshStep !== step) return { ok: false, error: 'invalid_state' };
        const s = fresh.stages && fresh.stages[step];
        if (s && s.startedAt) return { ok: true, status: 'already_started', step };
        // A stage owned by another helper can't be started by me UNLESS it's a machine step and the assignee is on break / off-shift.
        if (s && s.assignee && s.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin') {
          let canCoverBreak = false;
          if (step === 'getting_washed' || step === 'getting_dried') {
            const ownerSnap = await tx.get(db.doc(`ops_staff/${s.assignee}`));
            if (!ownerSnap.exists || !isStaffAvailableForAutoAssign(ownerSnap.data())) {
              canCoverBreak = true;
            }
          }
          if (!canCoverBreak) return { ok: false, error: 'already_claimed' };
        }

        const fineTargetUid = (s && s.assignee) || auth.uid;
        const fineTargetName = (s && s.assignee) ? (s.assigneeName || '') : name;
        const nowMs = now.toMillis();
        const todayIstStr = new Date(nowMs + (5.5 * 3600 * 1000)).toISOString().split('T')[0];
        const fineShiftRef = parsedSync ? db.doc(`ops_attendance/${fineTargetUid}/shifts/${todayIstStr}`) : null;

        // Parallelize order status check + machine capacity guard + attendance shift reads before writes
        const needsOrderCheck = isProductionStep(step);
        const needsCapacityCheck = ['getting_washed', 'getting_dried', 'getting_ironed'].includes(step);
        const [orderFreshSnap, resSnap, activeSnap, fineShiftSnap] = await Promise.all([
          needsOrderCheck ? tx.get(orderRef) : Promise.resolve(null),
          needsCapacityCheck ? tx.get(db.doc('config/storeResources')) : Promise.resolve(null),
          needsCapacityCheck ? tx.get(db.collection('ops_process').where('status', '==', step)) : Promise.resolve(null),
          fineShiftRef ? tx.get(fineShiftRef) : Promise.resolve(null),
        ]);

        if (needsOrderCheck && orderFreshSnap && orderFreshSnap.exists) {
          const orderFresh = orderFreshSnap.data();
          if (orderFresh && orderFresh.status && orderFresh.status !== 'processing') {
            return { ok: false, error: 'invalid_state' };
          }
        }

        if (needsCapacityCheck) {
          const resData = resSnap && resSnap.exists ? resSnap.data() : {};
          const maxCapacity = step === 'getting_washed'
            ? (resData.washers ?? 2)
            : step === 'getting_dried'
              ? (resData.dryers ?? 2)
              : (resData.ironingStations ?? 2);

          let runningCount = 0;
          activeSnap.forEach((doc) => {
            if (doc.id === processRef.id) return;
            const d = doc.data();
            const st = d.stages && d.stages[step];
            if (st && st.startedAt && !st.completedAt) {
              runningCount += 1;
            }
          });

          if (runningCount >= maxCapacity && role !== 'admin') {
            const stepTitle = step === 'getting_washed' ? 'washers' : step === 'getting_dried' ? 'dryers' : 'ironing stations';
            return {
              ok: false,
              error: 'machine_capacity_reached',
              message: `All ${maxCapacity} ${stepTitle} are currently running. Wait for an active cycle to complete before starting another.`
            };
          }
        }

        let effectiveStartedAt = now;
        let lateStartSyncRecord = null;
        let syncedDetergentAt = null;

        if (parsedSync) {
          const rawElapsedMin = parsedSync.cycleDurationMin - parsedSync.remainingMin;
          let effectiveStartedAtMs = nowMs - rawElapsedMin * 60000;
          const assignedAtMs = s && s.assignedAt
            ? (typeof s.assignedAt.toMillis === 'function' ? s.assignedAt.toMillis() : new Date(s.assignedAt).getTime())
            : 0;
          if (assignedAtMs > 0 && assignedAtMs <= nowMs && effectiveStartedAtMs < assignedAtMs) {
            effectiveStartedAtMs = assignedAtMs;
          }
          const backdatedMin = Math.max(1, Math.round((nowMs - effectiveStartedAtMs) / 60000));
          effectiveStartedAt = admin.firestore.Timestamp.fromMillis(effectiveStartedAtMs);
          lateStartSyncRecord = {
            remainingMin: parsedSync.remainingMin,
            backdatedMin,
            cycleDurationMin: parsedSync.cycleDurationMin,
            tappedAt: now,
            displayPhotoUrl: parsedSync.displayPhotoUrl,
            fineAmount: parsedSync.fineAmount,
            fineAppliedTo: fineTargetUid,
            fineAppliedToName: fineTargetName,
          };
          if (step === 'getting_washed' && parsedSync.detergentAlreadyAdded && !(s && s.detergentAddedAt)) {
            syncedDetergentAt = admin.firestore.Timestamp.fromMillis(Math.min(nowMs, effectiveStartedAtMs + 3 * 60000));
          }
        }

        // Keep the existing owner (a supervisor pressing Start for a helper must not steal it).
        tx.update(processRef, {
          stages: {
            ...(fresh.stages || {}),
            [step]: {
              ...(s || {}),
              assignee: fineTargetUid,
              assigneeName: fineTargetName,
              acceptedAt: (s && s.acceptedAt) || now,
              queuedAt: s?.queuedAt || now,
              startedAt: effectiveStartedAt,
              ...(lateStartSyncRecord ? { lateStartSync: lateStartSyncRecord } : {}),
              ...(syncedDetergentAt ? { detergentAddedAt: syncedDetergentAt } : {}),
            },
          },
        });

        // Atomically record ₹50 late-start fine on the helper's shift attendance doc
        if (parsedSync && fineShiftRef && lateStartSyncRecord) {
          const prevShift = fineShiftSnap && fineShiftSnap.exists ? fineShiftSnap.data() : {};
          const prevCount = Number(prevShift.missedStartCount || 0);
          const prevFine = Number(prevShift.missedStartFine || 0);
          const prevEvents = Array.isArray(prevShift.missedStartEvents) ? prevShift.missedStartEvents : [];
          tx.set(fineShiftRef, {
            staffId: fineTargetUid,
            date: todayIstStr,
            missedStartCount: prevCount + 1,
            missedStartFine: prevFine + parsedSync.fineAmount,
            missedStartEvents: [
              ...prevEvents,
              {
                orderId: realOrderId,
                processId: processRef.id,
                step,
                remainingMin: lateStartSyncRecord.remainingMin,
                backdatedMin: lateStartSyncRecord.backdatedMin,
                displayPhotoUrl: lateStartSyncRecord.displayPhotoUrl,
                fineAmount: parsedSync.fineAmount,
                at: nowMs,
              },
            ],
          }, { merge: true });
        }

        // Free helper active hands-on task atomically when machine cycle starts
        if (shouldClearActiveTask) {
          tx.update(db.doc(`ops_staff/${auth.uid}`), {
            activeHelperTask: admin.firestore.FieldValue.delete()
          });
        }

        // Production processingStep is written ONLY for production steps
        if (isProductionStep(step)) {
          const updateData = { processingStep: step, updatedAt: now };
          tx.set(orderRef, updateData, { merge: true });
          tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
        }
        return {
          ok: true,
          step,
          ...(lateStartSyncRecord ? { lateStartSync: lateStartSyncRecord } : {}),
        };
      });

      // Queue draining after startedAt transition is handled asynchronously by onOpsProcessUpdated trigger.
      return result;
    } catch (err) {
      console.error('opsProcessing startStep failed', err);
      return { ok: false, error: 'server_error', message: err?.message || String(err) };
    }
  }

  if (action === 'completeStep') {
    try {
      const result = await db.runTransaction(async (tx) => {
        const processSnap = await tx.get(processRef);
        if (!processSnap.exists) return { ok: false, error: 'not_found' };
        const process = processSnap.data();
        const rawSteps = Array.isArray(process.steps) ? process.steps : [];
        const steps =
          process.serviceType === 'premium_laundry' && !rawSteps.includes('getting_ironed')
            ? ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging']
            : rawSteps;
        const step = steps[process.currentIndex];
        
        // Tagging completion goes only through submitTagging (enforces the garment
        // count/registration checks and sets garments.submittedAt).
        if (step === 'tagging') return { ok: false, error: 'use_submit' };
        
        // Packaging completion goes through completePackaging
        if (step === 'packaging') return { ok: false, error: 'use_complete_packaging' };
        
        const stage = process.stages && process.stages[step];
        const isMachine = step === 'getting_washed' || step === 'getting_dried';
        // Allow the assigned helper, any supervisor/admin, OR a working floor helper covering an on-break/off-shift helper's machine
        if (!stage) {
          return { ok: false, error: 'unauthorized' };
        }
        if (stage.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin') {
          let canCoverBreak = false;
          if (isMachine && stage.assignee) {
            const ownerSnap = await tx.get(db.doc(`ops_staff/${stage.assignee}`));
            if (!ownerSnap.exists || !isStaffAvailableForAutoAssign(ownerSnap.data())) {
              canCoverBreak = true;
            }
          }
          if (!canCoverBreak) return { ok: false, error: 'unauthorized' };
        }
        if (!stage.startedAt) return { ok: false, error: 'invalid_state' };
        if (stage.completedAt) return { ok: true, status: 'already_completed', step };

        const startedAtMs = stage.startedAt ? (typeof stage.startedAt.toMillis === 'function' ? stage.startedAt.toMillis() : new Date(stage.startedAt).getTime()) : now.toMillis();
        const durationSec = Math.max(0, (now.toMillis() - startedAtMs) / 1000);

        // Accidental completion guard: minimum 30 minutes (1800s) for wash/dry cycles
        if (isMachine && durationSec < 1800 && role !== 'supervisor' && role !== 'admin' && !data.forceOverride) {
          return { ok: false, error: 'cycle_in_progress', message: 'Machine cycle is still running. Minimum 30 minutes required before unload.' };
        }

        const completedAt = now;
        const acceptedAtMs = stage.acceptedAt ? (typeof stage.acceptedAt.toMillis === 'function' ? stage.acceptedAt.toMillis() : new Date(stage.acceptedAt).getTime()) : startedAtMs;

        const durationMs = Math.max(0, completedAt.toMillis() - startedAtMs);
        const acceptToCompleteMs = Math.max(0, completedAt.toMillis() - acceptedAtMs);
        const acceptToCompleteMin = Math.round(acceptToCompleteMs / 60000);
        const startToCompleteMin = Math.round(durationMs / 60000);

        const nextIndex = (process.currentIndex || 0) + 1;
        const nextStatus = nextIndex < steps.length ? steps[nextIndex] : 'done';

        // NOTE: In Firestore transactions, ALL READS MUST EXECUTE BEFORE ANY WRITES.
        // Read all sibling processes when siblingCount > 1 for multi-load aggregation & completion check,
        // and read assignee's ops_staff doc once to guard activeHelperTask cleanup & resolve fallback assigneeName.
        const siblingCount = process.siblingCount || 1;
        const parentId = process.parentOrderId || realOrderId;
        const assigneeUidForLookup = stage.assignee || (!stage.assigneeName ? auth.uid : null);
        const [allProcessesSnap, assigneeStaffSnap] = await Promise.all([
          siblingCount > 1
            ? tx.get(db.collection('ops_process').where('parentOrderId', '==', parentId))
            : Promise.resolve(null),
          assigneeUidForLookup
            ? tx.get(db.doc(`ops_staff/${assigneeUidForLookup}`))
            : Promise.resolve(null),
        ]);
        const resolvedAssigneeName = stage.assigneeName || (assigneeStaffSnap && assigneeStaffSnap.exists ? (assigneeStaffSnap.data().name || '') : '');

        // --- BEGIN WRITES ---
        const updatedStages = {
          ...(process.stages || {}),
          [step]: {
            ...stage,
            completedAt,
            durationMs,
            acceptToCompleteMin,
            startToCompleteMin,
          },
          ...(nextStatus !== 'done' ? {
            [nextStatus]: {
              ...(process.stages?.[nextStatus] || {}),
              queuedAt: completedAt,
            }
          } : {})
        };
        tx.update(processRef, {
          steps,
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        });

        // Clear activeHelperTask for the helper who completed this step (guarded against missing ops_staff doc)
        if (stage.assignee && assigneeStaffSnap && assigneeStaffSnap.exists) {
          tx.update(db.doc(`ops_staff/${stage.assignee}`), {
            activeHelperTask: admin.firestore.FieldValue.delete()
          });
        }

        // Dual-write to ops_stage_metrics for permanent historical tracking
        const todayStr = new Date(completedAt.toMillis() + (5.5 * 3600 * 1000)).toISOString().split('T')[0];
        const metricRef = db.doc(`ops_stage_metrics/${processRef.id}__${step}`);
        const stepGarmentCount = process.garments && Number(process.garments.count) > 0
          ? Number(process.garments.count)
          : (Array.isArray(process.garments?.registered) && process.garments.registered.length > 0
            ? process.garments.registered.length
            : 0);
        tx.set(metricRef, {
          processId: processRef.id,
          orderId: process.orderId || realOrderId,
          parentOrderId: process.parentOrderId || realOrderId,
          step,
          serviceType: process.serviceType || 'wash_fold',
          serviceLabel: process.serviceLabel || '',
          ...(stepGarmentCount > 0 ? { garmentCount: stepGarmentCount } : {}),
          loadIndex: process.loadIndex || 1,
          loadCount: process.loadCount || process.siblingCount || 1,
          assignee: stage.assignee || auth.uid,
          assigneeName: resolvedAssigneeName,
          acceptedAt: stage.acceptedAt || stage.startedAt || completedAt,
          startedAt: stage.startedAt || completedAt,
          completedAt,
          acceptToCompleteMin,
          startToCompleteMin,
          durationMs,
          ...(stage.lateStartSync ? { lateStartSync: stage.lateStartSync } : {}),
          dateKey: todayStr,
          createdAt: completedAt,
        }, { merge: true });

        // Aggregate across all sibling loads so multi-load (>8kg) orders never overwrite each other
        const updatedSelfDoc = {
          id: processRef.id,
          ...process,
          steps,
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        };
        const siblingList = allProcessesSnap
          ? allProcessesSnap.docs.map((d) => (d.id === processRef.id ? updatedSelfDoc : { id: d.id, ...d.data() }))
          : [updatedSelfDoc];
        const aggregatedOpsUpdate = buildAggregatedOrderOpsFields(siblingList, now);
        tx.set(orderRef, aggregatedOpsUpdate, { merge: true });
        tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), aggregatedOpsUpdate, { merge: true });

        // Mirror to production order if needed
        if (nextStatus === 'done') {
          if (siblingCount <= 1) {
            const deliveryOTP = generateOTP();
            const updateData = { status: 'ready', readyAt: now, deliveryOTP };
            tx.set(orderRef, updateData, { merge: true });
            tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
          } else {
            const allDone = (allProcessesSnap ? allProcessesSnap.docs : []).every(d => {
              if (d.id === processRef.id) return true;
              return d.data().status === 'done';
            });
            
            if (allDone) {
              const deliveryOTP = generateOTP();
              const updateData = { status: 'ready', readyAt: now, deliveryOTP };
              tx.set(orderRef, updateData, { merge: true });
              tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
            }
          }
        } else if (isProductionStep(nextStatus) || nextStatus === 'packaging') {
          const updateData = { processingStep: nextStatus, updatedAt: now };
          tx.set(orderRef, updateData, { merge: true });
          tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
        }

        return { ok: true, currentIndex: nextIndex, status: nextStatus };
      });

      // Next-stage autoAssignStage + drainWaitingOpsQueues run asynchronously via onOpsProcessUpdated trigger.
      return result;
    } catch (err) {
      console.error('opsProcessing completeStep failed', err);
      return { ok: false, error: 'server_error', message: err?.message || String(err) };
    }
  }

  // Tagging actions operate on the caller's own tagging stage (reuses already-fetched processSnap).
  const taggingGate = async () => {
    if (!processSnap.exists) return { ok: false, error: 'not_found', process: null };
    const p = processSnap.data();
    const tagStage = p.stages && p.stages.tagging;
    if (!tagStage || tagStage.assignee !== auth.uid) return { ok: false, error: 'unauthorized', process: p };
    if (tagStage.completedAt) return { ok: false, error: 'already_submitted', process: p };
    return { ok: true, process: p };
  };

  if (action === 'printLabels') {
    const count = Number(data.garmentCount);
    if (!Number.isInteger(count) || count < 1 || count > 500) return { ok: false, error: 'invalid_input' };
    const g = await taggingGate();
    if (!g.ok) return g;
    const labels = generateLabels(orderId, count);
    await processRef.update({
      garments: {
        ...(g.process.garments || {}),
        count,
        labelsPrintedAt: now,
        labels,
        registered: [],
      },
    });
    return { ok: true, count, labels };
  }

  if (action === 'printBundleLabels') {
    const count = Number(data.count);
    if (!Number.isInteger(count) || count < 1 || count > 500) return { ok: false, error: 'invalid_input' };
    if (!processSnap.exists) return { ok: false, error: 'not_found' };
    const process = processSnap.data();
    const stage = process.stages && process.stages.packaging;
    if (!stage || (stage.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin')) return { ok: false, error: 'unauthorized' };

    const bundleLabels = generateBundleLabels(orderId, count);

    await processRef.update({
      'stages.packaging.bundleLabelsPrintedAt': now,
      'stages.packaging.bundleLabels': bundleLabels,
      'stages.packaging.bundleCount': count,
    });
    return { ok: true, count, labels: bundleLabels };
  }

  if (action === 'scanGarment') {
    const qr = String(data.qr || '');
    const parsed = parseGarmentQr(qr, orderId);
    if (!parsed) return { ok: false, error: 'not_this_order' };

    try {
      const result = await db.runTransaction(async (tx) => {
        const ps = await tx.get(processRef);
        if (!ps.exists) return { ok: false, error: 'not_found' };
        const p = ps.data();
        const tagStage = p.stages && p.stages.tagging;
        if (!tagStage || tagStage.assignee !== auth.uid) return { ok: false, error: 'unauthorized' };
        if (tagStage.completedAt) return { ok: false, error: 'already_submitted' };

        const garments = p.garments || {};
        if (parsed.seq < 1 || parsed.seq > (garments.count || 0)) return { ok: false, error: 'not_in_count' };
        if ((garments.registered || []).some(r => r.seq === parsed.seq)) {
          return { ok: true, seq: parsed.seq, alreadyRegistered: true };
        }

        tx.update(processRef, {
          garments: {
            ...garments,
            registered: [...(garments.registered || []).filter(r => r.seq !== parsed.seq), { ...parsed, scannedAt: now, scannedBy: auth.uid }],
          },
        });
        return { ok: true, seq: parsed.seq };
      });
      return result;
    } catch (err) {
      console.error('opsProcessing scanGarment failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'scanGarmentsBatch') {
    const qrs = Array.isArray(data.qrs) ? data.qrs : null;
    const requestedCount = data.count !== undefined ? Number(data.count) : null;
    if ((!qrs || qrs.length === 0) && (!Number.isInteger(requestedCount) || requestedCount < 1 || requestedCount > 500)) {
      return { ok: false, error: 'invalid_input' };
    }

    try {
      const result = await db.runTransaction(async (tx) => {
        const ps = await tx.get(processRef);
        if (!ps.exists) return { ok: false, error: 'not_found' };
        const p = ps.data();
        const tagStage = p.stages && p.stages.tagging;
        if (!tagStage || (tagStage.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin')) {
          return { ok: false, error: 'unauthorized' };
        }
        if (tagStage.completedAt) return { ok: false, error: 'already_submitted' };

        const garments = p.garments || {};
        const canonicalOrderId = p.orderId || realOrderId || orderId;
        let count = Number(garments.count) || 0;
        let labels = Array.isArray(garments.labels) ? garments.labels : [];

        if (count < 1 && Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 500) {
          count = requestedCount;
          if (labels.length === 0) {
            labels = generateLabels(canonicalOrderId, count);
          }
        }

        const existing = Array.isArray(garments.registered) ? garments.registered : [];
        const existingSeqs = new Set(existing.map((r) => r.seq));
        const merged = [...existing];
        const addedSeqs = [];

        if (qrs && qrs.length > 0) {
          for (const rawQr of qrs) {
            const qrStr = String(rawQr || '');
            const parsed =
              parseGarmentQr(qrStr, orderId) ||
              parseGarmentQr(qrStr, canonicalOrderId) ||
              parseGarmentQr(qrStr, realOrderId);
            if (!parsed) continue;
            if (parsed.seq < 1 || (count > 0 && parsed.seq > count)) continue;
            if (existingSeqs.has(parsed.seq)) continue;
            existingSeqs.add(parsed.seq);
            merged.push({ ...parsed, scannedAt: now, scannedBy: auth.uid });
            addedSeqs.push(parsed.seq);
          }
          if (addedSeqs.length === 0 && existing.length === 0) {
            return { ok: false, error: 'not_this_order' };
          }
          if (count < 1 && merged.length > 0) {
            count = Math.max(...merged.map((r) => r.seq));
          }
        } else {
          if (count < 1) return { ok: false, error: 'no_count' };
          for (let seq = 1; seq <= count; seq++) {
            if (!existingSeqs.has(seq)) {
              existingSeqs.add(seq);
              merged.push({
                orderId: canonicalOrderId,
                seq,
                qr: `SPNZ:${canonicalOrderId}:${seq}`,
                scannedAt: now,
                scannedBy: auth.uid,
              });
              addedSeqs.push(seq);
            }
          }
        }

        tx.update(processRef, {
          garments: {
            ...garments,
            count,
            ...(labels.length > 0 ? { labels } : {}),
            ...(garments.labelsPrintedAt ? {} : { labelsPrintedAt: now }),
            registered: merged,
          },
        });
        return { ok: true, count: merged.length, addedCount: addedSeqs.length, addedSeqs };
      });
      return result;
    } catch (err) {
      console.error('opsProcessing scanGarmentsBatch failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'tagAllGarments') {
    try {
      const result = await db.runTransaction(async (tx) => {
        const ps = await tx.get(processRef);
        if (!ps.exists) return { ok: false, error: 'not_found' };
        const p = ps.data();
        const tagStage = p.stages && p.stages.tagging;
        if (!tagStage || tagStage.assignee !== auth.uid) return { ok: false, error: 'unauthorized' };
        if (tagStage.completedAt) return { ok: false, error: 'already_submitted' };

        const garments = p.garments || {};
        const count = garments.count || 0;
        if (count < 1) return { ok: false, error: 'no_count' };

        const existing = garments.registered || [];
        const existingSeqs = new Set(existing.map(r => r.seq));
        const allRegistered = [...existing];
        for (let seq = 1; seq <= count; seq++) {
          if (!existingSeqs.has(seq)) {
            allRegistered.push({
              orderId,
              seq,
              qr: `SPNZ:${orderId}:${seq}`,
              scannedAt: now,
              scannedBy: auth.uid,
            });
          }
        }

        tx.update(processRef, {
          garments: {
            ...garments,
            registered: allRegistered,
          },
        });
        return { ok: true, count: allRegistered.length };
      });
      return result;
    } catch (err) {
      console.error('opsProcessing tagAllGarments failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'unregisterGarment') {
    const seq = Number(data.seq);
    if (!Number.isInteger(seq) || seq < 1) return { ok: false, error: 'invalid_input' };
    const g = await taggingGate();
    if (!g.ok) return g;
    const garments = g.process.garments || {};
    await processRef.update({
      garments: { ...garments, registered: (garments.registered || []).filter(r => r.seq !== seq) },
    });
    return { ok: true };
  }

  if (action === 'submitTagging') {
    try {
      const result = await db.runTransaction(async (tx) => {
        const ps = await tx.get(processRef);
        if (!ps.exists) return { ok: false, error: 'not_found' };
        const p = ps.data();
        const tagStage = p.stages && p.stages.tagging;
        if (!tagStage || tagStage.assignee !== auth.uid) return { ok: false, error: 'unauthorized' };
        if (tagStage.completedAt) return { ok: false, error: 'already_submitted' };
        
        const garments = p.garments || {};
        const expected = garments.count || 0;
        const got = (garments.registered || []).length;
        if (expected === 0 || got < expected) return { ok: false, error: 'not_all_registered' };

        const completedAt = now;
        const startedAtMs = tagStage.startedAt ? (typeof tagStage.startedAt.toMillis === 'function' ? tagStage.startedAt.toMillis() : new Date(tagStage.startedAt).getTime()) : completedAt.toMillis();
        const acceptedAtMs = tagStage.acceptedAt ? (typeof tagStage.acceptedAt.toMillis === 'function' ? tagStage.acceptedAt.toMillis() : new Date(tagStage.acceptedAt).getTime()) : startedAtMs;

        const durationMs = Math.max(0, completedAt.toMillis() - startedAtMs);
        const acceptToCompleteMs = Math.max(0, completedAt.toMillis() - acceptedAtMs);
        const acceptToCompleteMin = Math.round(acceptToCompleteMs / 60000);
        const startToCompleteMin = Math.round(durationMs / 60000);

        const rawSteps = Array.isArray(p.steps) ? p.steps : [];
        const healedSteps =
          p.serviceType === 'premium_laundry' && !rawSteps.includes('getting_ironed')
            ? ['tagging', 'getting_washed', 'getting_dried', 'getting_ironed', 'packaging']
            : rawSteps;
        const nextIndex = p.currentIndex + 1;
        const nextStatus = nextIndex < healedSteps.length ? healedSteps[nextIndex] : 'done';

        // Read all sibling processes & assignee ops_staff doc BEFORE any writes
        const siblingCount = p.siblingCount || 1;
        const parentId = p.parentOrderId || realOrderId;
        const tagAssigneeUidForLookup = tagStage.assignee || (!tagStage.assigneeName ? auth.uid : null);
        const [allProcessesSnap, tagAssigneeStaffSnap] = await Promise.all([
          siblingCount > 1
            ? tx.get(db.collection('ops_process').where('parentOrderId', '==', parentId))
            : Promise.resolve(null),
          tagAssigneeUidForLookup
            ? tx.get(db.doc(`ops_staff/${tagAssigneeUidForLookup}`))
            : Promise.resolve(null),
        ]);
        const resolvedTagAssigneeName = tagStage.assigneeName || (tagAssigneeStaffSnap && tagAssigneeStaffSnap.exists ? (tagAssigneeStaffSnap.data().name || '') : '');

        const updatedStages = {
          ...(p.stages || {}),
          tagging: {
            ...tagStage,
            completedAt,
            durationMs,
            acceptToCompleteMin,
            startToCompleteMin,
          },
          ...(nextStatus !== 'done' ? {
            [nextStatus]: {
              ...(p.stages?.[nextStatus] || {}),
              queuedAt: completedAt,
            }
          } : {})
        };
        const updatedGarments = { ...garments, submittedAt: now };

        tx.update(processRef, {
          steps: healedSteps,
          garments: updatedGarments,
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        });

        // Clear activeHelperTask for the helper who completed tagging (guarded against missing ops_staff doc)
        if (tagStage.assignee && tagAssigneeStaffSnap && tagAssigneeStaffSnap.exists) {
          tx.update(db.doc(`ops_staff/${tagStage.assignee}`), {
            activeHelperTask: admin.firestore.FieldValue.delete()
          });
        }

        // Dual-write to ops_stage_metrics for permanent historical tracking
        const todayStr = new Date(completedAt.toMillis() + (5.5 * 3600 * 1000)).toISOString().split('T')[0];
        const metricRef = db.doc(`ops_stage_metrics/${processRef.id}__tagging`);
        const tagGarmentCount = Number(updatedGarments.count) > 0
          ? Number(updatedGarments.count)
          : (Array.isArray(updatedGarments.registered) && updatedGarments.registered.length > 0
            ? updatedGarments.registered.length
            : 0);
        tx.set(metricRef, {
          processId: processRef.id,
          orderId: p.orderId || realOrderId,
          parentOrderId: p.parentOrderId || realOrderId,
          step: 'tagging',
          serviceType: p.serviceType || 'wash_fold',
          serviceLabel: p.serviceLabel || '',
          ...(tagGarmentCount > 0 ? { garmentCount: tagGarmentCount } : {}),
          loadIndex: p.loadIndex || 1,
          loadCount: p.loadCount || p.siblingCount || 1,
          assignee: tagStage.assignee || auth.uid,
          assigneeName: resolvedTagAssigneeName,
          acceptedAt: tagStage.acceptedAt || tagStage.startedAt || completedAt,
          startedAt: tagStage.startedAt || completedAt,
          completedAt,
          acceptToCompleteMin,
          startToCompleteMin,
          durationMs,
          dateKey: todayStr,
          createdAt: completedAt,
        }, { merge: true });

        // Aggregate garment count & per-load stage timings across all sibling loads
        const updatedSelfDoc = {
          id: processRef.id,
          ...p,
          steps: healedSteps,
          garments: updatedGarments,
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        };
        const siblingList = allProcessesSnap
          ? allProcessesSnap.docs.map((d) => (d.id === processRef.id ? updatedSelfDoc : { id: d.id, ...d.data() }))
          : [updatedSelfDoc];
        const aggregatedOpsUpdate = buildAggregatedOrderOpsFields(siblingList, now);
        tx.set(orderRef, aggregatedOpsUpdate, { merge: true });
        tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), aggregatedOpsUpdate, { merge: true });

        // Mirror to production order if needed
        if (nextStatus === 'done') {
          if (siblingCount <= 1) {
            const deliveryOTP = generateOTP();
            const updateData = { status: 'ready', readyAt: now, deliveryOTP };
            tx.update(orderRef, updateData);
            tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
          } else {
            const allDone = (allProcessesSnap ? allProcessesSnap.docs : []).every(d => {
              if (d.id === processRef.id) return true;
              return d.data().status === 'done';
            });
            
            if (allDone) {
              const deliveryOTP = generateOTP();
              const updateData = { status: 'ready', readyAt: now, deliveryOTP };
              tx.update(orderRef, updateData);
              tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
            }
          }
        } else if (isProductionStep(nextStatus)) {
          const updateData = { processingStep: nextStatus, updatedAt: now };
          tx.update(orderRef, updateData);
          tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
        }

        return { ok: true, currentIndex: nextIndex, status: nextStatus };
      });

      // Next-stage autoAssignStage + drainWaitingOpsQueues run asynchronously via onOpsProcessUpdated trigger.
      return result;
    } catch (err) {
      console.error('opsProcessing submitTagging failed', err);
      return { ok: false, error: 'server_error' };
    }
  }

  if (action === 'completePackaging') {
    try {
      const result = await db.runTransaction(async (tx) => {
        const ps = await tx.get(processRef);
        if (!ps.exists) return { ok: false, error: 'not_found' };
        const process = ps.data();
        const step = process.steps[process.currentIndex];
        
        if (step !== 'packaging') return { ok: false, error: 'invalid_state' };
        
        const stage = process.stages && process.stages.packaging;
        // Allow the assigned helper OR any supervisor/admin to complete the step
        if (!stage || (stage.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin')) {
          return { ok: false, error: 'unauthorized' };
        }
        if (!stage.startedAt) return { ok: false, error: 'invalid_state' };
        if (stage.completedAt) return { ok: false, error: 'already_completed' };

        const completedAt = now;
        const startedAtMs = stage.startedAt ? (typeof stage.startedAt.toMillis === 'function' ? stage.startedAt.toMillis() : new Date(stage.startedAt).getTime()) : completedAt.toMillis();
        const acceptedAtMs = stage.acceptedAt ? (typeof stage.acceptedAt.toMillis === 'function' ? stage.acceptedAt.toMillis() : new Date(stage.acceptedAt).getTime()) : startedAtMs;

        const durationMs = Math.max(0, completedAt.toMillis() - startedAtMs);
        const acceptToCompleteMs = Math.max(0, completedAt.toMillis() - acceptedAtMs);
        const acceptToCompleteMin = Math.round(acceptToCompleteMs / 60000);
        const startToCompleteMin = Math.round(durationMs / 60000);

        const nextIndex = process.currentIndex + 1;
        const nextStatus = nextIndex < process.steps.length ? process.steps[nextIndex] : 'done';

        const qualityMedia = data.qualityMedia || {};
        const requestedBundlesRaw = data.bundles !== undefined ? data.bundles : qualityMedia.bundles;
        const requestedBundles = Number(requestedBundlesRaw);
        const hasRequestedBundles = Number.isInteger(requestedBundles) && requestedBundles >= 1 && requestedBundles <= 500;

        const siblingCount = process.siblingCount || 1;
        const parentId = process.parentOrderId || realOrderId;
        const pkgAssigneeUidForLookup = stage.assignee || (!stage.assigneeName ? auth.uid : null);
        const [allProcessesSnap, pkgAssigneeStaffSnap] = await Promise.all([
          siblingCount > 1
            ? tx.get(db.collection('ops_process').where('parentOrderId', '==', parentId))
            : Promise.resolve(null),
          pkgAssigneeUidForLookup
            ? tx.get(db.doc(`ops_staff/${pkgAssigneeUidForLookup}`))
            : Promise.resolve(null),
        ]);
        const resolvedPkgAssigneeName = stage.assigneeName || (pkgAssigneeStaffSnap && pkgAssigneeStaffSnap.exists ? (pkgAssigneeStaffSnap.data().name || '') : '');

        let allDone = false;
        if (siblingCount > 1 && nextStatus === 'done') {
          allDone = allProcessesSnap.docs.every(d => {
            if (d.id === processRef.id) return true;
            return d.data().status === 'done';
          });
        }

        // Support optional bundles directly inside completePackaging (generates bundleLabels in 1 callable)
        let generatedBundleFields = {};
        let generatedLabels = null;
        if (hasRequestedBundles) {
          const existingLabels = Array.isArray(stage.bundleLabels) ? stage.bundleLabels : [];
          generatedLabels = existingLabels.length === requestedBundles
            ? existingLabels
            : generateBundleLabels(orderId, requestedBundles);
          generatedBundleFields = {
            bundleCount: requestedBundles,
            bundleLabels: generatedLabels,
            bundleLabelsPrintedAt: stage.bundleLabelsPrintedAt || now,
          };
        }

        const mergedQualityProof = hasRequestedBundles
          ? { ...qualityMedia, bundles: qualityMedia.bundles ?? requestedBundles }
          : qualityMedia;

        const updatedStages = {
          ...(process.stages || {}),
          packaging: {
            ...stage,
            ...generatedBundleFields,
            completedAt,
            durationMs,
            acceptToCompleteMin,
            startToCompleteMin,
            qualityProof: mergedQualityProof,
          },
        };
        
        tx.update(processRef, {
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        });

        // Clear activeHelperTask for the helper who completed packaging (guarded against missing ops_staff doc)
        if (stage.assignee && pkgAssigneeStaffSnap && pkgAssigneeStaffSnap.exists) {
          tx.update(db.doc(`ops_staff/${stage.assignee}`), {
            activeHelperTask: admin.firestore.FieldValue.delete()
          });
        }

        // Dual-write to ops_stage_metrics for permanent historical tracking
        const todayStr = new Date(completedAt.toMillis() + (5.5 * 3600 * 1000)).toISOString().split('T')[0];
        const metricRef = db.doc(`ops_stage_metrics/${processRef.id}__packaging`);
        const pkgGarmentCount = process.garments && Number(process.garments.count) > 0
          ? Number(process.garments.count)
          : (Array.isArray(process.garments?.registered) && process.garments.registered.length > 0
            ? process.garments.registered.length
            : 0);
        tx.set(metricRef, {
          processId: processRef.id,
          orderId: process.orderId || realOrderId,
          parentOrderId: process.parentOrderId || realOrderId,
          step: 'packaging',
          serviceType: process.serviceType || 'wash_fold',
          serviceLabel: process.serviceLabel || '',
          ...(pkgGarmentCount > 0 ? { garmentCount: pkgGarmentCount } : {}),
          loadIndex: process.loadIndex || 1,
          loadCount: process.loadCount || process.siblingCount || 1,
          assignee: stage.assignee || auth.uid,
          assigneeName: resolvedPkgAssigneeName,
          acceptedAt: stage.acceptedAt || stage.startedAt || completedAt,
          startedAt: stage.startedAt || completedAt,
          completedAt,
          acceptToCompleteMin,
          startToCompleteMin,
          durationMs,
          dateKey: todayStr,
          createdAt: completedAt,
        }, { merge: true });

        // Aggregate packaging photos, videos, bundles, and per-load stage timings across all sibling loads
        const updatedSelfDoc = {
          id: processRef.id,
          ...process,
          stages: updatedStages,
          currentIndex: nextIndex,
          status: nextStatus,
        };
        const siblingList = allProcessesSnap
          ? allProcessesSnap.docs.map((d) => (d.id === processRef.id ? updatedSelfDoc : { id: d.id, ...d.data() }))
          : [updatedSelfDoc];
        const aggregatedOpsUpdate = buildAggregatedOrderOpsFields(siblingList, now);
        tx.set(orderRef, aggregatedOpsUpdate, { merge: true });
        tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), aggregatedOpsUpdate, { merge: true });

        if (nextStatus === 'done') {
          if (siblingCount <= 1 || allDone) {
            const deliveryOTP = generateOTP();
            const updateData = { status: 'ready', readyAt: now, deliveryOTP };
            tx.update(orderRef, updateData);
            tx.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), updateData, { merge: true });
          }
        }

        return {
          ok: true,
          currentIndex: nextIndex,
          status: nextStatus,
          ...(generatedLabels ? { bundleCount: requestedBundles, bundleLabels: generatedLabels } : {}),
        };
      });

      // Queue draining runs asynchronously via onOpsProcessUpdated trigger.
      return result;
    } catch (err) {
      console.error('opsProcessing completePackaging failed', err);
      return { ok: false, error: `server_error: ${err.message}` };
    }
  }

  if (action === 'markChemicalAdded') {
    const chemical = data.chemical;
    if (chemical !== 'detergent' && chemical !== 'softener') return { ok: false, error: 'invalid_input' };
    if (!processSnap.exists) return { ok: false, error: 'not_found' };
    const process = processSnap.data();
    const cur = process.steps && process.steps[process.currentIndex];
    if (cur !== 'getting_washed') return { ok: false, error: 'invalid_state' };
    const field = chemical === 'detergent' ? 'stages.getting_washed.detergentAddedAt' : 'stages.getting_washed.softenerAddedAt';
    await processRef.update({
      [field]: now,
    });
    return { ok: true, chemical };
  }

  if (action === 'snoozeNudge') {
    const { phase, step } = data; // phase: 'accepted' | 'started' | 'hands_on'
    if (!phase || !step) return { ok: false, error: 'invalid_input' };
    if (phase === 'hands_on' && step !== 'tagging' && step !== 'packaging') {
      return { ok: false, error: 'invalid_input' };
    }
    if (!processSnap.exists) return { ok: true, status: 'not_found', phase, step };
    const p = processSnap.data();
    const steps = Array.isArray(p.steps) ? p.steps : [];
    const cur = steps[p.currentIndex];
    if (cur !== step) {
      // Step already progressed to next stage, smoothly acknowledge
      return { ok: true, status: 'already_progressed', phase, step };
    }

    const stageData = (p.stages && p.stages[step]) || {};
    if (stageData.assignee && stageData.assignee !== auth.uid && role !== 'supervisor' && role !== 'admin') {
      let canCoverBreak = false;
      if (step === 'getting_washed' || step === 'getting_dried' || step === 'tagging' || step === 'packaging') {
        const [ownerSnap, callerSnap] = await Promise.all([
          db.doc(`ops_staff/${stageData.assignee}`).get(),
          db.doc(`ops_staff/${auth.uid}`).get(),
        ]);
        const callerData = callerSnap.exists ? callerSnap.data() : null;
        const callerIsOnShiftHelper =
          (role === 'helper' || role === 'iron') &&
          Boolean(callerData && callerData.onShift === true);
        if (callerIsOnShiftHelper && (!ownerSnap.exists || !isStaffAvailableForAutoAssign(ownerSnap.data()))) {
          canCoverBreak = true;
        }
      }
      if (!canCoverBreak) return { ok: false, error: 'unauthorized' };
    }

    if (phase === 'accepted' && stageData.startedAt) {
      return { ok: true, status: 'already_started', phase, step };
    }
    if ((phase === 'started' || phase === 'hands_on') && stageData.completedAt) {
      return { ok: true, status: 'already_completed', phase, step };
    }

    const nudgePatch = {
      lastSnoozedAt: now,
      snoozeCount: admin.firestore.FieldValue.increment(1),
      ...(phase === 'hands_on' ? { snoozedUntil: admin.firestore.Timestamp.fromMillis(now.toMillis() + 5 * 60 * 1000) } : {}),
    };

    await processRef.set({
      stages: {
        [step]: {
          nudge: {
            [phase]: nudgePatch
          }
        }
      }
    }, { merge: true });
    return { ok: true, phase, step };
  }

  if (action === 'reportDamage') {
    const cleanPhotos = Array.isArray(data.photos)
      ? data.photos.filter((u) => typeof u === 'string' && u.trim().length > 0)
      : [];
    const cleanVideos = Array.isArray(data.videos)
      ? data.videos.filter((u) => typeof u === 'string' && u.trim().length > 0)
      : [];
    if (cleanPhotos.length === 0 && cleanVideos.length === 0) {
      return { ok: false, error: 'invalid_input', message: 'At least one photo or video is required.' };
    }

    const ps = processSnap;
    if (!ps.exists) return { ok: false, error: 'not_found' };
    const proc = ps.data();

    const staffSnap = callerStaffSnap || await db.doc(`ops_staff/${auth.uid}`).get();
    const staffName = staffSnap.exists ? (staffSnap.data().name || '') : '';

    const report = {
      id: 'dmg_' + Date.now(),
      processId,
      loadLabel: proc.serviceLabel || proc.serviceType || 'Load',
      photos: cleanPhotos,
      videos: cleanVideos,
      note: (typeof data.note === 'string' ? data.note : '').trim(),
      reportedBy: auth.uid,
      reportedByName: staffName,
      reportedAt: now,
    };

    const damageUnion = admin.firestore.FieldValue.arrayUnion(report);
    const batch = db.batch();
    batch.set(processRef, { damageReports: damageUnion, updatedAt: now }, { merge: true });
    const orderDamagePatch = {
      damageReports: damageUnion,
      opsDetails: { damageReports: damageUnion },
      updatedAt: now,
    };
    batch.set(orderRef, orderDamagePatch, { merge: true });
    if (vendorId) {
      batch.set(db.doc(`vendors/${vendorId}/orders/${realOrderId}`), orderDamagePatch, { merge: true });
    }
    await batch.commit();
    return { ok: true, report };
  }

  return { ok: false, error: 'invalid_input' };
  } catch (outerErr) {
    console.error('opsProcessing unhandled error:', outerErr);
    return { ok: false, error: 'server_error', message: outerErr?.message || String(outerErr) };
  }
}

exports.opsProcessing = onCall(LEGACY_CALLABLE_OPTS, handleOpsProcessing);
exports.opsProcessingAsia = onCall(ASIA_HOT_CALLABLE_OPTS, handleOpsProcessing);

/**
 * Async post-commit floor dispatcher in asia-south1 (decoupled from opsProcessing callables).
 * Fires ONLY when `status` changes or a stage transitions to `startedAt`/`completedAt`
 * (strict idempotency guard via `classifyOpsProcessUpdate` so assignment/nudge writes never loop).
 */
exports.onOpsProcessUpdated = onDocumentUpdated({
  document: 'ops_process/{processId}',
  ...ASIA_TRIGGER_OPTS,
}, async (event) => {
  if (!event.data) return;
  const before = event.data.before.data();
  const after = event.data.after.data();
  const transition = classifyOpsProcessUpdate(before, after);
  if (!transition.shouldAct) return;

  try {
    const sharedContext = await loadSharedOpsContext({ includeProcesses: true });
    if (!sharedContext || sharedContext.onShiftHelpers.length === 0) return;

    if (transition.assignStage) {
      await autoAssignStage(
        event.params.processId,
        transition.assignStage,
        {
          previousAssignee: transition.previousAssignee || undefined,
          sharedContext,
        }
      );
    }

    if (transition.shouldDrain) {
      await drainWaitingOpsQueues(null, { sharedContext, quiet: true });
    }
  } catch (err) {
    console.error(`[onOpsProcessUpdated] Failed async dispatch for ${event.params.processId}:`, err);
  }
});

async function handleSupervisorActions(request) {
  const auth = request.auth;
  if (!auth) return { ok: false, error: 'unauthorized' };
  let phone = normalizePhone(auth.token && auth.token.phone_number);
  let role = null;

  const [staffDoc, rosterSnap] = await Promise.all([
    db.doc(`ops_staff/${auth.uid}`).get(),
    db.doc('config/opsStaff').get(),
  ]);
  if (staffDoc.exists) {
    const sd = staffDoc.data();
    if (sd.role) role = sd.role;
    if (!phone && sd.phone) phone = normalizePhone(sd.phone);
  }

  const rosterPhones = rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {};
  if (phone && rosterPhones[phone]) {
    role = rosterPhones[phone];
  }

  const data = request.data || {};
  const { action, orderId, vendorId: reqVendorId } = data;
  let userId = data.userId;

  if (role !== 'supervisor' && role !== 'admin' && !(role === 'rider' && action === 'verifyDeliveryOTP')) {
    return { ok: false, error: 'unauthorized' };
  }

  if (action === 'drainWaitingOpsQueues') {
    const stages = data.stage ? [data.stage] : ['getting_washed', 'getting_dried', 'getting_ironed', 'packaging', 'tagging'];
    await drainWaitingOpsQueues(stages, { force: true });
    return { ok: true };
  }

  if (action === 'backfillOpsTasks') {
    if (role !== 'supervisor' && role !== 'admin') {
      return { ok: false, error: 'unauthorized' };
    }
    const tasksSnap = await db.collection('ops_tasks')
      .where('status', 'in', ['pending', 'assigned', 'in_transit_to_store'])
      .get();
    let updatedCount = 0;
    for (const tDoc of tasksSnap.docs) {
      const td = tDoc.data();
      const targetOrderId = td.orderId || tDoc.id;
      let targetUserId = td.userId;
      let orderData = null;

      if (targetUserId) {
        const oSnap = await db.doc(`users/${targetUserId}/orders/${targetOrderId}`).get();
        if (oSnap.exists) orderData = oSnap.data();
      }
      if (!orderData) {
        const cgSnap = await db.collectionGroup('orders').where('id', '==', targetOrderId).limit(1).get();
        if (!cgSnap.empty) {
          orderData = cgSnap.docs[0].data();
          if (!targetUserId) targetUserId = orderData.userId || (cgSnap.docs[0].ref.parent && cgSnap.docs[0].ref.parent.parent && cgSnap.docs[0].ref.parent.parent.id);
        }
      }

      if (orderData) {
        const total = (orderData.totalAmount || (orderData.billDetails && orderData.billDetails.total) || orderData.cartTotal) || 0;
        const patch = {
          customerName: orderData.customerName || orderData.userName || '',
          customerPhone: orderData.customerPhone || orderData.userPhone || '',
          pickupAddress: pickupAddressFromOrder(orderData),
          items: orderData.items || [],
          totalAmount: total,
          paymentStatus: orderData.paymentStatus || orderData.paymentMethod || 'pending',
          paymentMode: orderData.paymentMode || orderData.paymentMethod || '',
          notes: orderData.notes || orderData.instruction || '',
          latitude: orderData.latitude || (orderData.address && orderData.address.latitude) || null,
          longitude: orderData.longitude || (orderData.address && orderData.address.longitude) || null,
        };
        if (targetUserId && !td.userId) patch.userId = targetUserId;
        await tDoc.ref.set(patch, { merge: true });
        updatedCount += 1;
      }
    }
    return { ok: true, updatedCount };
  }

  if (!orderId || !action) return { ok: false, error: 'invalid_input' };

  // Parallelized userId fallback lookup (1 RTT instead of 4 sequential reads)
  if (!userId) {
    const [delSnap, taskSnapPre, qSnap, procSnap] = await Promise.all([
      db.doc(`ops_delivery_tasks/${orderId}`).get(),
      db.doc(`ops_tasks/${orderId}`).get(),
      db.doc(`ops_queue/${orderId}`).get(),
      db.doc(`ops_process/${orderId}`).get(),
    ]);
    userId =
      (delSnap.exists && delSnap.data().userId) ||
      (taskSnapPre.exists && taskSnapPre.data().userId) ||
      (qSnap.exists && qSnap.data().userId) ||
      (procSnap.exists && procSnap.data().userId) ||
      null;
  }
  if (!userId) {
    try {
      const cgSnap = await db.collectionGroup('orders')
        .where(admin.firestore.FieldPath.documentId(), '==', orderId)
        .limit(1)
        .get();
      if (!cgSnap.empty) {
        const od = cgSnap.docs[0].data();
        userId = od.userId || (cgSnap.docs[0].ref.parent && cgSnap.docs[0].ref.parent.parent && cgSnap.docs[0].ref.parent.parent.id);
      }
    } catch (e) {
      console.warn('collectionGroup fallback in supervisorActions failed:', e);
    }
  }

  if (!userId) return { ok: false, error: 'invalid_input' };

  const orderRef = db.doc(`users/${userId}/orders/${orderId}`);
  const taskRef = db.doc(`ops_tasks/${orderId}`);
  const queueRef = db.doc(`ops_queue/${orderId}`);
  const delTaskRef = db.doc(`ops_delivery_tasks/${orderId}`);
  const now = admin.firestore.Timestamp.now();

  // Pre-compute non-transactional queries OUTSIDE db.runTransaction so locks are never held open
  let preselectedRiderId = null;
  let preloadedBundleInfo = null;
  if (action === 'markOutForDelivery') {
    const [preOrderSnap, preDelSnap] = await Promise.all([orderRef.get(), delTaskRef.get()]);
    if (!preOrderSnap.exists) return { ok: false, error: 'not_found' };
    const preOrder = preOrderSnap.data();
    if (preOrder.status !== 'ready') return { ok: false, error: 'invalid_state' };
    const orderGeo = extractGeoFromOrder(preOrder) || (preDelSnap.exists ? extractGeoFromOrder(preDelSnap.data()) : null);
    const [selectedRider, bundleInfo] = await Promise.all([
      selectRider(orderGeo),
      resolveOrderBundleInfo(orderId, preOrder),
    ]);
    if (!selectedRider) return { ok: false, error: 'no_rider_available' };
    preselectedRiderId = selectedRider;
    preloadedBundleInfo = bundleInfo;
  } else if (action === 'assignTaskToRider' && data.isDelivery) {
    const preOrderSnap = await orderRef.get();
    if (!preOrderSnap.exists) return { ok: false, error: 'not_found' };
    preloadedBundleInfo = await resolveOrderBundleInfo(orderId, preOrderSnap.data());
  }

  try {
    const result = await db.runTransaction(async (tx) => {
      // Parallelize ONLY the tx.get calls actually required by this action
      const isHelperStepAction = action === 'assignStepToHelper' || action === 'unassignStep';
      const isDeliveryOnlyAction = ['verifyDeliveryOTP', 'pickupDelivery', 'scheduleDelivery', 'unassignDelivery', 'markOutForDelivery'].includes(action);

      const pRef = isHelperStepAction && typeof data.processId === 'string' && data.processId
        ? db.doc(`ops_process/${data.processId}`)
        : null;
      const riderStaffRef = action === 'markOutForDelivery' && preselectedRiderId
        ? db.doc(`ops_staff/${preselectedRiderId}`)
        : action === 'assignTaskToRider' && data.riderId
          ? db.doc(`ops_staff/${data.riderId}`)
          : null;
      const helperStaffRef = action === 'assignStepToHelper' && typeof data.helperId === 'string' && data.helperId
        ? db.doc(`ops_staff/${data.helperId}`)
        : null;

      const [snap, taskSnap, queueSnap, delTaskSnap, pSnap, riderStaffSnap, helperStaffSnap] = await Promise.all([
        tx.get(orderRef),
        (!isHelperStepAction && !isDeliveryOnlyAction) ? tx.get(taskRef) : Promise.resolve(null),
        (!isHelperStepAction && !isDeliveryOnlyAction) ? tx.get(queueRef) : Promise.resolve(null),
        !isHelperStepAction ? tx.get(delTaskRef) : Promise.resolve(null),
        pRef ? tx.get(pRef) : Promise.resolve(null),
        riderStaffRef ? tx.get(riderStaffRef) : Promise.resolve(null),
        helperStaffRef ? tx.get(helperStaffRef) : Promise.resolve(null),
      ]);

      if (!snap.exists) return { ok: false, error: 'not_found' };
      const order = snap.data();

      const vendorId = reqVendorId || order.vendorId || (taskSnap && taskSnap.exists && taskSnap.data().vendorId) || 'default';
      const vendorRef = db.doc(`vendors/${vendorId}/orders/${orderId}`);

      if (action === 'cancelOrder') {
        const { reason, note } = data;
        const updateData = {
          status: 'cancelled',
          isCancelled: true,
          cancellationReason: reason || 'Other',
          cancellationNote: note || '',
          cancelledAt: now,
          updatedAt: now,
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        // Cleanup ops task/queue and delivery task
        if (taskSnap && taskSnap.exists) {
          tx.update(taskRef, { status: 'cancelled', cancelledAt: now });
        }
        if (queueSnap && queueSnap.exists) {
          tx.delete(queueRef);
        }
        // Clean up delivery task if one exists
        if (delTaskSnap && delTaskSnap.exists) {
          tx.delete(delTaskRef);
        }

        return { ok: true, status: 'cancelled', _vendorId: vendorId };
      }

      if (action === 'reschedulePickup') {
        const { date, time } = data;
        if (!date || !time) return { ok: false, error: 'invalid_input' };

        if (order.status !== 'placed' && order.status !== 'confirmed') {
          return { ok: false, error: 'invalid_state' };
        }

        const updateData = {
          pickupDetails: {
            ...(order.pickupDetails || {}),
            type: 'scheduled',
            scheduledDate: date,
            scheduledTime: time,
          },
          updatedAt: now,
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        // Also update ops task if it exists, and clear manualHold on reschedule
        if (taskSnap && taskSnap.exists) {
          tx.update(taskRef, { pickupSlot: updateData.pickupDetails });
        } else if (queueSnap && queueSnap.exists) {
          const qData = queueSnap.data() || {};
          tx.update(queueRef, {
            pickupSlot: updateData.pickupDetails,
            manualHold: false,
            ...(qData.status === 'manual_hold' ? { status: 'scheduled' } : {}),
          });
        }

        return { ok: true };
      }

      if (action === 'scheduleDelivery') {
        const { date, time } = data;
        if (!date || !time) return { ok: false, error: 'invalid_input' };

        const updateData = {
          deliveryDate: date,
          deliveryTime: time,
          deliveryScheduledAt: now,
          manualDeliveryHold: admin.firestore.FieldValue.delete(),
          updatedAt: now,
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        // Also update the delivery task if it exists (delTaskSnap read at top) and clear manualHold
        if (delTaskSnap && delTaskSnap.exists) {
          const dData = delTaskSnap.data() || {};
          tx.update(delTaskRef, {
            deliveryDate: date,
            deliveryTime: time,
            manualHold: false,
            ...(dData.status === 'manual_hold' ? { status: 'scheduled' } : {}),
          });
        }

        return { ok: true };
      }

      if (action === 'markOutForDelivery') {
        if (order.status !== 'ready') return { ok: false, error: 'invalid_state' };
        const deliveryDate = order.deliveryDate || new Date().toISOString().split('T')[0];
        const deliveryTime = order.deliveryTime || 'Immediate';

        const assignee = preselectedRiderId;
        if (!assignee) return { ok: false, error: 'no_rider_available' };
        const rStaffData = riderStaffSnap && riderStaffSnap.exists ? riderStaffSnap.data() : null;
        const rName = rStaffData?.name || 'SpinZo Delivery Partner';
        const rPhone = rStaffData?.phone || '';
        const { bundleCount, bundleLabels } = preloadedBundleInfo || { bundleCount: 1, bundleLabels: [] };

        const orderUpdate = {
          status: 'out_for_delivery',
          outForDeliveryAt: now,
          deliveryRiderId: assignee,
          deliveryRiderName: rName,
          deliveryRiderPhone: rPhone,
          deliveryRider: { id: assignee, name: rName, phone: rPhone },
          riderId: assignee,
          riderName: rName,
          manualDeliveryHold: admin.firestore.FieldValue.delete(),
          updatedAt: now,
          ...(!order.deliveryDate || !order.deliveryTime ? { deliveryDate, deliveryTime, deliveryScheduledAt: now } : {}),
        };
        tx.update(orderRef, orderUpdate);
        tx.set(vendorRef, orderUpdate, { merge: true });

        // Update delivery task to 'out_for_delivery' (parity with assignTaskToRider)
        const isExpress = isOrderExpress(order);
        const total = (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || 0;
        if (delTaskSnap && delTaskSnap.exists) {
          const existingDel = delTaskSnap.data() || {};
          tx.update(delTaskRef, {
            assignee,
            status: 'out_for_delivery',
            manualHold: false,
            isExpress,
            fcmSent: true,
            assignedAt: now,
            deliveryDate,
            deliveryTime,
            latitude: extractLatitudeFromOrder(order) || extractLatitudeFromOrder(existingDel) || null,
            longitude: extractLongitudeFromOrder(order) || extractLongitudeFromOrder(existingDel) || null,
            items: nonEmptyItems(order.items, existingDel.items),
            totalAmount: total || existingDel.totalAmount || 0,
            billDetails: order.billDetails || existingDel.billDetails || null,
            paymentStatus: order.paymentStatus || order.paymentMethod || existingDel.paymentStatus || 'pending',
            paymentMode: order.paymentMode || order.paymentMethod || existingDel.paymentMode || '',
            bundleCount: bundleCount || existingDel.bundleCount || 1,
            bundleLabels: bundleLabels.length > 0 ? bundleLabels : (existingDel.bundleLabels || []),
            tokenNumber: order.tokenNumber || existingDel.tokenNumber || null,
            tokens: order.tokens || existingDel.tokens || null,
          });
        } else {
          tx.set(delTaskRef, {
            orderId,
            userId,
            vendorId,
            type: 'delivery',
            status: 'out_for_delivery',
            manualHold: false,
            isExpress,
            fcmSent: true,
            assignee,
            deliveryAddress: pickupAddressFromOrder(order),
            latitude: extractLatitudeFromOrder(order),
            longitude: extractLongitudeFromOrder(order),
            deliveryDate,
            deliveryTime,
            deliveryOTP: order.deliveryOTP || null,
            customerName: order.customerName || order.userName || '',
            customerPhone: order.customerPhone || order.userPhone || '',
            items: nonEmptyItems(order.items, []),
            totalAmount: total,
            billDetails: order.billDetails || null,
            paymentStatus: order.paymentStatus || order.paymentMethod || 'pending',
            paymentMode: order.paymentMode || order.paymentMethod || '',
            bundleCount,
            bundleLabels,
            tokenNumber: order.tokenNumber || null,
            tokens: order.tokens || null,
            assignedAt: now,
            createdAt: now,
          });
        }

        return {
          ok: true,
          status: 'out_for_delivery',
          _markOutFcm: {
            staffId: assignee,
            isExpress,
            customerName: order.customerName || order.userName || '',
            address: pickupAddressFromOrder(order),
            slot: `${deliveryDate || ''} ${deliveryTime || ''}`.trim(),
            tokenNumber: order.tokenNumber || '',
            tokensMap: order.tokens || null,
          },
        };
      }

      if (action === 'pickupDelivery') {
        if (order.status !== 'ready') return { ok: false, error: 'invalid_state' };
        if (role === 'rider' && delTaskSnap && delTaskSnap.exists && delTaskSnap.data().assignee !== auth.uid) {
          return { ok: false, error: 'unauthorized' };
        }

        const updateData = {
          status: 'out_for_delivery',
          outForDeliveryAt: now,
          updatedAt: now,
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        if (delTaskSnap && delTaskSnap.exists) {
          tx.update(delTaskRef, { status: 'out_for_delivery', pickedUpAt: now });
        }
        return { ok: true, status: 'out_for_delivery' };
      }

      if (action === 'verifyDeliveryOTP') {
        if (order.status !== 'out_for_delivery') return { ok: false, error: 'invalid_state' };
        if (role === 'rider' && delTaskSnap && delTaskSnap.exists && delTaskSnap.data().assignee !== auth.uid) {
          return { ok: false, error: 'unauthorized' };
        }
        const { otp, proofUrl, allowUnpaidDelivery } = data;
        if (!otp || String(otp) !== String(order.deliveryOTP)) {
          return { ok: false, error: 'invalid_otp' };
        }

        // ⚠️ Payment Gate: Order must be paid before delivery completion
        const paymentCheck = checkPaymentGate(order, { allowUnpaidDelivery, role });
        if (!paymentCheck.allowed) {
          return {
            ok: false,
            error: paymentCheck.reason,
            message: paymentCheck.message,
            amount: paymentCheck.amount,
          };
        }

        const updateData = {
          status: 'delivered',
          deliveryVerified: true,
          deliveredAt: now,
          updatedAt: now,
          ...(order.paymentStatus !== 'paid' ? { paymentStatus: 'paid', paidAt: now, paymentMethod: order.paymentMethod || 'cash_on_delivery' } : {}),
          ...(proofUrl ? { deliveryProofUrl: proofUrl } : {}),
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        // Update delivery task (delTaskSnap/delTaskRef read at top)
        if (delTaskSnap && delTaskSnap.exists) {
          tx.update(delTaskRef, {
            status: 'delivered',
            deliveredAt: now,
            ...(proofUrl ? { proofUrl } : {})
          });
        }

        return { ok: true, status: 'delivered' };
      }

      if (action === 'assignTaskToRider') {
        const { riderId, isDelivery } = data;
        if (!riderId) return { ok: false, error: 'invalid_input' };

        const rStaffData = riderStaffSnap && riderStaffSnap.exists ? riderStaffSnap.data() : null;
        const rName = rStaffData?.name || (isDelivery ? 'SpinZo Delivery Partner' : 'SpinZo Pickup Partner');
        const rPhone = rStaffData?.phone || '';

        if (isDelivery) {
          if (order.status !== 'ready' && order.status !== 'out_for_delivery') {
            return { ok: false, error: 'invalid_state' };
          }
          const deliveryDate = order.deliveryDate || new Date().toISOString().split('T')[0];
          const deliveryTime = order.deliveryTime || 'Immediate';
          const { bundleCount, bundleLabels } = preloadedBundleInfo || { bundleCount: 1, bundleLabels: [] };

          // Write ALL delivery rider fields atomically in ONE tx write (no duplicate post-tx write & no undefined vendorId crash)
          const updateData = {
            status: 'out_for_delivery',
            outForDeliveryAt: now,
            updatedAt: now,
            deliveryRiderId: riderId,
            deliveryRiderName: rName,
            deliveryRiderPhone: rPhone,
            deliveryRider: { id: riderId, name: rName, phone: rPhone },
            riderId: riderId,
            riderName: rName,
            manualDeliveryHold: admin.firestore.FieldValue.delete(),
            ...(!order.deliveryDate || !order.deliveryTime ? { deliveryDate, deliveryTime, deliveryScheduledAt: now } : {}),
          };
          tx.update(orderRef, updateData);
          tx.set(vendorRef, updateData, { merge: true });

          const total = (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || 0;
          const isExpress = isOrderExpress(order);

          if (delTaskSnap && delTaskSnap.exists) {
            const existingDel = delTaskSnap.data() || {};
            tx.update(delTaskRef, {
              assignee: riderId,
              assignedBy: auth.uid,
              status: 'out_for_delivery',
              manualHold: false,
              isExpress,
              fcmSent: true,
              assignedAt: now,
              deliveryDate,
              deliveryTime,
              acceptedAt: admin.firestore.FieldValue.delete(),
              customerName: order.customerName || order.userName || existingDel.customerName || '',
              customerPhone: order.customerPhone || order.userPhone || existingDel.customerPhone || '',
              deliveryAddress: pickupAddressFromOrder(order) || existingDel.deliveryAddress || '',
              latitude: extractLatitudeFromOrder(order) || extractLatitudeFromOrder(existingDel) || null,
              longitude: extractLongitudeFromOrder(order) || extractLongitudeFromOrder(existingDel) || null,
              totalAmount: total || existingDel.totalAmount || 0,
              billDetails: (order && order.billDetails) || existingDel.billDetails || null,
              items: nonEmptyItems(order && order.items, existingDel.items),
              paymentStatus: (order && (order.paymentStatus || order.paymentMethod)) || existingDel.paymentStatus || 'pending',
              paymentMode: (order && (order.paymentMode || order.paymentMethod)) || existingDel.paymentMode || '',
              bundleCount: bundleCount || existingDel.bundleCount || 1,
              bundleLabels: bundleLabels.length > 0 ? bundleLabels : (existingDel.bundleLabels || []),
              tokenNumber: order.tokenNumber || existingDel.tokenNumber || null,
              tokens: order.tokens || existingDel.tokens || null,
            });
          } else {
            tx.set(delTaskRef, {
              orderId, userId, vendorId, type: 'delivery', status: 'out_for_delivery',
              manualHold: false,
              isExpress,
              fcmSent: true,
              assignee: riderId, assignedBy: auth.uid, deliveryAddress: pickupAddressFromOrder(order),
              latitude: extractLatitudeFromOrder(order),
              longitude: extractLongitudeFromOrder(order),
              deliveryDate, deliveryTime,
              deliveryOTP: order.deliveryOTP || null,
              customerName: order.customerName || order.userName || '',
              customerPhone: order.customerPhone || order.userPhone || '',
              totalAmount: total,
              billDetails: (order && order.billDetails) || null,
              items: nonEmptyItems(order && order.items, []),
              paymentStatus: (order && (order.paymentStatus || order.paymentMethod)) || 'pending',
              paymentMode: (order && (order.paymentMode || order.paymentMethod)) || '',
              bundleCount,
              bundleLabels,
              tokenNumber: order.tokenNumber || null,
              tokens: order.tokens || null,
              assignedAt: now, createdAt: now,
            });
          }
          return {
            ok: true,
            status: 'out_for_delivery',
            _assignRiderFcm: {
              staffId: riderId,
              isDelivery: true,
              customerName: order.customerName || order.userName || '',
              address: pickupAddressFromOrder(order),
              slot: `${deliveryDate || ''} ${deliveryTime || ''}`.trim(),
              isInstant: false,
              tokenNumber: order.tokenNumber || '',
              tokensMap: order.tokens || null,
            },
          };
        } else {
          // Pickup assignment
          if (order.status !== 'placed' && order.status !== 'confirmed') {
            return { ok: false, error: 'invalid_state' };
          }

          // Write ALL pickup rider fields atomically in ONE tx write (no duplicate post-tx write & no undefined vendorId crash)
          const pickupOrderPatch = {
            riderId: riderId,
            riderName: rName,
            riderPhone: rPhone,
            pickupRider: { id: riderId, name: rName, phone: rPhone },
            manualHold: admin.firestore.FieldValue.delete(),
            updatedAt: now,
          };
          tx.update(orderRef, pickupOrderPatch);
          tx.set(vendorRef, pickupOrderPatch, { merge: true });

          const total = (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || 0;
          const isExpress = isOrderExpress(order);
          if (taskSnap && taskSnap.exists) {
            tx.update(taskRef, {
              assignee: riderId,
              assignedBy: auth.uid,
              assignedAt: now,
              status: 'assigned',
              manualHold: false,
              isExpress,
              fcmSent: true,
              acceptedAt: admin.firestore.FieldValue.delete(),
            });
          } else if (queueSnap && queueSnap.exists) {
            const qData = queueSnap.data();
            tx.set(taskRef, {
              ...qData,
              orderId,
              userId,
              vendorId,
              assignee: riderId,
              assignedBy: auth.uid,
              assignedAt: now,
              status: 'assigned',
              manualHold: false,
              isExpress: isExpress || isOrderExpress(qData),
              fcmSent: true,
              customerName: qData.customerName || (order && (order.customerName || order.userName)) || '',
              customerPhone: qData.customerPhone || (order && (order.customerPhone || order.userPhone)) || '',
              pickupAddress: qData.pickupAddress || pickupAddressFromOrder(order),
              pickupSlot: qData.pickupSlot || order.pickupDetails || null,
              items: nonEmptyItems(qData.items, order && order.items),
              totalAmount: (typeof qData.totalAmount === 'number' && qData.totalAmount > 0) ? qData.totalAmount : total,
              billDetails: qData.billDetails || (order && order.billDetails) || null,
              latitude: extractLatitudeFromOrder(qData) || extractLatitudeFromOrder(order) || null,
              longitude: extractLongitudeFromOrder(qData) || extractLongitudeFromOrder(order) || null,
            });
            tx.delete(queueRef);
          } else {
            // Manual pickup assignment with no existing task/queue — create one.
            tx.set(taskRef, {
              orderId, userId, vendorId, assignee: riderId, assignedBy: auth.uid, status: 'assigned',
              manualHold: false,
              isExpress,
              fcmSent: true,
              customerName: (order && (order.customerName || order.userName)) || '',
              customerPhone: (order && (order.customerPhone || order.userPhone)) || '',
              pickupAddress: pickupAddressFromOrder(order),
              pickupSlot: order.pickupDetails || null,
              tokenNumber: order.tokenNumber || null,
              tokens: order.tokens || null,
              pickupOTP: order.pickupOTP || null,
              items: nonEmptyItems(order && order.items, []),
              totalAmount: total,
              billDetails: (order && order.billDetails) || null,
              paymentStatus: (order && (order.paymentStatus || order.paymentMethod)) || 'pending',
              paymentMode: (order && (order.paymentMode || order.paymentMethod)) || '',
              notes: (order && (order.notes || order.instruction)) || '',
              latitude: extractLatitudeFromOrder(order),
              longitude: extractLongitudeFromOrder(order),
              assignedAt: now, createdAt: now,
            });
          }
          const isInstant = Boolean(order.pickupDetails && order.pickupDetails.isInstant);
          const slot = (order.pickupDetails && order.pickupDetails.type === 'instant')
            ? 'Instant Pickup'
            : (order.pickupDetails && order.pickupDetails.scheduledTime) || '';
          return {
            ok: true,
            status: 'assigned',
            _assignRiderFcm: {
              staffId: riderId,
              isDelivery: false,
              customerName: order.customerName || order.userName || '',
              address: pickupAddressFromOrder(order),
              slot,
              isInstant,
              tokenNumber: order.tokenNumber || '',
              tokensMap: order.tokens || null,
            },
          };
        }
      }

      if (action === 'unassignPickup') {
        if (order.status !== 'placed' && order.status !== 'confirmed') {
          return { ok: false, error: 'invalid_state' };
        }
        const clearPickupRiderFields = {
          riderId: admin.firestore.FieldValue.delete(),
          riderName: admin.firestore.FieldValue.delete(),
          pickupRider: admin.firestore.FieldValue.delete(),
          updatedAt: now,
        };
        tx.update(orderRef, clearPickupRiderFields);
        tx.set(vendorRef, clearPickupRiderFields, { merge: true });

        // Move the pickup out of a rider's queue and hold it from auto-assignment until supervisor assigns/reschedules.
        const prevTask = taskSnap && taskSnap.exists ? (taskSnap.data() || {}) : {};
        if (taskSnap && taskSnap.exists) {
          tx.delete(taskRef);
        }
        if (queueSnap && queueSnap.exists) {
          tx.update(queueRef, {
            status: 'manual_hold',
            manualHold: true,
            unassignedAt: now,
            unassignedBy: auth.uid,
          });
        } else {
          tx.set(queueRef, {
            orderId, userId, vendorId, status: 'manual_hold',
            manualHold: true,
            unassignedAt: now,
            unassignedBy: auth.uid,
            customerName: (order && (order.customerName || order.userName)) || prevTask.customerName || '',
            customerPhone: (order && (order.customerPhone || order.userPhone)) || prevTask.customerPhone || '',
            pickupAddress: pickupAddressFromOrder(order) || prevTask.pickupAddress || '',
            pickupSlot: order.pickupDetails || prevTask.pickupSlot || null,
            tokenNumber: order.tokenNumber || prevTask.tokenNumber || null,
            tokens: order.tokens || prevTask.tokens || null,
            pickupOTP: order.pickupOTP || prevTask.pickupOTP || null,
            items: nonEmptyItems(order && order.items, prevTask.items),
            totalAmount: (order && (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal)) || prevTask.totalAmount || 0,
            billDetails: (order && order.billDetails) || prevTask.billDetails || null,
            latitude: extractLatitudeFromOrder(order) || extractLatitudeFromOrder(prevTask) || null,
            longitude: extractLongitudeFromOrder(order) || extractLongitudeFromOrder(prevTask) || null,
            createdAt: now,
          });
        }
        return { ok: true, status: 'manual_hold' };
      }

      if (action === 'unassignDelivery') {
        if (order.status !== 'ready' && order.status !== 'out_for_delivery') {
          return { ok: false, error: 'invalid_state' };
        }
        const { resetSlot, reason, note } = data;
        // Move the delivery out of the rider's queue, return order to 'ready', and hold from auto-assign
        const updateData = {
          status: 'ready',
          updatedAt: now,
          manualDeliveryHold: true,
          outForDeliveryAt: admin.firestore.FieldValue.delete(),
          deliveryRiderId: admin.firestore.FieldValue.delete(),
          deliveryRiderName: admin.firestore.FieldValue.delete(),
          deliveryRiderPhone: admin.firestore.FieldValue.delete(),
          deliveryRider: admin.firestore.FieldValue.delete(),
          riderId: admin.firestore.FieldValue.delete(),
          riderName: admin.firestore.FieldValue.delete(),
          ...(resetSlot ? {
            deliveryDate: admin.firestore.FieldValue.delete(),
            deliveryTime: admin.firestore.FieldValue.delete(),
            deliveryScheduledAt: admin.firestore.FieldValue.delete(),
          } : {}),
        };
        tx.update(orderRef, updateData);
        tx.set(vendorRef, updateData, { merge: true });

        if (delTaskSnap && delTaskSnap.exists) {
          tx.update(delTaskRef, {
            assignee: null,
            status: resetSlot ? 'awaiting_slot' : 'manual_hold',
            manualHold: true,
            unassignedAt: now,
            unassignedBy: auth.uid,
            assignedAt: admin.firestore.FieldValue.delete(),
            acceptedAt: admin.firestore.FieldValue.delete(),
            pickedUpAt: admin.firestore.FieldValue.delete(),
            ...(resetSlot ? {
              deliveryDate: admin.firestore.FieldValue.delete(),
              deliveryTime: admin.firestore.FieldValue.delete(),
            } : {}),
            ...(reason ? { returnReason: reason } : {}),
            ...(note ? { returnNote: note } : {}),
          });
        }
        return { ok: true, status: 'unassigned' };
      }

      // ── Helper step assignment (mirror of rider assign/unassign, per process step) ──
      if (action === 'assignStepToHelper' || action === 'unassignStep') {
        const { processId, helperId } = data;
        if (!processId || typeof processId !== 'string' || !pRef) return { ok: false, error: 'invalid_input' };
        if (!pSnap || !pSnap.exists) return { ok: false, error: 'not_found' };
        const p = pSnap.data();
        const step = p.steps[p.currentIndex];
        const s = (p.stages && p.stages[step]) || {};
        if (!step || p.status === 'done' || s.completedAt) return { ok: false, error: 'invalid_state' };

        // eslint-disable-next-line no-unused-vars
        const { assignee, assigneeName, assignedBy, assignedAt, acceptedAt, ...progress } = s;

        if (action === 'unassignStep') {
          if (!assignee && !s.startedAt && !s.machineName) return { ok: true, status: 'unassigned' };
          const isMachine = step === 'getting_washed' || step === 'getting_dried' || step === 'getting_ironed';
          const shouldClearStart = Boolean(data.clearStartedAt) || !isMachine;
          let baseProgress = shouldClearStart
            ? (({ startedAt, detergentAddedAt, softenerAddedAt, ...rest }) => rest)(progress)
            : progress;
          // If the machine hasn't actually started running, clear machineName so the slot stays open
          if (!s.startedAt || shouldClearStart) {
            const { machineName, ...cleanMachine } = baseProgress;
            baseProgress = cleanMachine;
          }
          const updateStage = {
            ...baseProgress,
            heldInQueue: true, // Supervisor explicitly moved this to queue: do NOT auto-assign!
            queuedAt: now,
          };
          tx.update(pRef, { [`stages.${step}`]: updateStage });

          if (assignee) {
            try {
              const hRef = db.doc(`ops_staff/${assignee}`);
              tx.update(hRef, { activeHelperTask: admin.firestore.FieldValue.delete() });
            } catch (e) {
              console.warn('Could not clear activeHelperTask on staff doc', e);
            }
          }
          return { ok: true, status: 'unassigned' };
        }

        if (!helperId || typeof helperId !== 'string') return { ok: false, error: 'invalid_input' };
        const h = helperStaffSnap && helperStaffSnap.exists ? helperStaffSnap.data() : null;
        if (!h || h.onShift !== true || h.role === 'rider') return { ok: false, error: 'helper_unavailable' };

        // acceptedAt is cleared so the new helper gets the popup and must acknowledge.
        // eslint-disable-next-line no-unused-vars
        const { heldInQueue: _h, ...cleanProgress } = progress;
        tx.update(pRef, {
          [`stages.${step}`]: { ...cleanProgress, assignee: helperId, assigneeName: h.name || '', assignedBy: auth.uid, assignedAt: now },
        });

        // Set activeHelperTask for the new helper
        const hRef = db.doc(`ops_staff/${helperId}`);
        tx.update(hRef, {
          activeHelperTask: { orderId: p.orderId || processId, step }
        });

        // Clear activeHelperTask on previous assignee if different
        if (assignee && assignee !== helperId) {
          try {
            const oldRef = db.doc(`ops_staff/${assignee}`);
            tx.update(oldRef, { activeHelperTask: admin.firestore.FieldValue.delete() });
          } catch (e) {
            console.warn('Could not clear activeHelperTask on previous assignee', e);
          }
        }

        return {
          ok: true,
          status: 'assigned',
          _assignStepFcm: {
            staffId: helperId,
            orderId: p.orderId || processId,
            customerName: p.customerName || order.customerName || order.userName || '',
            step,
            tokenNumber: p.tokenNumber || order.tokenNumber || '',
            tokensMap: p.tokens || order.tokens || null,
          },
        };
      }

      return { ok: false, error: 'invalid_action' };
    });

    const resolvedVendorId = result._vendorId || reqVendorId || 'default';
    if (result._vendorId !== undefined) delete result._vendorId;

    if (result.ok && action === 'assignStepToHelper' && result._assignStepFcm) {
      const stepFcm = result._assignStepFcm;
      delete result._assignStepFcm;
      try {
        await sendFCMOrderAssignment({
          staffId: stepFcm.staffId,
          orderId: stepFcm.orderId,
          taskType: 'step',
          customerName: stepFcm.customerName,
          step: stepFcm.step,
          stepName: stepFcm.step,
          assignedBySupervisor: true,
          isSupervisorOverride: true,
          tokenNumber: stepFcm.tokenNumber,
          tokensMap: stepFcm.tokensMap,
        });
      } catch (err) {
        console.error('assignStepToHelper FCM push error', err);
      }
    }

    if (result.ok && action === 'assignTaskToRider' && result._assignRiderFcm) {
      const rf = result._assignRiderFcm;
      delete result._assignRiderFcm;
      try {
        await sendFCMOrderAssignment({
          staffId: rf.staffId,
          orderId,
          taskType: rf.isDelivery ? 'delivery' : (rf.isInstant ? 'Instant Pickup' : 'Pickup'),
          customerName: rf.customerName,
          address: rf.address,
          slot: rf.slot,
          isInstant: rf.isInstant,
          assignedBySupervisor: true,
          isSupervisorOverride: true,
          tokenNumber: rf.tokenNumber,
          tokensMap: rf.tokensMap,
        });
      } catch (err) {
        console.error('assignTaskToRider FCM push error', err);
      }
    }

    if (result.ok && action === 'markOutForDelivery' && result._markOutFcm) {
      const fcmInfo = result._markOutFcm;
      delete result._markOutFcm;
      try {
        await sendFCMOrderAssignment({
          staffId: fcmInfo.staffId,
          orderId,
          taskType: fcmInfo.isExpress ? '⚡ Express Delivery (6-8h)' : 'delivery',
          customerName: fcmInfo.customerName,
          address: fcmInfo.address,
          slot: fcmInfo.slot || (fcmInfo.isExpress ? '⚡ Express 6-8h Priority' : ''),
          isInstant: fcmInfo.isExpress,
          assignedBySupervisor: true,
          isSupervisorOverride: true,
          tokenNumber: fcmInfo.tokenNumber || '',
          tokensMap: fcmInfo.tokensMap || null,
        });
      } catch (err) {
        console.error('markOutForDelivery FCM push error', err);
      }
    }

    // After a successful cancel, clean up ops_process docs (outside the tx since
    // it requires a collection query by parentOrderId).
    if (result.ok && action === 'cancelOrder') {
      try {
        await deleteProcessDocs(orderId, userId, resolvedVendorId);
      } catch (err) {
        console.error(`supervisorActions: process cleanup failed for ${orderId}`, err);
      }
    }

    return result;
  } catch (err) {
    console.error('supervisorActions failed', err);
    return { ok: false, error: 'server_error' };
  }
}

exports.supervisorActions = onCall(LEGACY_CALLABLE_OPTS, handleSupervisorActions);
exports.supervisorActionsAsia = onCall(ASIA_CALLABLE_OPTS, handleSupervisorActions);

// Universal safety net: fires whenever an ops_tasks is written/assigned to a rider
exports.onOpsTaskWritten = onDocumentWritten({ document: 'ops_tasks/{orderId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return;
  const before = event.data.before ? event.data.before.data() : null;
  const after = event.data.after ? event.data.after.data() : null;
  if (!after) return; // deleted

  let enrichedAfter = after;
  let fetchedOrderData = null;

  // Auto-heal missing customer details directly onto ops_tasks WITHOUT suppressing FCM:
  // Note: check `typeof after.totalAmount !== 'number'` so ₹0 credit/subscription orders don't re-trigger auto-heal!
  const hasItems = Array.isArray(after.items) && after.items.length > 0;
  if (!after.customerName || !after.customerPhone || !after.pickupAddress || !hasItems || !after.latitude || !after.longitude || typeof after.totalAmount !== 'number' || !after.billDetails) {
    try {
      const orderId = event.params.orderId;
      let userId = after.userId;
      let order = null;
      if (userId) {
        const snap = await db.doc(`users/${userId}/orders/${orderId}`).get();
        if (snap.exists) order = snap.data();
      }
      if (!order) {
        const cgSnap = await db.collectionGroup('orders').where('id', '==', orderId).limit(1).get();
        if (!cgSnap.empty) {
          order = cgSnap.docs[0].data();
          userId = userId || order.userId || (cgSnap.docs[0].ref.parent && cgSnap.docs[0].ref.parent.parent && cgSnap.docs[0].ref.parent.parent.id);
        }
      }
      if (order) {
        fetchedOrderData = order;
        const total = (order.totalAmount || (order.billDetails && order.billDetails.total) || order.cartTotal) || 0;
        const patch = {};
        if (!after.customerName) patch.customerName = order.customerName || order.userName || '';
        if (!after.customerPhone) patch.customerPhone = order.customerPhone || order.userPhone || '';
        if (!after.pickupAddress) patch.pickupAddress = pickupAddressFromOrder(order);
        if (!hasItems && Array.isArray(order.items) && order.items.length > 0) patch.items = order.items;
        if (typeof after.totalAmount !== 'number' || (after.totalAmount === 0 && total > 0)) {
          if (typeof total === 'number') patch.totalAmount = total;
        }
        if (!after.billDetails && order.billDetails) patch.billDetails = order.billDetails;
        if (!after.paymentStatus) patch.paymentStatus = order.paymentStatus || order.paymentMethod || 'pending';
        if (!after.paymentMode) patch.paymentMode = order.paymentMode || order.paymentMethod || '';
        if (!after.notes && (order.notes || order.instruction)) patch.notes = order.notes || order.instruction || '';
        if (!after.tokens && order.tokens) patch.tokens = order.tokens;
        const lat = extractLatitudeFromOrder(order);
        const lng = extractLongitudeFromOrder(order);
        if (!after.latitude && lat !== null) {
          patch.latitude = lat;
        }
        if (!after.longitude && lng !== null) {
          patch.longitude = lng;
        }
        if (userId && !after.userId) patch.userId = userId;

        if (Object.keys(patch).length > 0) {
          enrichedAfter = { ...after, ...patch };
          await db.doc(`ops_tasks/${orderId}`).set(patch, { merge: true });
        }
      }
    } catch (e) {
      console.warn('onOpsTaskWritten auto-heal error:', e);
    }
  }

  const newAssignee = enrichedAfter.assignee;
  const oldAssignee = before ? before.assignee : null;
  const isSupervisorManual = Boolean(enrichedAfter.assignedBy && enrichedAfter.assignedBy !== 'system_auto');

  // Only trigger if assignee was newly set or changed, and task is pending/assigned
  // (Paths that already send FCM directly stamp fcmSent: true; supervisor manual assignments also send directly)
  if (
    newAssignee &&
    newAssignee !== oldAssignee &&
    !isSupervisorManual &&
    enrichedAfter.fcmSent !== true &&
    (enrichedAfter.status === 'pending' || enrichedAfter.status === 'assigned')
  ) {
    const isExp = isOrderExpress(enrichedAfter);
    const isInstant = Boolean(enrichedAfter.pickupSlot && enrichedAfter.pickupSlot.isInstant);
    const slot = isExp
      ? `⚡ Express 6-8h${enrichedAfter.pickupSlot && enrichedAfter.pickupSlot.scheduledTime ? ` • ${enrichedAfter.pickupSlot.scheduledTime}` : ''}`
      : (enrichedAfter.pickupSlot && enrichedAfter.pickupSlot.type === 'instant')
      ? 'Instant Pickup'
      : (enrichedAfter.pickupSlot && enrichedAfter.pickupSlot.scheduledTime) || '';
    await sendFCMOrderAssignment({
      staffId: newAssignee,
      orderId: event.params.orderId,
      taskType: isExp ? '⚡ Express Pickup (6-8h)' : (isInstant ? 'Instant Pickup' : 'Pickup'),
      customerName: enrichedAfter.customerName || '',
      address: enrichedAfter.pickupAddress || '',
      slot,
      isInstant: isInstant || isExp,
      tokenNumber: enrichedAfter.tokenNumber || '',
      tokensMap: enrichedAfter.tokens || null,
    });
  }

  // Dual-write assigned pickup rider details to customer's order doc ONLY if not already matching
  // (eliminates duplicate writes & double customer-app v1 function triggers)
  if (newAssignee && newAssignee !== oldAssignee) {
    try {
      const uid = enrichedAfter.userId;
      if (uid) {
        const orderRef = db.doc(`users/${uid}/orders/${event.params.orderId}`);
        const [staffSnap, orderSnap] = await Promise.all([
          db.doc(`ops_staff/${newAssignee}`).get(),
          fetchedOrderData ? Promise.resolve(null) : orderRef.get(),
        ]);
        const staffData = staffSnap.exists ? staffSnap.data() : null;
        const rName = staffData?.name || 'SpinZo Pickup Partner';
        const rPhone = staffData?.phone || '';
        const currentOrder = fetchedOrderData || (orderSnap && orderSnap.exists ? orderSnap.data() : null);
        if (needsPickupRiderOrderSync(currentOrder, newAssignee, rName, rPhone)) {
          await orderRef.set({
            riderId: newAssignee,
            riderName: rName,
            riderPhone: rPhone,
            pickupRider: { id: newAssignee, name: rName, phone: rPhone },
          }, { merge: true });
        }
      }
    } catch (rSyncErr) {
      console.warn('onOpsTaskWritten sync rider to order error:', rSyncErr);
    }
  }
});

// Privileged admin/supervisor HTTP endpoint to heal active ops_tasks (requires Firebase Auth Bearer ID token)
exports.healOpsTasks = onRequest({ ...ASIA_TRIGGER_OPTS, cors: true, invoker: 'public' }, async (req, res) => {
  try {
    const idToken = extractBearerToken(req.headers && (req.headers.authorization || req.headers.Authorization));
    if (!idToken) {
      return res.status(401).json({ ok: false, error: 'unauthenticated' });
    }

    let decodedToken;
    try {
      decodedToken = await admin.auth().verifyIdToken(idToken);
    } catch (authErr) {
      return res.status(401).json({ ok: false, error: 'invalid_token' });
    }

    const [rosterSnap, adminPhonesSnap, staffSnap] = await Promise.all([
      db.doc('config/opsStaff').get(),
      db.doc('config/adminPhones').get(),
      decodedToken.uid ? db.doc(`ops_staff/${decodedToken.uid}`).get() : Promise.resolve(null),
    ]);
    const authorized = isAuthorizedAdminOrSupervisor({
      decodedToken,
      rosterPhones: rosterSnap.exists && rosterSnap.data().phones ? rosterSnap.data().phones : {},
      adminPhonesDoc: adminPhonesSnap.exists ? adminPhonesSnap.data() : null,
      staffDocData: staffSnap && staffSnap.exists ? staffSnap.data() : null,
    });
    if (!authorized) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    const tasksToHeal = new Map();

    // Query active ops_tasks directly instead of scanning lifetime history per staff member
    const [activeTasksSnap, queueSnap] = await Promise.all([
      db.collection('ops_tasks')
        .where('status', 'in', ['pending', 'assigned', 'in_transit_to_store'])
        .get(),
      db.collection('ops_queue').get(),
    ]);
    activeTasksSnap.forEach((d) => {
      tasksToHeal.set(d.id, { ref: d.ref, data: d.data() });
    });
    queueSnap.forEach((d) => {
      const td = d.data();
      if (td.status === 'pending') {
        tasksToHeal.set(d.id, { ref: d.ref, data: td });
      }
    });

    let updatedCount = 0;
    const details = [];

    for (const [taskId, { ref: tRef, data: td }] of tasksToHeal.entries()) {
      const targetOrderId = td.orderId || taskId;
      let targetUserId = td.userId;
      let orderData = null;

      if (targetUserId) {
        const oSnap = await db.doc(`users/${targetUserId}/orders/${targetOrderId}`).get();
        if (oSnap.exists) {
          orderData = oSnap.data();
        } else {
          const userOrdersSnap = await db.collection(`users/${targetUserId}/orders`).get();
          for (const uDoc of userOrdersSnap.docs) {
            if (uDoc.id.toLowerCase() === targetOrderId.toLowerCase() || uDoc.id.toUpperCase().endsWith(targetOrderId.toUpperCase().slice(-6))) {
              orderData = uDoc.data();
              break;
            }
          }
        }
      }

      if (!orderData) {
        const vendorsSnap = await db.collection('vendors').get();
        for (const vDoc of vendorsSnap.docs) {
          const voSnap = await db.doc(`vendors/${vDoc.id}/orders/${targetOrderId}`).get();
          if (voSnap.exists) {
            orderData = voSnap.data();
            if (!targetUserId && orderData.userId) targetUserId = orderData.userId;
            break;
          }
        }
      }

      if (orderData) {
        const total = (orderData.totalAmount || (orderData.billDetails && orderData.billDetails.total) || orderData.cartTotal) || 0;
        const patch = {
          customerName: orderData.customerName || orderData.userName || '',
          customerPhone: orderData.customerPhone || orderData.userPhone || '',
          pickupAddress: pickupAddressFromOrder(orderData),
          items: orderData.items || [],
          totalAmount: total,
          paymentStatus: orderData.paymentStatus || orderData.paymentMethod || 'pending',
          paymentMode: orderData.paymentMode || orderData.paymentMethod || '',
          notes: orderData.notes || orderData.instruction || '',
          latitude: orderData.latitude || (orderData.address && orderData.address.latitude) || null,
          longitude: orderData.longitude || (orderData.address && orderData.address.longitude) || null,
        };
        if (orderData.tokens && !td.tokens) patch.tokens = orderData.tokens;
        if (targetUserId && !td.userId) patch.userId = targetUserId;
        await tRef.set(patch, { merge: true });
        updatedCount += 1;
        details.push({ orderId: targetOrderId, customerName: patch.customerName, phone: patch.customerPhone, address: patch.pickupAddress });
      } else {
        details.push({ orderId: targetOrderId, error: 'order_not_found', userId: targetUserId });
      }
    }

    return res.json({ ok: true, foundPending: tasksToHeal.size, updatedCount, details });
  } catch (err) {
    console.error('healOpsTasks error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Universal safety net: fires whenever an ops_delivery_tasks is assigned to a rider
exports.onDeliveryTaskWritten = onDocumentWritten({ document: 'ops_delivery_tasks/{orderId}', ...ASIA_TRIGGER_OPTS }, async (event) => {
  if (!event.data) return;
  const before = event.data.before ? event.data.before.data() : null;
  const after = event.data.after ? event.data.after.data() : null;
  if (!after) return;

  const newAssignee = after.assignee;
  const oldAssignee = before ? before.assignee : null;
  const isSupervisorManual = Boolean(after.assignedBy && after.assignedBy !== 'system_auto');

  if (
    newAssignee &&
    newAssignee !== oldAssignee &&
    !isSupervisorManual &&
    after.fcmSent !== true &&
    (after.status === 'assigned' || after.status === 'out_for_delivery')
  ) {
    const isExp = isOrderExpress(after);
    await sendFCMOrderAssignment({
      staffId: newAssignee,
      orderId: event.params.orderId,
      taskType: isExp ? '⚡ Express Delivery (6-8h)' : 'delivery',
      customerName: after.customerName || '',
      address: after.deliveryAddress || '',
      slot: `${after.deliveryDate || ''} ${after.deliveryTime || ''}`.trim() || (isExp ? '⚡ Express 6-8h Priority' : ''),
      isInstant: isExp,
      tokenNumber: after.tokenNumber || '',
      tokensMap: after.tokens || null,
    });
  }

  // Dual-write assigned delivery rider details to customer's order doc ONLY if not already matching
  // (eliminates duplicate writes & double customer-app v1 function triggers)
  if (newAssignee && newAssignee !== oldAssignee) {
    try {
      const uid = after.userId;
      if (uid) {
        const orderRef = db.doc(`users/${uid}/orders/${event.params.orderId}`);
        const [staffSnap, orderSnap] = await Promise.all([
          db.doc(`ops_staff/${newAssignee}`).get(),
          orderRef.get(),
        ]);
        const staffData = staffSnap.exists ? staffSnap.data() : null;
        const dName = staffData?.name || 'SpinZo Delivery Partner';
        const dPhone = staffData?.phone || '';
        const currentOrder = orderSnap.exists ? orderSnap.data() : null;
        if (needsDeliveryRiderOrderSync(currentOrder, newAssignee, dName, dPhone)) {
          await orderRef.set({
            deliveryRiderId: newAssignee,
            deliveryRiderName: dName,
            deliveryRiderPhone: dPhone,
            deliveryRider: { id: newAssignee, name: dName, phone: dPhone },
          }, { merge: true });
        }
      }
    } catch (rSyncErr) {
      console.warn('onDeliveryTaskWritten sync delivery rider to order error:', rSyncErr);
    }
  }
});
