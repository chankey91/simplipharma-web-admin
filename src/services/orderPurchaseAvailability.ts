import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  Timestamp,
  where,
  writeBatch,
  db,
} from './firebase';
import { getOrdersByStatuses, getOrdersInRange } from './orders';
import { getTodayDateStringIST, istDayEndExclusiveMs, istDayStartMs } from '../utils/dateTime';

import type { Order, OrderMedicine } from '../types';
import type { QueryDocumentSnapshot, QuerySnapshot } from 'firebase/firestore';

type Availability = 'pending' | 'found' | 'not_found';

function lineNeed(line: OrderMedicine): number {
  const original = Number(line.originalQuantity);
  if (Number.isFinite(original) && original > 0) return Math.floor(original);
  const qty = Number(line.quantity);
  return Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 0;
}

function orderTime(order: Order): number {
  const date = order.orderDate instanceof Date ? order.orderDate : new Date(order.orderDate);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : 0;
}

async function purchasedQtyByMedicine(medicineIds: Set<string>): Promise<Map<string, number>> {
  const qty = new Map<string, number>();
  for (const id of medicineIds) qty.set(id, 0);
  const invoicesCol = collection(db, 'purchaseInvoices');
  const today = getTodayDateStringIST();
  const todayStart = Timestamp.fromMillis(istDayStartMs(today));
  const todayEnd = Timestamp.fromMillis(istDayEndExclusiveMs(today));
  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    const pageQuery = cursor
      ? query(
          invoicesCol,
          where('invoiceDate', '>=', todayStart),
          where('invoiceDate', '<', todayEnd),
          orderBy('invoiceDate', 'desc'),
          startAfter(cursor),
          limit(40)
        )
      : query(
          invoicesCol,
          where('invoiceDate', '>=', todayStart),
          where('invoiceDate', '<', todayEnd),
          orderBy('invoiceDate', 'desc'),
          limit(40)
        );
    const snapshot: QuerySnapshot = await getDocs(pageQuery);
    if (snapshot.empty) break;
    for (const snap of snapshot.docs) {
      const items = snap.data().items;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const medicineId = String(item?.medicineId || '').trim();
        if (!medicineIds.has(medicineId)) continue;
        const bought = Math.max(0, Math.floor(Number(item?.quantity) || 0));
        const free = Math.max(0, Math.floor(Number(item?.freeQuantity) || 0));
        qty.set(medicineId, (qty.get(medicineId) ?? 0) + bought + free);
      }
    }
    cursor = snapshot.docs[snapshot.docs.length - 1] ?? null;
    if (snapshot.docs.length < 40) break;
  }
  return qty;
}

/**
 * After a purchase bill is saved, picked-up order lines for those products turn green
 * when the purchased quantity covers the line. Older picked-up orders are filled first.
 * Lines that are still short stay yellow.
 */
export async function syncOpenOrderPurchaseAvailability(medicineIds: Iterable<string>): Promise<void> {
  const ids = [...new Set([...medicineIds].map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length === 0) return;

  const purchased = await purchasedQtyByMedicine(new Set(ids));
  const orders = (await getOrdersByStatuses(['Picked up'])).sort(
    (a, b) => orderTime(a) - orderTime(b) || a.id.localeCompare(b.id)
  );

  const remaining = new Map(purchased);
  const nextByOrder = new Map<string, OrderMedicine[]>();

  for (const order of orders) {
    const medicines = Array.isArray(order.medicines) ? order.medicines : [];
    let changed = false;
    const next = medicines.map((line) => {
      const medicineId = String(line.medicineId || '').trim();
      if (!medicineId || !purchased.has(medicineId)) return line;
      const need = lineNeed(line);
      if (need <= 0) return line;
      const left = remaining.get(medicineId) ?? 0;
      const give = Math.min(need, left);
      remaining.set(medicineId, left - give);
      const status: Availability =
        give >= need ? 'found' : line.purchaseAvailability === 'not_found' ? 'not_found' : 'pending';
      if (line.purchaseAvailability === status && line.purchaseFoundQty === give) return line;
      changed = true;
      return {
        ...line,
        purchaseAvailability: status,
        purchaseFoundQty: give,
        purchaseAvailabilityUpdatedAt: new Date().toISOString(),
      };
    });
    if (changed) nextByOrder.set(order.id, next);
  }

  const updates = [...nextByOrder.entries()];
  for (let i = 0; i < updates.length; i += 400) {
    const batch = writeBatch(db);
    for (const [orderId, medicines] of updates.slice(i, i + 400)) {
      batch.update(doc(db, 'orders', orderId), {
        medicines,
        purchaseAvailabilityUpdatedAt: new Date().toISOString(),
      });
    }
    await batch.commit();
  }
}

/** Best-effort: a purchase bill must still save if the retailer status update fails. */
export async function syncOpenOrderPurchaseAvailabilitySafe(
  medicineIds: Iterable<string>
): Promise<void> {
  try {
    await syncOpenOrderPurchaseAvailability(medicineIds);
  } catch (error) {
    console.warn('Purchase availability: retailer order update failed', error);
  }
}

/**
 * Publish today's item status to retailer orders.
 * Green stays green. Yellow (picked up, not purchased) becomes red.
 */
export async function publishTodayPurchaseItemStatus(): Promise<{ updatedOrders: number; updatedLines: number }> {
  const today = getTodayDateStringIST();
  const startMs = istDayStartMs(today);
  const endMs = istDayEndExclusiveMs(today);
  const todayOrders = (await getOrdersInRange(startMs, endMs)).filter(
    (order) => order.status !== 'Cancelled' && order.status !== 'Cancelled-Merged'
  );
  const pickedUp = await getOrdersByStatuses(['Picked up']);
  const orders = [...new Map([...todayOrders, ...pickedUp].map((order) => [order.id, order])).values()];

  let updatedOrders = 0;
  let updatedLines = 0;
  const updates: Array<{ orderId: string; medicines: OrderMedicine[] }> = [];

  for (const order of orders) {
    const medicines = Array.isArray(order.medicines) ? order.medicines : [];
    let changed = false;
    const next = medicines.map((line) => {
      if (line.purchaseAvailability === 'found') return line;
      const yellow =
        line.purchaseAvailability === 'pending' ||
        line.purchaseAvailability === 'partial' ||
        order.status === 'Picked up';
      if (!yellow && line.purchaseAvailability === 'not_found') return line;
      if (!yellow) return line;
      changed = true;
      updatedLines += 1;
      return {
        ...line,
        purchaseAvailability: 'not_found' as const,
        purchaseFoundQty: 0,
        purchaseAvailabilityUpdatedAt: new Date().toISOString(),
      };
    });
    if (changed) {
      updatedOrders += 1;
      updates.push({ orderId: order.id, medicines: next });
    }
  }

  for (let i = 0; i < updates.length; i += 400) {
    const batch = writeBatch(db);
    for (const row of updates.slice(i, i + 400)) {
      batch.update(doc(db, 'orders', row.orderId), {
        medicines: row.medicines,
        purchaseAvailabilityUpdatedAt: new Date().toISOString(),
      });
    }
    await batch.commit();
  }

  return { updatedOrders, updatedLines };
}
