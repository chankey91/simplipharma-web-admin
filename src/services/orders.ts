import { collection, getDocs, doc, updateDoc, query, orderBy, limit, startAfter, Timestamp, db, getDoc, where, writeBatch, getUserProfile, addDoc } from './firebase';
import { deleteField, type QueryConstraint, type QueryDocumentSnapshot } from 'firebase/firestore';
import { Order, OrderStatus, OrderTimelineEvent, OrderMedicine, Medicine, PurchaseInvoice, Payment, PaymentMethod, PaymentRequestCreditApplication } from '../types';
import {
  reduceStockBatchesFromMedicine,
  restoreStockToBatch,
  restoreStockBatchesToMedicine,
  getMedicineById,
} from './inventory';
import { generateOrderInvoiceNumber } from '../utils/invoiceNumber';
import { isAlternateSellingFirm, sellingNumberPrefix } from '../constants/sellingFirms';
import { paidFreeFromAllocation, physicalQtyFromAllocation } from '../utils/schemeFulfillment';
import {
  collectOrderInventoryDeltas,
  medicinesHaveBatchAssignments,
  normalizeInventoryDeltas,
  type OrderInventoryDelta,
} from '../utils/orderInventoryDeltas';
import {
  applyOrderSchemeFieldsToTarget,
  recomputeFulfillmentLineScheme,
} from '../utils/orderSchemeOverride';
import { nestedFirestoreTimestamp, serverTimestamp } from '../utils/firestoreTimestamps';
import { stripUndefinedDeep } from '../utils/firestorePayload';
import {
  buildPurchaseBatchDiscountLookup,
  resolveOrderLineDisplayDiscountPct,
} from '../utils/orderFulfillmentDiscount';
import { getAllPurchaseInvoices } from './purchaseInvoices';
import { getOrderTradeDiscountSettings } from './orderTradeDiscountSettings';
import { recalculateMedicinesPricingFromInventory } from '../utils/recalculateOrderLinePricing';
import { calculateOrderTotalsFromLines, resolveOrderInvoiceGrandTotal } from '../utils/orderTotals';
import { isReceivableOrder, orderOutstanding } from '../utils/storeReceivables';
import { formatOrderInvoiceLabel } from '../utils/orderDisplay';
import { createOutwardGstSnapshot } from './gstDocuments';
import { assertDocumentDateWritable } from './gstPeriods';
import { gstLinesFromOrderMedicines } from '../utils/gstLineSnapshot';
import { roundMoney2 } from '../utils/retailerWallet';
import { isAwaitingFulfillmentStatus, isCancelledOrderStatus } from '../utils/orderStatus';

const createTimelineEvent = (status: OrderStatus, updatedBy: string, note?: string): OrderTimelineEvent => ({
  status,
  timestamp: nestedFirestoreTimestamp(),
  updatedBy,
  note
});

function resolveOrderInventoryDeltas(data: {
  inventoryDeductions?: unknown;
  medicines?: Order['medicines'];
  fulfillmentDraft?: { medicines?: Order['medicines'] };
}): OrderInventoryDelta[] {
  const fromSnapshot = normalizeInventoryDeltas(data.inventoryDeductions);
  if (fromSnapshot.length > 0) return fromSnapshot;
  const fromMedicines = collectOrderInventoryDeltas(data.medicines);
  if (fromMedicines.length > 0) return fromMedicines;
  return collectOrderInventoryDeltas(data.fulfillmentDraft?.medicines);
}

/** Restore inventory deducted at fulfill time (paid + scheme-free physical qty). */
async function restoreStockForOrderMedicines(
  medicines: Order['medicines'] | undefined,
  options?: { topUpOnly?: boolean; deltas?: OrderInventoryDelta[] }
): Promise<string[]> {
  const deltas = options?.deltas ?? collectOrderInventoryDeltas(medicines);
  return applyInventoryRestores(deltas, options?.topUpOnly === true);
}

async function applyInventoryRestores(
  deltas: OrderInventoryDelta[],
  topUpOnly = false
): Promise<string[]> {
  const errors: string[] = [];
  if (!deltas.length) return errors;

  const byMedicine = new Map<string, { label: string; batches: OrderInventoryDelta[] }>();
  for (const delta of deltas) {
    let entry = byMedicine.get(delta.medicineId);
    if (!entry) {
      entry = { label: delta.medicineName || delta.medicineId, batches: [] };
      byMedicine.set(delta.medicineId, entry);
    }
    entry.batches.push(delta);
  }

  await Promise.all(
    [...byMedicine.entries()].map(async ([medicineId, { label, batches }]) => {
      try {
        await restoreStockBatchesToMedicine(medicineId, batches, { topUpOnly });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Failed to restore stock for ${label}: ${msg}`);
      }
    })
  );

  return errors;
}

function toNum(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) ? n : 0;
}

import type { LedgerOrder } from '../utils/storeLedger';

function mapOrderDoc(docSnap: { id: string; data: () => Record<string, unknown> }): Order {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    ...data,
    orderDate: (data.orderDate as { toDate?: () => Date })?.toDate?.() || new Date(),
    timeline:
      (data.timeline as Array<Record<string, unknown>> | undefined)?.map((t) => ({
        ...t,
        timestamp: (t.timestamp as { toDate?: () => Date })?.toDate?.() || new Date(),
      })) || [],
  } as Order;
}

/** Payments recorded under orders/{orderId}/payments (mobile / SO collection flow). */
export const getOrderPayments = async (orderId: string): Promise<Payment[]> => {
  const snapshot = await getDocs(collection(db, 'orders', orderId, 'payments'));
  return snapshot.docs.map((docSnap) => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      orderId,
      ...data,
      paymentDate: data.paymentDate?.toDate?.() || new Date(),
    } as Payment;
  });
};

async function enrichOrdersWithPayments(orders: Order[]): Promise<LedgerOrder[]> {
  return Promise.all(
    orders.map(async (order) => {
      const subPayments = await getOrderPayments(order.id);
      const docPayments =
        Array.isArray(order.payments) && order.payments.length > 0 ? order.payments : [];
      const ledgerPayments = subPayments.length > 0 ? subPayments : docPayments;
      return { ...order, ledgerPayments };
    })
  );
}

/** One retailer's orders in [startMs, endMs), newest first. Cancelled orders are included; the caller decides. */
export const getRetailerOrdersInRange = async (
  retailerId: string,
  startMs: number,
  endMs: number
): Promise<Order[]> => {
  const rid = retailerId.trim();
  if (!rid) return [];
  const ordersCol = collection(db, 'orders');
  try {
    const snapshot = await getDocs(
      query(
        ordersCol,
        where('retailerId', '==', rid),
        where('orderDate', '>=', Timestamp.fromMillis(startMs)),
        where('orderDate', '<', Timestamp.fromMillis(endMs)),
        orderBy('orderDate', 'desc')
      )
    );
    return snapshot.docs.map((docSnap) => mapOrderDoc(docSnap));
  } catch (error) {
    console.warn('getRetailerOrdersInRange query failed, falling back:', error);
    const all = await getRetailerOrdersForSchemeHistory(rid);
    return all.filter((order) => {
      const d = order.orderDate instanceof Date ? order.orderDate : new Date(order.orderDate);
      const t = d.getTime();
      return t >= startMs && t < endMs;
    });
  }
};

/** All orders for a retailer, with payment lines attached for ledger generation. */
export const getOrdersByRetailer = async (retailerId: string): Promise<LedgerOrder[]> => {
  const ordersCol = collection(db, 'orders');
  try {
    const snapshot = await getDocs(
      query(ordersCol, where('retailerId', '==', retailerId), orderBy('orderDate', 'asc'))
    );
    const orders = snapshot.docs.map((docSnap) => mapOrderDoc(docSnap));
    return enrichOrdersWithPayments(orders);
  } catch (error) {
    console.warn('getOrdersByRetailer query failed, falling back to full scan:', error);
    const snapshot = await getDocs(ordersCol);
    const orders = snapshot.docs
      .map((docSnap) => mapOrderDoc(docSnap))
      .filter((o) => o.retailerId === retailerId)
      .sort((a, b) => {
        const dateA = a.orderDate instanceof Date ? a.orderDate : new Date(a.orderDate);
        const dateB = b.orderDate instanceof Date ? b.orderDate : new Date(b.orderDate);
        return dateA.getTime() - dateB.getTime();
      });
    return enrichOrdersWithPayments(orders);
  }
};

/**
 * Retailer orders for scheme history (no payment subcollection reads).
 * Prefer recent first; caller builds last-scheme map.
 */
export const getRetailerOrdersForSchemeHistory = async (
  retailerId: string
): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  try {
    const snapshot = await getDocs(
      query(ordersCol, where('retailerId', '==', retailerId), orderBy('orderDate', 'desc'))
    );
    return snapshot.docs.map((docSnap) => mapOrderDoc(docSnap));
  } catch (error) {
    console.warn('getRetailerOrdersForSchemeHistory query failed, falling back:', error);
    const snapshot = await getDocs(ordersCol);
    return snapshot.docs
      .map((docSnap) => mapOrderDoc(docSnap))
      .filter((o) => o.retailerId === retailerId)
      .sort((a, b) => {
        const dateA = a.orderDate instanceof Date ? a.orderDate : new Date(a.orderDate);
        const dateB = b.orderDate instanceof Date ? b.orderDate : new Date(b.orderDate);
        return dateB.getTime() - dateA.getTime();
      });
  }
};

export const getOrderById = async (orderId: string): Promise<Order | null> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  
  if (!orderDoc.exists()) return null;
  
  const data = orderDoc.data();
  return {
    id: orderDoc.id,
    ...data,
    orderDate: data.orderDate?.toDate() || new Date(),
    timeline: data.timeline?.map((t: any) => ({
      ...t,
      timestamp: t.timestamp?.toDate() || new Date()
    })) || []
  } as Order;
};

/** Lightweight payment-status lookup for a set of order ids (e.g. payment request rows). */
export const getOrderPaymentStatuses = async (
  orderIds: string[]
): Promise<Map<string, string>> => {
  const unique = [...new Set(orderIds.filter(Boolean))];
  const map = new Map<string, string>();
  await Promise.all(
    unique.map(async (id) => {
      const snap = await getDoc(doc(db, 'orders', id));
      if (snap.exists()) {
        const ps = snap.data().paymentStatus;
        map.set(id, ps ? String(ps) : 'Unpaid');
      }
    })
  );
  return map;
};

export const getAllOrders = async (): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  try {
    const q = query(ordersCol, orderBy('orderDate', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        orderDate: data.orderDate?.toDate() || new Date(),
        timeline: data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date()
        })) || []
      } as Order;
    });
  } catch (error) {
    console.warn('OrderBy query failed, sorting in memory:', error);
    const snapshot = await getDocs(ordersCol);
    const orders = snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        orderDate: data.orderDate?.toDate() || new Date(),
        timeline: data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date()
        })) || []
      } as Order;
    });
    
    return orders.sort((a, b) => {
      const dateA = a.orderDate instanceof Date ? a.orderDate : new Date(a.orderDate);
      const dateB = b.orderDate instanceof Date ? b.orderDate : new Date(b.orderDate);
      return dateB.getTime() - dateA.getTime();
    });
  }
};

/** All orders for margin / offer lists. Pages so one snapshot is not the whole history, and drops timeline. */
export const getReportOrders = async (
  onProgress?: (count: number) => void
): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  const pageSize = 60;
  const orders: Order[] = [];
  let cursor: QueryDocumentSnapshot | null = null;

  for (;;) {
    const constraints: QueryConstraint[] = [orderBy('orderDate', 'desc')];
    if (cursor) constraints.push(startAfter(cursor));
    constraints.push(limit(pageSize));
    const snapshot = await getDocs(query(ordersCol, ...constraints));
    if (snapshot.empty) break;
    for (const docSnap of snapshot.docs) {
      const data = docSnap.data();
      const { timeline: _timeline, fulfillmentDraft: _draft, ...rest } = data;
      orders.push({
        id: docSnap.id,
        ...rest,
        orderDate: data.orderDate?.toDate?.() || new Date(),
        timeline: [],
      } as unknown as Order);
    }
    onProgress?.(orders.length);
    cursor = snapshot.docs[snapshot.docs.length - 1] ?? null;
    if (snapshot.docs.length < pageSize) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return orders;
};

/**
 * Fetch full order documents for a single status. Used by on-demand actions
 * (e.g. exports) so we can avoid loading the entire `orders` collection just to
 * filter it in memory. The `status` field is single-field indexed by default.
 */
export const getOrdersByStatus = async (status: OrderStatus): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  const mapDoc = (docSnap: any): Order => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      ...data,
      orderDate: data.orderDate?.toDate() || new Date(),
      timeline:
        data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date(),
        })) || [],
    } as Order;
  };
  try {
    const snapshot = await getDocs(query(ordersCol, where('status', '==', status)));
    return snapshot.docs.map(mapDoc);
  } catch (error) {
    console.warn('getOrdersByStatus query failed, falling back to full scan:', error);
    try {
      const snapshot = await getDocs(ordersCol);
      return snapshot.docs.map(mapDoc).filter((o) => o.status === status);
    } catch (fallbackError) {
      console.warn('getOrdersByStatus full scan failed:', fallbackError);
      return [];
    }
  }
};

/**
 * Fetch orders for the given statuses (default: those that still hold stock
 * reservations before dispatch). Used to compute batch reservations without
 * loading the entire `orders` collection.
 */
export const getOrdersByStatuses = async (statuses: OrderStatus[]): Promise<Order[]> => {
  const results = await Promise.all(statuses.map((s) => getOrdersByStatus(s)));
  return results.flat();
};

/**
 * Orders with money still owed (Unpaid / Partial, or paymentStatus unset).
 * Order Details treats a missing paymentStatus as Unpaid, so receivables must
 * include those docs too — Firestore `in` queries skip missing fields.
 * Cancelled, Pending, and Picked up are excluded client-side.
 */
export const getReceivableOrders = async (): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  const mapDoc = (docSnap: any): Order => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      ...data,
      orderDate: data.orderDate?.toDate() || new Date(),
      timeline:
        data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date(),
        })) || [],
    } as Order;
  };
  const isCandidate = (o: Order) => {
    if (isCancelledOrderStatus(o.status) || isAwaitingFulfillmentStatus(o.status)) return false;
    const ps = o.paymentStatus;
    return ps === 'Unpaid' || ps === 'Partial' || !ps;
  };
  try {
    // Explicit Unpaid / Partial
    const unpaidPartialSnap = await getDocs(
      query(ordersCol, where('paymentStatus', 'in', ['Unpaid', 'Partial']))
    );
    // Orders with no paymentStatus still show as Unpaid in the UI; Firestore
    // cannot query "field missing", so load billable statuses and keep those.
    const billableSnap = await getDocs(
      query(ordersCol, where('status', 'in', ['Order Fulfillment', 'In Transit', 'Delivered']))
    );
    const byId = new Map<string, Order>();
    for (const docSnap of [...unpaidPartialSnap.docs, ...billableSnap.docs]) {
      const o = mapDoc(docSnap);
      if (isCandidate(o)) byId.set(o.id, o);
    }
    return [...byId.values()];
  } catch (error) {
    console.warn('getReceivableOrders query failed, falling back to full scan:', error);
    const snapshot = await getDocs(ordersCol);
    return snapshot.docs.map(mapDoc).filter(isCandidate);
  }
};

/**
 * Orders whose orderDate falls in [startMs, endMs). Used by the Margin report so
 * a "this month" / "last month" view doesn't scan the entire orders history.
 */
export const getOrdersInRange = async (startMs: number, endMs?: number): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  const mapDoc = (docSnap: any): Order => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      ...data,
      orderDate: data.orderDate?.toDate() || new Date(),
      timeline:
        data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date(),
        })) || [],
    } as Order;
  };
  const constraints = [where('orderDate', '>=', Timestamp.fromMillis(startMs))];
  if (endMs != null) constraints.push(where('orderDate', '<', Timestamp.fromMillis(endMs)));
  try {
    const snapshot = await getDocs(query(ordersCol, ...constraints, orderBy('orderDate', 'desc')));
    return snapshot.docs.map(mapDoc);
  } catch (error) {
    console.warn('getOrdersInRange query failed, falling back to full scan:', error);
    const snapshot = await getDocs(ordersCol);
    return snapshot.docs
      .map(mapDoc)
      .filter((o) => {
        const t = (o.orderDate instanceof Date ? o.orderDate : new Date(o.orderDate)).getTime();
        return t >= startMs && (endMs == null || t < endMs);
      });
  }
};

/**
 * The N most recent orders (by orderDate). Used by the Dashboard's "Recent
 * orders" panel so it doesn't download the whole collection just to show a few.
 */
export const getRecentOrders = async (max = 6): Promise<Order[]> => {
  const ordersCol = collection(db, 'orders');
  const mapDoc = (docSnap: any): Order => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      ...data,
      orderDate: data.orderDate?.toDate() || new Date(),
      timeline:
        data.timeline?.map((t: any) => ({
          ...t,
          timestamp: t.timestamp?.toDate() || new Date(),
        })) || [],
    } as Order;
  };
  try {
    const snapshot = await getDocs(query(ordersCol, orderBy('orderDate', 'desc'), limit(max)));
    return snapshot.docs.map(mapDoc);
  } catch (error) {
    console.warn('getRecentOrders query failed, falling back to full scan:', error);
    const snapshot = await getDocs(ordersCol);
    return snapshot.docs
      .map(mapDoc)
      .sort((a, b) => {
        const da = a.orderDate instanceof Date ? a.orderDate : new Date(a.orderDate);
        const db2 = b.orderDate instanceof Date ? b.orderDate : new Date(b.orderDate);
        return db2.getTime() - da.getTime();
      })
      .slice(0, max);
  }
};

export const updateOrderMedicines = async (
  orderId: string,
  medicines: Order['medicines']
): Promise<void> => {
  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(orderRef, { medicines });
};

export const saveOrderFulfillmentDraft = async (
  orderId: string,
  draft: { medicines: any[]; taxPercentage?: number }
): Promise<void> => {
  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(orderRef, {
    fulfillmentDraft: {
      medicines: draft.medicines,
      taxPercentage: draft.taxPercentage ?? 5,
      updatedAt: serverTimestamp(),
    },
  });
};

export const clearOrderFulfillmentDraft = async (orderId: string): Promise<void> => {
  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(orderRef, { fulfillmentDraft: deleteField() });
};

export const updateOrderTotalAmount = async (
  orderId: string,
  totalAmount: number,
  paidAmount = 0,
  extras?: {
    taxAmount?: number;
    subTotal?: number;
    totalDiscount?: number;
  }
): Promise<void> => {
  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(orderRef, {
    totalAmount,
    dueAmount: Math.max(0, totalAmount - paidAmount),
    ...(extras?.taxAmount !== undefined ? { taxAmount: extras.taxAmount } : {}),
    ...(extras?.subTotal !== undefined ? { subTotal: extras.subTotal } : {}),
    ...(extras?.totalDiscount !== undefined ? { totalDiscount: extras.totalDiscount } : {}),
  });
};

/** Mark pending orders picked up after a product-summary export. Skips anything no longer pending. */
export async function markOrdersPickedUp(orderIds: string[], updatedBy: string): Promise<number> {
  const ids = [...new Set(orderIds.map((id) => id.trim()).filter(Boolean))];
  let marked = 0;
  const chunkSize = 400;
  const medicineIds = new Set<string>();
  for (let i = 0; i < ids.length; i += chunkSize) {
    const slice = ids.slice(i, i + chunkSize);
    const snaps = await Promise.all(slice.map((id) => getDoc(doc(db, 'orders', id))));
    const batch = writeBatch(db);
    let count = 0;
    for (const snap of snaps) {
      if (!snap.exists() || snap.data()?.status !== 'Pending') continue;
      const medicines = Array.isArray(snap.data()?.medicines) ? snap.data()!.medicines : [];
      for (const line of medicines) {
        const medicineId = String(line?.medicineId || '').trim();
        if (medicineId) medicineIds.add(medicineId);
      }
      batch.update(snap.ref, {
        status: 'Picked up',
        medicines: medicines.map((line: Record<string, unknown>) =>
          line.purchaseAvailability === 'found'
            ? line
            : {
                ...line,
                purchaseAvailability: 'pending',
                purchaseAvailabilityUpdatedAt: new Date().toISOString(),
              }
        ),
        timeline: [
          ...(snap.data()?.timeline || []),
          createTimelineEvent('Picked up', updatedBy, 'Marked picked up from the product summary export'),
        ],
      });
      count += 1;
    }
    if (count > 0) {
      await batch.commit();
      marked += count;
    }
  }
  if (medicineIds.size > 0) {
    const { syncOpenOrderPurchaseAvailabilitySafe } = await import('./orderPurchaseAvailability');
    await syncOpenOrderPurchaseAvailabilitySafe(medicineIds);
  }
  return marked;
}

export const updateOrderStatus = async (
  orderId: string, 
  status: OrderStatus, 
  updatedBy: string, 
  note?: string
) => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  const currentTimeline = orderDoc.data()?.timeline || [];
  
  const medicines = Array.isArray(orderDoc.data()?.medicines) ? orderDoc.data()!.medicines : [];
  await updateDoc(orderRef, { 
    status,
    ...(status === 'Picked up'
      ? {
          medicines: medicines.map((line: Record<string, unknown>) =>
            line.purchaseAvailability === 'found'
              ? line
              : {
                  ...line,
                  purchaseAvailability: 'pending',
                  purchaseAvailabilityUpdatedAt: new Date().toISOString(),
                }
          ),
        }
      : {}),
    timeline: [...currentTimeline, createTimelineEvent(status, updatedBy, note)]
  });
  if (status === 'Picked up') {
    const medicineIds = medicines
      .map((line: Record<string, unknown>) => String(line?.medicineId || '').trim())
      .filter(Boolean);
    if (medicineIds.length > 0) {
      const { syncOpenOrderPurchaseAvailabilitySafe } = await import('./orderPurchaseAvailability');
      await syncOpenOrderPurchaseAvailabilitySafe(medicineIds);
    }
  }
};

export const cancelOrder = async (
  orderId: string,
  cancelledBy: string,
  reason: string
): Promise<{ stockRestoreErrors: string[] }> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  
  if (!orderDoc.exists()) {
    throw new Error('Order not found');
  }
  
  const orderData = orderDoc.data();
  const currentTimeline = orderData?.timeline || [];
  const currentStatus = orderData?.status;

  if (isCancelledOrderStatus(currentStatus)) {
    throw new Error('Order is already cancelled');
  }

  let stockRestoreErrors: string[] = [];
  // Pending never deducted inventory; mark restored so repair UI does not double-add.
  let stockRestoredOnCancel = isAwaitingFulfillmentStatus(currentStatus);
  
  // If order has been fulfilled (stock deducted), restore inventory batches
  if (currentStatus && !isAwaitingFulfillmentStatus(currentStatus) && !isCancelledOrderStatus(currentStatus) && orderData.medicines) {
    console.log(`Order ${orderId} has status ${currentStatus}, restoring stock from batches...`);
    const deltas = resolveOrderInventoryDeltas(orderData);
    stockRestoreErrors = await restoreStockForOrderMedicines(orderData.medicines, { deltas });
    stockRestoredOnCancel = stockRestoreErrors.length === 0;
    if (stockRestoreErrors.length > 0) {
      console.warn('Some stock restorations failed during cancel:', stockRestoreErrors);
    } else {
      console.log(`✓ All stock restored for order ${orderId}`);
    }
  }
  
  await updateDoc(orderRef, {
    status: 'Cancelled',
    cancelReason: reason,
    cancelledAt: serverTimestamp(),
    stockRestoredOnCancel,
    timeline: [...currentTimeline, createTimelineEvent('Cancelled', cancelledBy, reason)]
  });

  return { stockRestoreErrors };
};

function normalizeProductName(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Physical ordered qty on a Pending line (paid + free if present). */
function pendingLinePhysicalQty(line: OrderMedicine): number {
  const paid = Number(line.quantity);
  const free = Number(line.freeQuantity);
  const paidN = Number.isFinite(paid) ? paid : 0;
  const freeN = Number.isFinite(free) ? free : 0;
  const original = Number(line.originalQuantity);
  if (Number.isFinite(original) && original > paidN + freeN) {
    return Math.max(0, original);
  }
  return Math.max(0, paidN + freeN);
}

function isProductDemandLine(line: OrderMedicine): boolean {
  return (
    line.lineType === 'product_demand' ||
    Boolean(String(line.productDemandId || '').trim()) ||
    !String(line.medicineId || '').trim()
  );
}

/**
 * Merge key for Pending lines:
 * - product demands → name + manufacturer + unit
 * - catalog medicines → medicineId (preferred) or normalized name
 * Same display name also aliases together so differing medicineIds still combine.
 */
function pendingLineMergeKey(line: OrderMedicine): string {
  if (isProductDemandLine(line)) {
    const name = normalizeProductName(String(line.name || ''));
    const mfr = normalizeProductName(String(line.manufacturerName || ''));
    const unit = normalizeProductName(String(line.requestedUnit || ''));
    return `demand:${name}|${mfr}|${unit}`;
  }
  const medId = String(line.medicineId || '').trim().toLowerCase();
  if (medId) return `med:${medId}`;
  return `name:${normalizeProductName(String(line.name || ''))}`;
}

function combinePendingOrderLines(lines: OrderMedicine[]): {
  medicines: OrderMedicine[];
  orphanDemandIds: string[];
} {
  const byKey = new Map<string, OrderMedicine>();
  const catalogNameToKey = new Map<string, string>();
  const orphanDemandIds: string[] = [];

  for (const raw of lines) {
    const qty = pendingLinePhysicalQty(raw);
    if (qty <= 0 && !isProductDemandLine(raw)) continue;

    const cleaned: OrderMedicine = {
      ...raw,
      medicineId: String(raw.medicineId || '').trim(),
      name: String(raw.name || '').trim(),
      quantity: qty,
    };
    delete cleaned.batchAllocations;
    delete cleaned.batchNumber;
    delete cleaned.expiryDate;
    delete cleaned.freeQuantity;
    delete cleaned.originalQuantity;

    let key = pendingLineMergeKey(cleaned);
    if (!isProductDemandLine(cleaned)) {
      const nameKey = normalizeProductName(cleaned.name);
      if (nameKey) {
        const aliased = catalogNameToKey.get(nameKey);
        if (aliased) {
          key = aliased;
        } else {
          catalogNameToKey.set(nameKey, key);
        }
      }
    }

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, cleaned);
      continue;
    }

    existing.quantity = (Number(existing.quantity) || 0) + qty;
    // Prefer keeping a real medicineId when aliasing by name.
    if (!String(existing.medicineId || '').trim() && cleaned.medicineId) {
      existing.medicineId = cleaned.medicineId;
    }
    if (
      cleaned.productDemandId &&
      existing.productDemandId &&
      cleaned.productDemandId !== existing.productDemandId
    ) {
      orphanDemandIds.push(cleaned.productDemandId);
    } else if (cleaned.productDemandId && !existing.productDemandId) {
      existing.productDemandId = cleaned.productDemandId;
      existing.lineType = 'product_demand';
    }
  }

  const medicines = Array.from(byKey.values()).map(
    (line) =>
      stripUndefinedDeep({
        ...line,
        quantity: Math.max(0, Number(line.quantity) || 0),
      }) as OrderMedicine
  );

  return { medicines, orphanDemandIds };
}

export type MergePendingOrdersResult = {
  targetOrderId: string;
  cancelledOrderIds: string[];
  lineCount: number;
  retailerId: string;
};

/**
 * Manual merge: combine selected Pending and Picked up orders for one retailer into the latest
 * (or explicit target). Same catalog/demand item → summed quantity. Sources cancelled.
 * The surviving order keeps its own status.
 */
export const mergePendingOrders = async (args: {
  orderIds: string[];
  mergedBy: string;
  /** Defaults to the latest by orderDate among the set. */
  targetOrderId?: string;
}): Promise<MergePendingOrdersResult> => {
  const uniqueIds = [...new Set(args.orderIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length < 2) {
    throw new Error('Select at least two Pending or Picked up orders to merge');
  }

  const loaded: Order[] = [];
  for (const id of uniqueIds) {
    const order = await getOrderById(id);
    if (!order) throw new Error(`Order not found: ${id}`);
    loaded.push(order);
  }

  for (const o of loaded) {
    if (!isAwaitingFulfillmentStatus(o.status)) {
      throw new Error(`Only Pending or Picked up orders can be merged (found ${o.status} on ${o.id})`);
    }
  }

  const retailerId = String(loaded[0].retailerId || '').trim();
  if (!retailerId || loaded.some((o) => String(o.retailerId || '').trim() !== retailerId)) {
    throw new Error('All selected orders must belong to the same retailer');
  }

  const byDateAsc = [...loaded].sort((a, b) => {
    const ta = a.orderDate instanceof Date ? a.orderDate.getTime() : new Date(a.orderDate).getTime();
    const tb = b.orderDate instanceof Date ? b.orderDate.getTime() : new Date(b.orderDate).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });

  const targetId = (args.targetOrderId || '').trim() || byDateAsc[byDateAsc.length - 1].id;
  const target = loaded.find((o) => o.id === targetId);
  if (!target) throw new Error('Target order is not in the selected set');

  const sources = loaded.filter((o) => o.id !== targetId);
  const orderedForLines = [target, ...sources];
  const allLines = orderedForLines.flatMap((o) => o.medicines || []);
  const { medicines, orphanDemandIds } = combinePendingOrderLines(allLines);

  const subTotal = medicines.reduce((sum, line) => {
    if (line.lineType === 'product_demand') return sum;
    return sum + (Number(line.price) || 0) * (Number(line.quantity) || 0);
  }, 0);

  const sourceIdsLabel = sources.map((o) => o.id).join(', ');
  const mergeNote = `Merged orders ${sourceIdsLabel} into this order (same items combined)`;

  const targetRef = doc(db, 'orders', targetId);
  const targetTimeline = Array.isArray(target.timeline) ? [...target.timeline] : [];
  targetTimeline.push(createTimelineEvent(target.status, args.mergedBy, mergeNote));

  const sourceIds = sources.map((o) => o.id);
  const priorMergedFrom = Array.isArray(target.mergedFromOrderIds)
    ? target.mergedFromOrderIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const mergedFromOrderIds = [...new Set([...priorMergedFrom, ...sourceIds])];

  const batch = writeBatch(db);
  batch.update(targetRef, {
    medicines: medicines.map((m) => stripUndefinedDeep({ ...m })),
    subTotal,
    totalAmount: subTotal,
    taxAmount: Number(target.taxAmount) || 0,
    totalDiscount: 0,
    dueAmount: Math.max(0, subTotal - (Number(target.paidAmount) || 0)),
    fulfillmentDraft: deleteField(),
    timeline: targetTimeline,
    mergedFromOrderIds,
  });

  for (const source of sources) {
    const sourceRef = doc(db, 'orders', source.id);
    const sourceTimeline = Array.isArray(source.timeline) ? [...source.timeline] : [];
    const cancelReason = `Merged into order ${targetId}`;
    sourceTimeline.push(createTimelineEvent('Cancelled-Merged', args.mergedBy, cancelReason));
    batch.update(sourceRef, {
      status: 'Cancelled-Merged',
      cancelReason,
      cancelledAt: serverTimestamp(),
      stockRestoredOnCancel: true,
      fulfillmentDraft: deleteField(),
      timeline: sourceTimeline,
      // Keep Cancelled + audit for admin; retailer list/detail should hide these.
      hiddenFromRetailer: true,
      mergedIntoOrderId: targetId,
    });
  }

  const keptDemandIds = new Set(
    medicines.map((m) => String(m.productDemandId || '').trim()).filter(Boolean)
  );

  for (const line of medicines) {
    const demandId = String(line.productDemandId || '').trim();
    if (!demandId) continue;
    const demandRef = doc(db, 'product_demands', demandId);
    batch.update(demandRef, {
      orderId: targetId,
      requestedQuantity: Math.max(1, Math.floor(Number(line.quantity) || 1)),
      updatedAt: serverTimestamp(),
    });
  }

  for (const demandId of orphanDemandIds) {
    if (keptDemandIds.has(demandId)) continue;
    const demandRef = doc(db, 'product_demands', demandId);
    batch.update(demandRef, {
      status: 'cancelled',
      cancelReason: `Merged into order ${targetId}`,
      orderId: targetId,
      updatedAt: serverTimestamp(),
    });
  }

  // Demands on source orders that were not on any kept line
  for (const source of sources) {
    for (const line of source.medicines || []) {
      const demandId = String(line.productDemandId || '').trim();
      if (!demandId || keptDemandIds.has(demandId) || orphanDemandIds.includes(demandId)) continue;
      const demandRef = doc(db, 'product_demands', demandId);
      batch.update(demandRef, {
        orderId: targetId,
        updatedAt: serverTimestamp(),
      });
    }
  }

  await batch.commit();

  return {
    targetOrderId: targetId,
    cancelledOrderIds: sources.map((o) => o.id),
    lineCount: medicines.length,
    retailerId,
  };
};

export type MergePendingOrdersByRetailerResult = {
  retailersMerged: number;
  ordersCombined: number;
  retailersLeftSingle: number;
  pendingBeforeCutoff: number;
  failures: string[];
};

/**
 * Combine every Pending and Picked up order placed before cutoff, one merged order per retailer.
 * A retailer with a single such order is left unchanged.
 */
export const mergePendingOrdersBefore = async (
  cutoffMs: number,
  mergedBy: string
): Promise<MergePendingOrdersByRetailerResult> => {
  const ordersCol = collection(db, 'orders');
  const cutoff = Timestamp.fromMillis(cutoffMs);
  const snapshots = await Promise.all(
    (['Pending', 'Picked up'] as const).map((status) =>
      getDocs(query(ordersCol, where('status', '==', status), where('orderDate', '<', cutoff)))
    )
  );
  const docs = snapshots.flatMap((snapshot) => snapshot.docs);

  const byRetailer = new Map<string, string[]>();
  for (const docSnap of docs) {
    const retailerId = String(docSnap.data().retailerId || '').trim();
    if (!retailerId) continue;
    const ids = byRetailer.get(retailerId) || [];
    ids.push(docSnap.id);
    byRetailer.set(retailerId, ids);
  }

  let retailersMerged = 0;
  let ordersCombined = 0;
  let retailersLeftSingle = 0;
  const failures: string[] = [];

  for (const [, orderIds] of byRetailer) {
    if (orderIds.length < 2) {
      retailersLeftSingle += 1;
      continue;
    }
    try {
      const result = await mergePendingOrders({ orderIds, mergedBy });
      retailersMerged += 1;
      ordersCombined += result.cancelledOrderIds.length + 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
    }
  }

  return {
    retailersMerged,
    ordersCombined,
    retailersLeftSingle,
    pendingBeforeCutoff: docs.length,
    failures,
  };
};

/**
 * Repair path: restore inventory for a cancelled order that never got stock back
 * (e.g. cancelled from retailer app while in Order Fulfillment).
 */
export const restoreStockForCancelledOrder = async (
  orderId: string
): Promise<{ stockRestoreErrors: string[] }> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);

  if (!orderDoc.exists()) {
    throw new Error('Order not found');
  }

  const data = orderDoc.data();
  if (!isCancelledOrderStatus(data?.status)) {
    throw new Error('Order is not cancelled');
  }
  if (data?.stockRestoredOnCancel === true) {
    throw new Error('Stock was already restored for this cancelled order');
  }

  const deltas = resolveOrderInventoryDeltas(data);
  const stockRestoreErrors = await applyInventoryRestores(deltas);
  if (stockRestoreErrors.length === 0) {
    await updateDoc(orderRef, { stockRestoredOnCancel: true });
  }
  return { stockRestoreErrors };
};

export type FulfillOrderOptions = {
  /**
   * Prefer the Order Details React Query cache so fulfill does not re-download
   * the full purchaseInvoices collection (often multi-second).
   */
  purchaseInvoices?: PurchaseInvoice[];
  /** Apply retailer wallet (credit notes) against this invoice total. */
  applyWallet?: boolean;
  /** Second selling firm. Omit or Sumukh to keep the current invoice series and GSTIN. */
  sellingFirmId?: string | null;
};

export const fulfillOrder = async (
  orderId: string,
  fulfilledBy: string,
  fulfillmentData: {
    medicines: any[];
    taxAmount: number;
    taxPercentage: number;
    subTotal: number;
    totalDiscount?: number;
    totalAmount: number;
    trayNumber?: string;
    processedBy?: string;
  },
  options?: FulfillOrderOptions
): Promise<{ walletApplied: number }> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  const currentTimeline = orderDoc.data()?.timeline || [];

  const order = orderDoc.data() as Order;
  const orderDate =
    order.orderDate instanceof Date
      ? order.orderDate
      : (order.orderDate as { toDate?: () => Date })?.toDate?.() || new Date();
  await assertDocumentDateWritable(orderDate);

  // Dedupe medicine reads within this fulfill call.
  const medicineFetchCache = new Map<string, Medicine | null>();
  const getMedicineCached = async (medicineId: string): Promise<Medicine | null> => {
    if (medicineFetchCache.has(medicineId)) {
      return medicineFetchCache.get(medicineId) ?? null;
    }
    const fetched = await getMedicineById(medicineId);
    medicineFetchCache.set(medicineId, fetched);
    return fetched;
  };

  // Aggregate stock deductions per medicine (one read/write each), run in parallel with
  // invoice-number generation and optional PI fetch.
  const stockByMedicine = new Map<
    string,
    { label: string; batches: Map<string, { batchNumber: string; quantity: number }> }
  >();
  const addDeduction = (
    medicineId: string,
    label: string,
    batchNumber: string,
    quantity: number
  ) => {
    if (!medicineId || !batchNumber || quantity <= 0) return;
    const batchKeyNorm = String(batchNumber).trim().toLowerCase();
    let entry = stockByMedicine.get(medicineId);
    if (!entry) {
      entry = { label, batches: new Map() };
      stockByMedicine.set(medicineId, entry);
    }
    const prev = entry.batches.get(batchKeyNorm);
    if (prev) {
      prev.quantity += quantity;
    } else {
      entry.batches.set(batchKeyNorm, {
        batchNumber: String(batchNumber).trim(),
        quantity,
      });
    }
  };

  for (const item of fulfillmentData.medicines) {
    const isUnresolvedDemand =
      item.lineType === 'product_demand' &&
      item.productDemandId &&
      (!item.medicineId || String(item.medicineId).trim() === '');
    if (isUnresolvedDemand) continue;

    const workItem =
      item.lineType === 'product_demand' && item.medicineId
        ? { ...item, lineType: 'medicine' as const }
        : item;
    if (!workItem.medicineId || !workItem.quantity) continue;
    const label = String(workItem.name || workItem.medicineId);

    if (workItem.batchAllocations && workItem.batchAllocations.length > 0) {
      for (const allocation of workItem.batchAllocations) {
        const deductQty = physicalQtyFromAllocation(allocation);
        if (allocation.batchNumber && deductQty > 0) {
          addDeduction(workItem.medicineId, label, allocation.batchNumber, deductQty);
        }
      }
    } else if (workItem.batchNumber) {
      addDeduction(workItem.medicineId, label, workItem.batchNumber, workItem.quantity);
    }
  }

  const stockUpdateErrors: string[] = [];
  // Load the wallet module before any stock write. A missing chunk must not
  // zero batches and then leave the order unfulfilled.
  const walletModule = options?.applyWallet ? await import('./applyOrderWallet') : null;
  const deductedDeltas: OrderInventoryDelta[] = [];
  let walletPosted = false;
  let walletApplications: PaymentRequestCreditApplication[] = [];

  const reduceAllStock = async () => {
    await Promise.all(
      [...stockByMedicine.entries()].map(async ([medicineId, { label, batches }]) => {
        try {
          const updatedBatches = await reduceStockBatchesFromMedicine(medicineId, [
            ...batches.values(),
          ]);
          // Seed cache so line expansion does not re-fetch the same medicine.
          const existing = medicineFetchCache.get(medicineId);
          if (existing) {
            medicineFetchCache.set(medicineId, { ...existing, stockBatches: updatedBatches });
          } else {
            medicineFetchCache.set(medicineId, {
              id: medicineId,
              stockBatches: updatedBatches,
            } as Medicine);
          }
          for (const batch of batches.values()) {
            deductedDeltas.push({
              medicineId,
              medicineName: label,
              batchNumber: batch.batchNumber,
              quantity: batch.quantity,
            });
          }
          console.log(`✓ Stock reduced for medicine ${medicineId} (${batches.size} batch(es))`);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          const errorMsg = `Failed to reduce stock for ${label}: ${msg}`;
          console.error(errorMsg, error);
          stockUpdateErrors.push(errorMsg);
        }
      })
    );
  };

  const resolveInvoiceNumber = async (): Promise<string | undefined> => {
    let invoiceNumber = order.invoiceNumber;
    if (invoiceNumber) return invoiceNumber;
    try {
      invoiceNumber = await generateOrderInvoiceNumber(sellingNumberPrefix(options?.sellingFirmId, 'sales'));
      console.log(`Generated invoice number for order ${orderId}: ${invoiceNumber}`);
      return invoiceNumber;
    } catch (error) {
      console.error('Failed to generate invoice number:', error);
      return undefined;
    }
  };

  const resolvePurchaseLookup = async () => {
    try {
      const invoices =
        options?.purchaseInvoices && options.purchaseInvoices.length > 0
          ? options.purchaseInvoices
          : await getAllPurchaseInvoices();
      return buildPurchaseBatchDiscountLookup(invoices);
    } catch (error) {
      console.warn('Failed to load purchase invoices for fulfill discount resolution:', error);
      return buildPurchaseBatchDiscountLookup([]);
    }
  };

  try {
  const [, invoiceNumber, purchaseDiscountLookup] = await Promise.all([
    reduceAllStock(),
    resolveInvoiceNumber(),
    resolvePurchaseLookup(),
    getOrderTradeDiscountSettings().catch(() => undefined),
  ]);

  if (stockUpdateErrors.length > 0) {
    console.warn('Some stock updates failed:', stockUpdateErrors);
  }

  // Expand medicines with multiple batchAllocations into separate line items
  // This ensures each batch gets its own line item in the invoice
  const expandedMedicines: any[] = [];


  const toNum = (value: unknown): number => {
    if (value === undefined || value === null || value === '') return 0;
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(n) ? n : 0;
  };

  const resolveLineDiscount = (
    line: any,
    allocation:
      | { batchNumber?: string; discountPercentage?: unknown; mrp?: number; gstRate?: number }
      | undefined,
    batch?: { mrp?: number; purchasePrice?: number; discountPercentage?: number; standardDiscount?: number }
  ): number => {
    const batchNumber = allocation?.batchNumber ?? line.batchNumber;
    const gstRate = toNum(allocation?.gstRate) || toNum(line.gstRate) || 5;
    return resolveOrderLineDisplayDiscountPct({
      itemDiscount: line.discountPercentage,
      allocationDiscount: allocation?.discountPercentage,
      medicineId: line.medicineId,
      batchNumber,
      purchaseLookup: purchaseDiscountLookup,
      batch: {
        batchNumber,
        mrp: toNum(allocation?.mrp) || toNum(batch?.mrp) || toNum(line.mrp),
        purchasePrice: batch?.purchasePrice,
        discountPercentage: batch?.discountPercentage,
        standardDiscount: batch?.standardDiscount,
      },
      gstRate,
      discountManuallySet: line.discountManuallySet === true,
    });
  };
  
  for (const item of fulfillmentData.medicines) {
    const isUnresolvedDemand =
      item.lineType === 'product_demand' &&
      item.productDemandId &&
      (!item.medicineId || String(item.medicineId).trim() === '');
    if (isUnresolvedDemand) {
      expandedMedicines.push({
        medicineId: item.medicineId || '',
        name: item.name,
        price: 0,
        quantity: item.quantity || 0,
        lineType: 'product_demand',
        manufacturerName: item.manufacturerName,
        requestedUnit: item.requestedUnit,
        notes: item.notes,
        productDemandId: item.productDemandId,
        freeQuantity: 0,
      });
      continue;
    }

    const workItem =
      item.lineType === 'product_demand' && item.medicineId
        ? { ...item, lineType: 'medicine' as const }
        : item;
    let medicineDataForScheme: Medicine | null = null;
    if (workItem.medicineId) {
      try {
        medicineDataForScheme = await getMedicineCached(workItem.medicineId);
      } catch (error) {
        console.warn(`Failed to fetch medicine ${workItem.medicineId} for scheme alignment:`, error);
      }
    }
    const schemeAligned = recomputeFulfillmentLineScheme(
      { ...workItem } as Record<string, unknown>,
      medicineDataForScheme ?? undefined
    ) as typeof workItem;
    const line = { ...workItem, ...schemeAligned };
    const lineHsn = String(medicineDataForScheme?.code || line.hsn || '').trim();
    // If line has multiple batch allocations, create separate line item for each batch
    if (line.batchAllocations && line.batchAllocations.length > 1) {
      const medicineData = medicineDataForScheme;
      
      for (const allocation of line.batchAllocations) {
        const batch = medicineData?.stockBatches?.find(
          (b) => b.batchNumber === allocation.batchNumber
        );
        const finalDiscountPct = resolveLineDiscount(line, allocation, batch);

        const purchasePrice = allocation.purchasePrice || 0;

        // Create a clean medicine item for this batch (no undefined values)
        const { paid: allocPaid, free: allocFree } = paidFreeFromAllocation(allocation);
        const batchItem: any = {
          medicineId: line.medicineId,
          name: line.name,
          price: purchasePrice > 0 ? purchasePrice : line.price || 0,
          quantity: allocPaid,
          freeQuantity: allocFree,
          batchNumber: allocation.batchNumber,
          gstRate: allocation.gstRate || line.gstRate || 5,
          ...(lineHsn ? { hsn: lineHsn } : {}),
          batchAllocations: [
            {
              batchNumber: allocation.batchNumber,
              quantity: allocPaid,
              allocationFreeQty: allocFree,
              ...(allocation.expiryDate ? { expiryDate: allocation.expiryDate } : {}),
              ...(allocation.mrp !== undefined && allocation.mrp !== null
                ? { mrp: allocation.mrp }
                : {}),
              ...(allocation.purchasePrice !== undefined && allocation.purchasePrice !== null
                ? { purchasePrice: allocation.purchasePrice }
                : {}),
              ...(allocation.gstRate !== undefined && allocation.gstRate !== null
                ? { gstRate: allocation.gstRate }
                : {}),
              ...(line.orderSchemeApplied !== false && allocation.schemePaidQty
                ? { schemePaidQty: allocation.schemePaidQty }
                : {}),
              ...(line.orderSchemeApplied !== false && allocation.schemeFreeQty
                ? { schemeFreeQty: allocation.schemeFreeQty }
                : {}),
              ...(allocation.nonReturnable === true || batch?.nonReturnable === true
                ? { nonReturnable: true }
                : {}),
              ...(allocation.nrxDrug === true || batch?.nrxDrug === true ? { nrxDrug: true } : {}),
              discountPercentage: finalDiscountPct,
            },
          ],
        };
        
        // ALWAYS include discountPercentage if it exists (even if 0, but preserve actual value)
        if (finalDiscountPct !== undefined && !isNaN(finalDiscountPct)) {
          batchItem.discountPercentage = finalDiscountPct;
          console.log(`[fulfillOrder] Setting discountPercentage: ${finalDiscountPct}% for batch ${allocation.batchNumber} in expanded medicine`);
        }
        
        // Add optional fields only if they exist and are not undefined
        if (allocation.expiryDate) {
          batchItem.expiryDate = allocation.expiryDate;
        } else if (line.batchExpiryDate) {
          batchItem.expiryDate = line.batchExpiryDate;
        } else if (line.expiryDate) {
          batchItem.expiryDate = line.expiryDate;
        }
        
        if (allocation.mrp !== undefined && allocation.mrp !== null) {
          batchItem.mrp = allocation.mrp;
        }
        const invBatchForNr = medicineData?.stockBatches?.find(
          (b) => b.batchNumber === allocation.batchNumber
        );
        if (allocation.nonReturnable === true || invBatchForNr?.nonReturnable === true) {
          batchItem.nonReturnable = true;
        }
        if (allocation.nrxDrug === true || invBatchForNr?.nrxDrug === true) {
          batchItem.nrxDrug = true;
        }
        if (line.productDemandId) {
          batchItem.productDemandId = line.productDemandId;
          batchItem.lineType = 'medicine';
        }
        if ((line as { discountManuallySet?: boolean }).discountManuallySet === true) {
          batchItem.discountManuallySet = true;
        }
        if (line.notes?.trim()) {
          batchItem.notes = line.notes.trim();
        }
        if ((line as { appliedOfferId?: string }).appliedOfferId) {
          batchItem.appliedOfferId = (line as { appliedOfferId?: string }).appliedOfferId;
          batchItem.appliedOfferTitle = (line as { appliedOfferTitle?: string }).appliedOfferTitle;
          batchItem.nonReturnable = true;
        }
        if ((line as { nonReturnable?: boolean }).nonReturnable === true) {
          batchItem.nonReturnable = true;
        }
        applyOrderSchemeFieldsToTarget(line, batchItem);

        // Final cleanup: Remove any undefined or null values
        Object.keys(batchItem).forEach(key => {
          if (batchItem[key] === undefined || batchItem[key] === null) {
            // Keep 0 values and empty strings, only remove undefined/null
            if (batchItem[key] !== 0 && batchItem[key] !== '') {
              delete batchItem[key];
            }
          }
        });
        
        expandedMedicines.push(batchItem);
      }
    } 
    // Single batch or no batch allocations - use as is but clean undefined values
    else {
      const cleanItem: any = {
        medicineId: line.medicineId,
        name: line.name,
        price: line.price || 0,
        quantity: line.quantity || 0,
        freeQuantity: line.freeQuantity || 0,
        ...(lineHsn ? { hsn: lineHsn } : {}),
      };
      
      // Add expiryDate only if it exists
      if (line.batchExpiryDate) {
        cleanItem.expiryDate = line.batchExpiryDate;
      } else if (line.expiryDate) {
        cleanItem.expiryDate = line.expiryDate;
      }
      
      // Add optional fields only if they exist and are not undefined
      if (line.batchNumber) cleanItem.batchNumber = line.batchNumber;
      if (Array.isArray(line.batchAllocations) && line.batchAllocations.length >= 1) {
        const allocation = line.batchAllocations[0];
        let invBatch:
          | { purchasePrice?: number; discountPercentage?: number; nonReturnable?: boolean; nrxDrug?: boolean }
          | undefined;
        if (medicineDataForScheme) {
          invBatch = medicineDataForScheme.stockBatches?.find(
            (b) => b.batchNumber === allocation.batchNumber
          );
          if (invBatch?.nonReturnable === true) {
            cleanItem.nonReturnable = true;
          }
          if (invBatch?.nrxDrug === true) {
            cleanItem.nrxDrug = true;
          }
        }

        const finalDiscountPct = resolveLineDiscount(line, allocation, invBatch);

        const purchasePrice = allocation.purchasePrice || line.price || 0;

        cleanItem.price = purchasePrice > 0 ? purchasePrice : cleanItem.price;
        cleanItem.batchNumber = allocation.batchNumber;
        if (allocation.expiryDate) {
          cleanItem.expiryDate = allocation.expiryDate;
        } else if (line.expiryDate) {
          cleanItem.expiryDate = line.expiryDate;
        }
        if (allocation.mrp !== undefined && allocation.mrp !== null) cleanItem.mrp = allocation.mrp;
        if (allocation.gstRate !== undefined && allocation.gstRate !== null) cleanItem.gstRate = allocation.gstRate;
        const { paid: ap, free: af } = paidFreeFromAllocation(allocation);
        cleanItem.quantity = ap;
        cleanItem.freeQuantity = af;
        cleanItem.batchAllocations = [
          {
            batchNumber: allocation.batchNumber,
            quantity: ap,
            allocationFreeQty: af,
            ...(allocation.expiryDate ? { expiryDate: allocation.expiryDate } : {}),
            ...(allocation.mrp !== undefined && allocation.mrp !== null ? { mrp: allocation.mrp } : {}),
            ...(allocation.purchasePrice !== undefined && allocation.purchasePrice !== null
              ? { purchasePrice: allocation.purchasePrice }
              : {}),
            ...(allocation.gstRate !== undefined && allocation.gstRate !== null
              ? { gstRate: allocation.gstRate }
              : {}),
            ...(line.orderSchemeApplied !== false && allocation.schemePaidQty
              ? { schemePaidQty: allocation.schemePaidQty }
              : {}),
            ...(line.orderSchemeApplied !== false && allocation.schemeFreeQty
              ? { schemeFreeQty: allocation.schemeFreeQty }
              : {}),
            ...(allocation.nonReturnable === true || invBatch?.nonReturnable === true
              ? { nonReturnable: true }
              : {}),
            ...(allocation.nrxDrug === true || invBatch?.nrxDrug === true ? { nrxDrug: true } : {}),
            discountPercentage: finalDiscountPct,
          },
        ];
        if (allocation.nonReturnable === true) {
          cleanItem.nonReturnable = true;
        }
        if (allocation.nrxDrug === true) {
          cleanItem.nrxDrug = true;
        }
        if (line.nrxDrug === true) {
          cleanItem.nrxDrug = true;
        }
        // ALWAYS include discountPercentage (even if 0) - it's important to preserve this value
        cleanItem.discountPercentage = finalDiscountPct;
        if ((line as { discountManuallySet?: boolean }).discountManuallySet === true) {
          cleanItem.discountManuallySet = true;
        }
      } else {
        if (line.mrp !== undefined && line.mrp !== null) cleanItem.mrp = line.mrp;
        if (line.gstRate !== undefined && line.gstRate !== null) cleanItem.gstRate = line.gstRate;
        if (line.batchNumber && line.medicineId) {
          try {
            const medicineData = await getMedicineCached(line.medicineId);
            const invBatch = medicineData?.stockBatches?.find(
              (b) => b.batchNumber === line.batchNumber
            );
            if (invBatch?.nonReturnable === true) {
              cleanItem.nonReturnable = true;
            }
            if (invBatch?.nrxDrug === true) {
              cleanItem.nrxDrug = true;
            }
            cleanItem.discountPercentage = resolveLineDiscount(line, undefined, invBatch);
          } catch (error) {
            console.warn(
              `Failed to fetch medicine ${line.medicineId} for batch metadata:`,
              error
            );
          }
        } else if (line.discountManuallySet === true && line.discountPercentage !== undefined) {
          const discountPct =
            typeof line.discountPercentage === 'number'
              ? line.discountPercentage
              : parseFloat(String(line.discountPercentage));
          if (!isNaN(discountPct)) {
            cleanItem.discountPercentage = discountPct;
          }
        }
      }

      if (line.productDemandId) {
        cleanItem.productDemandId = line.productDemandId;
        cleanItem.lineType = 'medicine';
      }
      if (line.notes?.trim()) {
        cleanItem.notes = line.notes.trim();
      }
      if ((line as { appliedOfferId?: string }).appliedOfferId) {
        cleanItem.appliedOfferId = (line as { appliedOfferId?: string }).appliedOfferId;
        cleanItem.appliedOfferTitle = (line as { appliedOfferTitle?: string }).appliedOfferTitle;
        cleanItem.nonReturnable = true;
      }
      if ((line as { nonReturnable?: boolean }).nonReturnable === true) {
        cleanItem.nonReturnable = true;
      }
      applyOrderSchemeFieldsToTarget(line, cleanItem);
      
      // Final cleanup: Remove any undefined or null values that might have been missed
      Object.keys(cleanItem).forEach(key => {
        if (cleanItem[key] === undefined || cleanItem[key] === null) {
          // Keep 0 values and empty strings, only remove undefined/null
          if (cleanItem[key] !== 0 && cleanItem[key] !== '') {
            delete cleanItem[key];
          }
        }
      });
      
      expandedMedicines.push(cleanItem);
    }
  }
  
  // Clean fulfillmentData to remove undefined values
  const cleanFulfillmentData: any = {
    taxAmount: fulfillmentData.taxAmount || 0,
    taxPercentage: fulfillmentData.taxPercentage || 5,
    subTotal: fulfillmentData.subTotal || 0,
    totalDiscount: fulfillmentData.totalDiscount || 0,
    totalAmount: fulfillmentData.totalAmount || 0,
  };
  
  // Convert Date objects to Timestamps and ensure all fields are properly set
  const processedMedicines = expandedMedicines.map(m => {
    const processed: any = { ...m };
    
    // Convert expiryDate to Timestamp if it's a Date object
    if (processed.expiryDate instanceof Date) {
      processed.expiryDate = Timestamp.fromDate(processed.expiryDate);
    } else if (processed.expiryDate && typeof processed.expiryDate.toDate === 'function') {
      // Already a Timestamp, keep as is
      processed.expiryDate = processed.expiryDate;
    }
    
    // Ensure discountPercentage is preserved (even if 0, but not undefined/null)
    if (processed.discountPercentage === undefined || processed.discountPercentage === null) {
      // Don't include undefined/null discountPercentage
      delete processed.discountPercentage;
    }
    
    // Remove any undefined or null values
    Object.keys(processed).forEach(key => {
      if (processed[key] === undefined || processed[key] === null) {
        // Keep 0 values and empty strings, only remove undefined/null
        if (processed[key] !== 0 && processed[key] !== '') {
          delete processed[key];
        }
      }
    });
    
    return processed;
  });
  
  const updateData: any = {
    ...cleanFulfillmentData,
    medicines: processedMedicines, // Use processed medicines array with proper Timestamps
    status: 'Order Fulfillment',
    fulfillmentDraft: deleteField(),
    stockRestoredOnUnfulfill: deleteField(),
    inventoryDeductions: [...stockByMedicine.entries()].flatMap(([medicineId, { label, batches }]) =>
      [...batches.values()].map((b) => ({
        medicineId,
        medicineName: label,
        batchNumber: b.batchNumber,
        quantity: b.quantity,
      }))
    ),
    timeline: [...currentTimeline, createTimelineEvent('Order Fulfillment', fulfilledBy, 'Order items verified and tax added')]
  };

  const invoiceTotal = Number(cleanFulfillmentData.totalAmount) || 0;
  const existingPaid = Number(orderDoc.data()?.paidAmount) || 0;
  const existingCredit = Number(orderDoc.data()?.creditApplied) || 0;

  let walletApplied = 0;
  if (walletModule && invoiceTotal > 0.01) {
    const remainingDue = Math.max(0, roundMoney2(invoiceTotal - existingPaid));
    const wallet = await walletModule.applyRetailerWalletTowardAmount(order.retailerId, remainingDue);
    walletApplied = wallet.applied;
    walletApplications = wallet.applications;
    if (walletApplied > 0.01) {
      try {
        await walletModule.postWalletPaymentOnOrder({
          orderId,
          amount: walletApplied,
          applications: wallet.applications,
          note: 'Wallet applied at invoice fulfill',
        });
        walletPosted = true;
      } catch (error) {
        await walletModule.rollbackWalletApplications(wallet.applications);
        walletApplications = [];
        throw error;
      }
      updateData.walletCreditApplications = wallet.applications;
      updateData.creditApplied = roundMoney2(existingCredit + walletApplied);
      updateData.creditAppliedAt = 'dispatch';
      updateData.creditAppliedDate = Timestamp.now();
    }
  }

  const nextPaid = roundMoney2(existingPaid + walletApplied);
  const nextDue = Math.max(0, roundMoney2(invoiceTotal - nextPaid));
  updateData.paidAmount = nextPaid;
  updateData.dueAmount = nextDue;
  updateData.paymentStatus =
    nextDue <= 0.01 ? 'Paid' : nextPaid > 0.01 ? 'Partial' : 'Unpaid';
  if (walletApplied > 0.01 && nextPaid <= walletApplied + 0.01) {
    updateData.paymentMethod = 'Wallet';
  }
  
  // Add invoice number if generated
  if (invoiceNumber) {
    updateData.invoiceNumber = invoiceNumber;
  }
  if (isAlternateSellingFirm(options?.sellingFirmId)) {
    updateData.sellingFirmId = options?.sellingFirmId;
  } else if (order.sellingFirmId) {
    updateData.sellingFirmId = deleteField();
  }
  
  // Add tray number and processed by if provided
  if (fulfillmentData.trayNumber) {
    updateData.trayNumber = fulfillmentData.trayNumber;
  }
  if (fulfillmentData.processedBy) {
    updateData.processedBy = fulfillmentData.processedBy;
  }

  try {
    const retailer = order.retailerId ? await getUserProfile(order.retailerId) : null;
    const taxableValue = Math.max(
      0,
      (cleanFulfillmentData.subTotal || 0) - (cleanFulfillmentData.totalDiscount || 0)
    );
    updateData.gst = await createOutwardGstSnapshot({
      taxAmount: cleanFulfillmentData.taxAmount,
      taxableValue,
      totalAmount: cleanFulfillmentData.totalAmount,
      firmId: options?.sellingFirmId,
      buyerGstin: retailer?.gst,
      buyerLegalName: retailer?.shopName || retailer?.displayName || order.retailerName,
      documentKind: 'invoice',
      invoiceDate: orderDate,
      lines: gstLinesFromOrderMedicines(
        processedMedicines,
        taxableValue,
        cleanFulfillmentData.taxAmount || 0
      ),
    });
  } catch (error) {
    console.warn('GST snapshot skipped on fulfill (invoice totals unchanged):', error);
  }
  
  await updateDoc(orderRef, updateData);
  return { walletApplied };
  } catch (error) {
    const restoreErrors = deductedDeltas.length
      ? await applyInventoryRestores(deductedDeltas)
      : [];
    if (walletModule && (walletPosted || walletApplications.length > 0)) {
      try {
        if (walletPosted) {
          await walletModule.reverseFulfillmentWallet(orderId, walletApplications);
        } else {
          await walletModule.rollbackWalletApplications(walletApplications);
        }
      } catch (rollbackError) {
        console.error('Wallet rollback after failed fulfill failed:', rollbackError);
      }
    }
    if (restoreErrors.length > 0) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${msg} Stock was taken and could not be fully put back: ${restoreErrors.join('; ')}`
      );
    }
    throw error;
  }
};

export type UnpaidInvoiceOption = {
  id: string;
  label: string;
  orderDate: Date;
  outstanding: number;
  totalAmount: number;
  paymentStatus: string;
};

export async function getUnpaidInvoicesByRetailer(
  retailerId: string
): Promise<UnpaidInvoiceOption[]> {
  const rid = retailerId.trim();
  if (!rid) return [];
  const orders = await getOrdersByRetailer(rid);
  return orders
    .filter((o) => isReceivableOrder(o))
    .map((o) => {
      const date = o.orderDate instanceof Date ? o.orderDate : new Date(o.orderDate);
      return {
        id: o.id,
        label: formatOrderInvoiceLabel(o),
        orderDate: Number.isNaN(date.getTime()) ? new Date() : date,
        outstanding: roundMoney2(orderOutstanding(o)),
        totalAmount: roundMoney2(resolveOrderInvoiceGrandTotal(o)),
        paymentStatus: o.paymentStatus || 'Unpaid',
      };
    })
    .filter((row) => row.outstanding > 0.01)
    .sort((a, b) => a.orderDate.getTime() - b.orderDate.getTime());
}

/**
 * Apply retailer wallet to an unpaid / partial billed invoice (not only at fulfill).
 * Consumes credit notes, posts a Wallet payment, and recalculates paid/due.
 */
export async function applyWalletToUnpaidOrder(
  orderId: string,
  amount?: number
): Promise<{ applied: number; paymentStatus: 'Paid' | 'Partial' | 'Unpaid'; remainingDue: number }> {
  const order = await getOrderById(orderId);
  if (!order) throw new Error('Invoice not found');
  if (isCancelledOrderStatus(order.status) || isAwaitingFulfillmentStatus(order.status)) {
    throw new Error('Wallet can only be applied to a billed invoice');
  }

  const invoiceTotal = roundMoney2(resolveOrderInvoiceGrandTotal(order));
  const paid = roundMoney2(Number(order.paidAmount) || 0);
  const due = roundMoney2(Math.max(0, invoiceTotal - paid));
  if (due <= 0.01) throw new Error('This invoice is already paid');

  const wanted =
    amount != null && Number.isFinite(Number(amount)) ? roundMoney2(Number(amount)) : due;
  if (wanted <= 0.01) throw new Error('Enter an amount greater than zero');
  const cap = roundMoney2(Math.min(wanted, due));

  const {
    applyRetailerWalletTowardAmount,
    postWalletPaymentOnOrder,
    rollbackWalletApplications,
  } = await import('./applyOrderWallet');
  const wallet = await applyRetailerWalletTowardAmount(order.retailerId, cap);
  if (wallet.applied <= 0.01) {
    throw new Error('No wallet balance available to apply');
  }

  try {
    await postWalletPaymentOnOrder({
      orderId,
      amount: wallet.applied,
      applications: wallet.applications,
      note: 'Wallet applied to unpaid invoice',
    });
  } catch (error) {
    await rollbackWalletApplications(wallet.applications);
    throw error;
  }

  const existingCredit = roundMoney2(Number(order.creditApplied) || 0);
  const existingApps: PaymentRequestCreditApplication[] = Array.isArray(
    order.walletCreditApplications
  )
    ? order.walletCreditApplications
    : [];
  const nextPaid = roundMoney2(paid + wallet.applied);
  const nextDue = roundMoney2(Math.max(0, invoiceTotal - nextPaid));
  const nextStatus: 'Paid' | 'Partial' | 'Unpaid' =
    nextDue <= 0.01 ? 'Paid' : nextPaid > 0.01 ? 'Partial' : 'Unpaid';

  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(
    orderRef,
    stripUndefinedDeep({
      paidAmount: nextPaid,
      dueAmount: nextDue,
      paymentStatus: nextStatus,
      creditApplied: roundMoney2(existingCredit + wallet.applied),
      creditAppliedAt: 'payment',
      creditAppliedDate: Timestamp.now(),
      walletCreditApplications: [...existingApps, ...wallet.applications],
      ...(paid <= 0.01 ? { paymentMethod: 'Wallet' } : {}),
    })
  );

  return { applied: wallet.applied, paymentStatus: nextStatus, remainingDue: nextDue };
};

const UNFULFILLABLE_STATUSES: OrderStatus[] = ['Order Fulfillment', 'In Transit', 'Delivered'];

/**
 * Revert fulfillment (including In Transit / Delivered) → Pending:
 * restores batch stock and keeps line/batch assignments.
 */
export const unfulfillOrder = async (
  orderId: string,
  unfulfilledBy: string,
  note?: string
): Promise<{ stockRestoreErrors: string[] }> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);

  if (!orderDoc.exists()) {
    throw new Error('Order not found');
  }

  const data = orderDoc.data();
  const status = data?.status as OrderStatus | undefined;

  if (!status || !UNFULFILLABLE_STATUSES.includes(status)) {
    throw new Error(
      'Only Order Fulfillment, In Transit, or Delivered orders can be un-fulfilled.'
    );
  }

  const restoreDeltas = resolveOrderInventoryDeltas(data);
  if (
    restoreDeltas.length === 0 &&
    medicinesHaveBatchAssignments(data.medicines as Order['medicines'])
  ) {
    throw new Error(
      'Cannot un-fulfill: no restorable batch quantities were found on this order. Assignments exist but qty is missing — restore stock from Inventory first, or contact support.'
    );
  }
  const stockRestoreErrors = await applyInventoryRestores(restoreDeltas);
  const currentTimeline = data.timeline || [];

  if (Number(data?.creditApplied) > 0.01 || data?.walletCreditApplications) {
    const { reverseFulfillmentWallet } = await import('./applyOrderWallet');
    await reverseFulfillmentWallet(
      orderId,
      data?.walletCreditApplications as Parameters<typeof reverseFulfillmentWallet>[1]
    );
  }

  const fromStatus = status === 'Delivered' || status === 'In Transit' ? ` (was ${status})` : '';
  await updateDoc(orderRef, {
    status: 'Pending',
    paidAmount: 0,
    dueAmount: Number(data?.totalAmount) || 0,
    paymentStatus: 'Unpaid',
    paymentMethod: deleteField(),
    creditApplied: deleteField(),
    creditAppliedAt: deleteField(),
    creditAppliedDate: deleteField(),
    walletCreditApplications: deleteField(),
    gst: deleteField(),
    dispatchDate: deleteField(),
    dispatchedBy: deleteField(),
    trackingNumber: deleteField(),
    courierName: deleteField(),
    dispatchNotes: deleteField(),
    estimatedDeliveryDate: deleteField(),
    deliveryConfirmation: deleteField(),
    stockRestoredOnUnfulfill: stockRestoreErrors.length === 0,
    timeline: [
      ...currentTimeline,
      createTimelineEvent(
        'Pending',
        unfulfilledBy,
        stockRestoreErrors.length === 0
          ? note ||
            `Order un-fulfilled${fromStatus}; stock restored and order returned to Pending for edits`
          : note ||
            `Order un-fulfilled${fromStatus} and returned to Pending, but some stock could not be restored`
      ),
    ],
  });

  return { stockRestoreErrors };
};

/**
 * Repair path: Pending order after un-fulfill whose deducted stock never came back.
 * Tops up each assigned batch to the deducted qty (will not double if stock is already there).
 */
export const restoreStockAfterUnfulfill = async (
  orderId: string,
  restoredBy?: string
): Promise<{ stockRestoreErrors: string[]; restoredCount: number }> => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);

  if (!orderDoc.exists()) {
    throw new Error('Order not found');
  }

  const data = orderDoc.data();
  if (data?.status !== 'Pending') {
    throw new Error('Stock restore is only available for Pending orders after un-fulfill');
  }
  if (data?.stockRestoredOnUnfulfill === true) {
    throw new Error('Stock was already restored for this un-fulfilled order');
  }

  const deltas = resolveOrderInventoryDeltas(data);
  if (deltas.length === 0) {
    throw new Error(
      'No batch quantities to restore on this order. Re-assign batches from Inventory instead.'
    );
  }

  const stockRestoreErrors = await applyInventoryRestores(deltas, true);
  if (stockRestoreErrors.length === 0) {
    await updateDoc(orderRef, {
      stockRestoredOnUnfulfill: true,
      timeline: [
        ...(data.timeline || []),
        createTimelineEvent(
          'Pending',
          restoredBy || 'system',
          'Retry restore: deducted batch stock put back on inventory'
        ),
      ],
    });
  }

  return { stockRestoreErrors, restoredCount: deltas.length };
};

/** Recompute line prices/discounts from current inventory and persist order totals. */
export const recalculateOrderPricing = async (
  orderId: string,
  medicinesCatalog: Medicine[],
  purchaseInvoices: PurchaseInvoice[]
): Promise<{ medicines: Order['medicines']; totals: ReturnType<typeof calculateOrderTotalsFromLines> }> => {
  const order = await getOrderById(orderId);
  if (!order) {
    throw new Error('Order not found');
  }

  if (
    isCancelledOrderStatus(order.status) ||
    order.status === 'In Transit' ||
    order.status === 'Delivered'
  ) {
    throw new Error('Cannot recalculate pricing for cancelled, in-transit, or delivered orders');
  }

  const purchaseLookup = buildPurchaseBatchDiscountLookup(purchaseInvoices);
  const recalculated = recalculateMedicinesPricingFromInventory(
    order.medicines || [],
    medicinesCatalog,
    purchaseLookup
  );

  const taxPct = order.taxPercentage || 5;
  const totals = calculateOrderTotalsFromLines(
    recalculated,
    medicinesCatalog,
    taxPct,
    purchaseLookup,
    // Past Pending an invoice exists; totals must match it (batch-assigned lines only).
    {
      invoiceLinesOnly: !isAwaitingFulfillmentStatus(order.status),
      lockPersistedDiscount: !isAwaitingFulfillmentStatus(order.status),
    }
  );

  const paidAmount = toNum(order.paidAmount);
  const orderRef = doc(db, 'orders', orderId);
  await updateDoc(orderRef, {
    medicines: recalculated,
    subTotal: totals.subTotal,
    totalDiscount: totals.totalDiscount,
    taxAmount: totals.taxAmount,
    totalAmount: totals.grandTotal,
    dueAmount: Math.max(0, totals.grandTotal - paidAmount),
  });

  return { medicines: recalculated, totals };
};

export const updateOrderDispatch = async (
  orderId: string, 
  dispatchData: {
    status: 'In Transit';
    dispatchDate: Date;
    dispatchNotes?: string;
    trackingNumber?: string;
    courierName?: string;
    dispatchedBy: string;
    estimatedDeliveryDate?: Date;
  }
) => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  const currentTimeline = orderDoc.data()?.timeline || [];
  
  const updatePayload: any = {
    status: dispatchData.status,
    dispatchDate: Timestamp.fromDate(dispatchData.dispatchDate),
    dispatchedBy: dispatchData.dispatchedBy,
    timeline: [...currentTimeline, createTimelineEvent('In Transit', dispatchData.dispatchedBy, dispatchData.dispatchNotes)]
  };
  
  if (dispatchData.trackingNumber) updatePayload.trackingNumber = dispatchData.trackingNumber;
  if (dispatchData.courierName) updatePayload.courierName = dispatchData.courierName;
  if (dispatchData.dispatchNotes) updatePayload.dispatchNotes = dispatchData.dispatchNotes;
  if (dispatchData.estimatedDeliveryDate) {
    updatePayload.estimatedDeliveryDate = Timestamp.fromDate(dispatchData.estimatedDeliveryDate);
  }
  
  await updateDoc(orderRef, updatePayload);
};

export const markOrderDelivered = async (orderId: string, deliveredBy: string) => {
  const orderRef = doc(db, 'orders', orderId);
  const orderDoc = await getDoc(orderRef);
  
  if (!orderDoc.exists()) {
    throw new Error('Order not found');
  }
  
  const currentTimeline = orderDoc.data()?.timeline || [];
  
  await updateDoc(orderRef, {
    status: 'Delivered',
    deliveryConfirmation: {
      deliveredAt: serverTimestamp(),
      deliveredBy
    },
    timeline: [...currentTimeline, createTimelineEvent('Delivered', deliveredBy, 'Order delivered successfully')]
  });
};

export const updatePaymentStatus = async (
  orderId: string,
  paymentStatus: 'Paid' | 'Unpaid' | 'Partial',
  paidAmount?: number,
  totalAmount?: number,
  paymentMethod?: 'Cash' | 'Online',
  transactionId?: string
) => {
  const orderRef = doc(db, 'orders', orderId);
  const updateData: any = {
    paymentStatus,
  };

  if (paidAmount !== undefined) {
    updateData.paidAmount = paidAmount;
  }

  if (totalAmount !== undefined) {
    updateData.totalAmount = totalAmount;
    updateData.dueAmount = totalAmount - (paidAmount || 0);
  }

  if (paymentMethod) {
    updateData.paymentMethod = paymentMethod;
  }

  if (transactionId !== undefined) {
    updateData.transactionId = transactionId || null;
  }
  if (paymentStatus === 'Unpaid') {
    updateData.transactionId = deleteField();
    updateData.paymentMethod = deleteField();
  }

  await updateDoc(orderRef, updateData);
};

const EDITABLE_PAYMENT_METHODS: PaymentMethod[] = [
  'Cash',
  'Online',
  'Card',
  'UPI',
  'Bank Transfer',
  'Cheque',
];

function isWalletLedgerPayment(pay: Pick<Payment, 'paymentMethod' | 'settlementKind'>): boolean {
  const method = String(pay.paymentMethod || '').toUpperCase();
  return pay.settlementKind === 'wallet' || method.includes('WALLET') || method.includes('CREDIT NOTE');
}

function paymentStatusFromPaid(paid: number, invoiceTotal: number): 'Paid' | 'Partial' | 'Unpaid' {
  const due = roundMoney2(Math.max(0, invoiceTotal - paid));
  if (due <= 0.01) return 'Paid';
  if (paid > 0.01) return 'Partial';
  return 'Unpaid';
}

export type OrderLedgerPaymentSnapshot = {
  order: Order;
  payment: Payment;
  source: 'subcollection' | 'array' | 'legacy';
  remitted: boolean;
  linkedRequestId?: string;
};

export async function getOrderLedgerPayment(
  orderId: string,
  paymentId: string
): Promise<OrderLedgerPaymentSnapshot | null> {
  const order = await getOrderById(orderId);
  if (!order) return null;

  const subPayments = await getOrderPayments(orderId);
  const fromSub = subPayments.find((p) => p.id === paymentId);
  if (fromSub) {
    return {
      order,
      payment: fromSub,
      source: 'subcollection',
      remitted: fromSub.remittanceStatus === 'remitted',
      linkedRequestId: fromSub.paymentRequestId,
    };
  }

  const arrayPayments = Array.isArray(order.payments) ? order.payments : [];
  const fromArray = arrayPayments.find((p) => p.id === paymentId);
  if (fromArray) {
    return {
      order,
      payment: { ...fromArray, orderId },
      source: 'array',
      remitted: fromArray.remittanceStatus === 'remitted',
      linkedRequestId: fromArray.paymentRequestId,
    };
  }

  if (paymentId === `legacy-${order.id}` || paymentId.startsWith('legacy-')) {
    const paid = roundMoney2(Number(order.paidAmount) || 0);
    if (paid <= 0.01) return null;
    return {
      order,
      payment: {
        id: paymentId,
        orderId,
        amount: paid,
        paymentDate: order.orderDate,
        paymentMethod: order.paymentMethod || 'Cash',
        transactionId: order.transactionId,
      },
      source: 'legacy',
      remitted: false,
    };
  }

  return null;
}

export type UpdateOrderLedgerPaymentInput = {
  orderId: string;
  paymentId: string;
  amount?: number;
  paymentDate?: Date;
  paymentMethod?: PaymentMethod;
  transactionId?: string;
};

/**
 * Edit a store-ledger payment and keep order paid/due/status plus linked payment request in sync.
 * Wallet / remitted amounts stay locked; date can still change.
 */
export async function updateOrderLedgerPayment(
  input: UpdateOrderLedgerPaymentInput
): Promise<{ orderId: string; paymentId: string }> {
  const orderId = input.orderId.trim();
  const paymentId = input.paymentId.trim();
  if (!orderId || !paymentId) throw new Error('Payment reference is required');

  const snap = await getOrderLedgerPayment(orderId, paymentId);
  if (!snap) throw new Error('Payment not found');

  const existing = snap.payment;
  const walletLocked = isWalletLedgerPayment(existing);
  const nextAmount =
    input.amount != null ? roundMoney2(Number(input.amount)) : roundMoney2(Number(existing.amount) || 0);
  if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
    throw new Error('Enter a valid amount greater than zero');
  }

  if (walletLocked && Math.abs(nextAmount - roundMoney2(Number(existing.amount) || 0)) > 0.009) {
    throw new Error('Wallet receipts cannot change amount. Un-fulfill or reverse the wallet apply instead.');
  }
  if (walletLocked && input.paymentMethod && input.paymentMethod !== existing.paymentMethod) {
    throw new Error('Wallet receipts cannot change payment method.');
  }
  if (snap.remitted && Math.abs(nextAmount - roundMoney2(Number(existing.amount) || 0)) > 0.009) {
    throw new Error('This cash is already remitted. Amount cannot be changed.');
  }

  const nextMethod = walletLocked
    ? existing.paymentMethod
    : input.paymentMethod || existing.paymentMethod || 'Cash';
  if (!walletLocked && !EDITABLE_PAYMENT_METHODS.includes(nextMethod)) {
    throw new Error('Choose Cash, Online, UPI, Card, Bank Transfer, or Cheque.');
  }

  const existingDate =
    existing.paymentDate instanceof Date
      ? existing.paymentDate
      : existing.paymentDate?.toDate?.() || new Date();
  const nextDate = input.paymentDate || existingDate;
  const nextTxn = optionalPaymentTxn(input.transactionId ?? existing.transactionId);

  const paymentPatch = stripUndefinedDeep({
    amount: nextAmount,
    paymentDate: Timestamp.fromDate(nextDate),
    paymentMethod: nextMethod,
    transactionId: nextTxn || null,
    updatedAt: Timestamp.now(),
  });

  let savedPaymentId = existing.id;
  if (snap.source === 'subcollection') {
    await updateDoc(doc(db, 'orders', orderId, 'payments', existing.id), paymentPatch);
    if (Array.isArray(snap.order.payments) && snap.order.payments.some((p) => p.id === existing.id)) {
      await updateDoc(doc(db, 'orders', orderId), {
        payments: snap.order.payments.map((p) =>
          p.id === existing.id
            ? { ...p, amount: nextAmount, paymentDate: nextDate, paymentMethod: nextMethod, transactionId: nextTxn }
            : p
        ),
      });
    }
  } else if (snap.source === 'array') {
    const nextArray = (snap.order.payments || []).map((p) =>
      p.id === existing.id
        ? { ...p, amount: nextAmount, paymentDate: nextDate, paymentMethod: nextMethod, transactionId: nextTxn }
        : p
    );
    await updateDoc(doc(db, 'orders', orderId), { payments: nextArray });
  } else {
    const created = await addDoc(collection(db, 'orders', orderId, 'payments'), {
      orderId,
      ...paymentPatch,
      createdAt: Timestamp.now(),
      notes: 'Converted from ledger paid amount',
    });
    savedPaymentId = created.id;
  }

  const subAfter = await getOrderPayments(orderId);
  const paidFrom =
    subAfter.length > 0
      ? subAfter
      : snap.source === 'array'
        ? (snap.order.payments || []).map((p) =>
            p.id === existing.id ? { ...p, amount: nextAmount } : p
          )
        : [{ amount: nextAmount } as Payment];
  const nextPaid = roundMoney2(
    paidFrom.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  );
  const invoiceTotal = roundMoney2(resolveOrderInvoiceGrandTotal(snap.order));
  const nextDue = roundMoney2(Math.max(0, invoiceTotal - nextPaid));
  const nextStatus = paymentStatusFromPaid(nextPaid, invoiceTotal);
  const lastNonWallet = [...paidFrom].reverse().find((p) => !isWalletLedgerPayment(p));

  await updateDoc(
    doc(db, 'orders', orderId),
    stripUndefinedDeep({
      paidAmount: nextPaid,
      dueAmount: nextDue,
      paymentStatus: nextStatus,
      paymentMethod: lastNonWallet?.paymentMethod || nextMethod,
      transactionId: nextTxn || lastNonWallet?.transactionId || null,
    })
  );

  const requestId = snap.linkedRequestId?.trim();
  if (requestId && !walletLocked) {
    const reqRef = doc(db, 'payment_requests', requestId);
    const reqSnap = await getDoc(reqRef);
    if (reqSnap.exists()) {
      await updateDoc(
        reqRef,
        stripUndefinedDeep({
          approvedAmount: nextAmount,
          requestedAmount: nextAmount,
          ...(nextTxn ? { transactionId: nextTxn } : {}),
          updatedAt: Timestamp.now(),
        })
      );
    }
  }

  return { orderId, paymentId: savedPaymentId };
}

function optionalPaymentTxn(value: string | undefined): string | undefined {
  const t = value?.trim();
  return t ? t : undefined;
}

/**
 * Remove a store-ledger payment and keep invoice paid/due/status, wallet, and
 * linked payment request in sync. Remitted cash cannot be deleted.
 */
export async function deleteOrderLedgerPayment(
  orderId: string,
  paymentId: string
): Promise<{ orderId: string; paymentId: string }> {
  const oid = orderId.trim();
  const pid = paymentId.trim();
  if (!oid || !pid) throw new Error('Payment reference is required');

  const snap = await getOrderLedgerPayment(oid, pid);
  if (!snap) throw new Error('Payment not found');
  if (snap.remitted) {
    throw new Error('This cash is already remitted and cannot be deleted.');
  }

  const requestId = snap.linkedRequestId?.trim();
  if (requestId) {
    const { revertPaymentRequest } = await import('./paymentRequests');
    const { auth } = await import('./firebase');
    try {
      await revertPaymentRequest(requestId, {
        reviewedBy: auth.currentUser?.uid || 'admin',
        revertReason: 'Deleted from store ledger',
      });
      return { orderId: oid, paymentId: pid };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/only approved payment requests/i.test(msg)) throw error;
    }
  }

  const existing = snap.payment;
  const deletedAmount = roundMoney2(Number(existing.amount) || 0);
  const walletLocked = isWalletLedgerPayment(existing);

  if (walletLocked) {
    const apps = Array.isArray(existing.creditApplications) ? existing.creditApplications : [];
    const { rollbackWalletApplications } = await import('./applyOrderWallet');
    await rollbackWalletApplications(apps);
  }

  if (snap.source === 'subcollection') {
    await updateDoc(doc(db, 'orders', oid, 'payments', existing.id), {
      amount: 0,
      reversedAt: Timestamp.now(),
      notes: `${String(existing.notes || 'Payment')} (deleted from store ledger)`,
    });
    if (Array.isArray(snap.order.payments) && snap.order.payments.some((p) => p.id === existing.id)) {
      await updateDoc(doc(db, 'orders', oid), {
        payments: snap.order.payments.filter((p) => p.id !== existing.id),
      });
    }
  } else if (snap.source === 'array') {
    await updateDoc(doc(db, 'orders', oid), {
      payments: (snap.order.payments || []).filter((p) => p.id !== existing.id),
    });
  }

  const subAfter = await getOrderPayments(oid);
  const remaining =
    subAfter.length > 0
      ? subAfter
      : snap.source === 'array'
        ? (snap.order.payments || []).filter((p) => p.id !== existing.id)
        : [];
  const nextPaid = roundMoney2(
    remaining.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  );
  const invoiceTotal = roundMoney2(resolveOrderInvoiceGrandTotal(snap.order));
  const nextDue = roundMoney2(Math.max(0, invoiceTotal - nextPaid));
  const nextStatus = paymentStatusFromPaid(nextPaid, invoiceTotal);
  const lastNonWallet = [...remaining].reverse().find((p) => !isWalletLedgerPayment(p));
  const existingCredit = roundMoney2(Number(snap.order.creditApplied) || 0);
  const nextCredit = walletLocked
    ? roundMoney2(Math.max(0, existingCredit - deletedAmount))
    : existingCredit;
  const remainingApps = Array.isArray(snap.order.walletCreditApplications)
    ? snap.order.walletCreditApplications.filter((app) => {
        const used = existing.creditApplications || [];
        return !used.some((rev) => rev.creditNoteId === app.creditNoteId);
      })
    : [];

  await updateDoc(
    doc(db, 'orders', oid),
    stripUndefinedDeep({
      paidAmount: nextPaid,
      dueAmount: nextDue,
      paymentStatus: nextStatus,
      paymentMethod: lastNonWallet?.paymentMethod || (nextPaid > 0.01 ? snap.order.paymentMethod : null),
      transactionId: lastNonWallet?.transactionId || null,
      creditApplied: nextCredit,
      walletCreditApplications: remainingApps,
    })
  );

  return { orderId: oid, paymentId: pid };
}
