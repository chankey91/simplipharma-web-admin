import { collection, getDocs, doc, setDoc, updateDoc, query, orderBy, startAfter, limit, Timestamp, serverTimestamp, db, getDoc, where, deleteField, deleteDoc, isFirestoreInternalAssertion } from './firebase';
import { ProductDemand, PurchaseInvoice, PurchaseInvoiceItem, VendorInvoicePayment } from '../types';
import {
  addStockBatchesToMedicine,
  reduceStockBatchesFromMedicineSoft,
} from './inventory';
import { attachLandedCostToBatchData } from '../utils/purchaseInvoiceLandedCost';
import { attachStandardDiscountToBatchData } from '../utils/orderFulfillmentDiscount';
import type { QueryConstraint, QueryDocumentSnapshot, QuerySnapshot } from 'firebase/firestore';
import { purchaseInvoiceLineBatchKeys, purchaseItemStockBatchNumber } from '../utils/purchaseInvoiceBatch';
import { SAVE_PURCHASE_LINE_QR } from '../constants/purchaseLineQr';
import { resolvedPurchaseAdditionalDiscount } from '../utils/purchaseInvoiceTotals';
import { createInwardGstSnapshot } from './gstDocuments';
import { isAlternateSellingFirm } from '../constants/sellingFirms';
import { assertDocumentDateWritable } from './gstPeriods';
import { gstLinesFromPurchaseItems } from '../utils/gstLineSnapshot';
import {
  refreshLastPurchasePricesAfterInvoiceDeleted,
  syncLastPurchasePricesForInvoice,
} from './lastPurchasePrice';
import { syncOpenOrderPurchaseAvailabilitySafe } from './orderPurchaseAvailability';

function mapVendorPayments(raw: unknown): VendorInvoicePayment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((p, i) => {
    const row = p as Record<string, unknown>;
    return {
      id: String(row.id ?? `pay-${i}`),
      amount: Number(row.amount ?? 0),
      paymentDate:
        (row.paymentDate as { toDate?: () => Date })?.toDate?.() ||
        (row.paymentDate ? new Date(row.paymentDate as string | number | Date) : new Date()),
      paymentMethod: row.paymentMethod as VendorInvoicePayment['paymentMethod'],
      transactionId: row.transactionId ? String(row.transactionId) : undefined,
      notes: row.notes ? String(row.notes) : undefined,
    };
  });
}

const qrStripQueue = new Map<string, Record<string, unknown>[]>();
let qrStripRunning = false;

function lineWithoutStoredQr(item: Record<string, unknown>): Record<string, unknown> {
  if (!item.qrCode) return item;
  const { qrCode: _qr, ...rest } = item;
  return rest;
}

/** Drop saved QR pictures from older bills so the next read does not download them. */
function queueStripStoredPurchaseLineQr(id: string, items: unknown): void {
  if (SAVE_PURCHASE_LINE_QR || !id || !Array.isArray(items)) return;
  const hasQr = items.some(
    (item) => item && typeof item === 'object' && Boolean((item as { qrCode?: unknown }).qrCode)
  );
  if (!hasQr) return;
  qrStripQueue.set(
    id,
    items.map((item) =>
      item && typeof item === 'object'
        ? lineWithoutStoredQr(item as Record<string, unknown>)
        : {}
    )
  );
  void drainStoredPurchaseLineQr();
}

async function drainStoredPurchaseLineQr(): Promise<void> {
  if (qrStripRunning) return;
  qrStripRunning = true;
  try {
    while (qrStripQueue.size > 0) {
      const next = qrStripQueue.entries().next().value as
        | [string, Record<string, unknown>[]]
        | undefined;
      if (!next) break;
      const [id, items] = next;
      qrStripQueue.delete(id);
      try {
        await updateDoc(doc(db, 'purchaseInvoices', id), { items });
      } catch (error) {
        console.warn('Could not remove stored purchase-line QR', id, error);
      }
    }
  } finally {
    qrStripRunning = false;
    if (qrStripQueue.size > 0) void drainStoredPurchaseLineQr();
  }
}

function mapPurchaseInvoiceDoc(docSnap: { id: string; data: () => Record<string, unknown> }): PurchaseInvoice {
  const data = docSnap.data();
  queueStripStoredPurchaseLineQr(docSnap.id, data.items);
  return {
    id: docSnap.id,
    ...data,
    invoiceDate: (data.invoiceDate as { toDate?: () => Date })?.toDate?.() || new Date(),
    createdAt: (data.createdAt as { toDate?: () => Date })?.toDate?.() || new Date(),
    paidAt: (data.paidAt as { toDate?: () => Date })?.toDate?.() || undefined,
    payments: mapVendorPayments(data.payments),
    items:
      (data.items as unknown[])?.map((item: unknown) => {
        const it = item as Record<string, unknown>;
        const { qrCode: _qr, ...withoutQr } = it;
        return {
          ...(SAVE_PURCHASE_LINE_QR ? it : withoutQr),
          mfgDate: (it.mfgDate as { toDate?: () => Date })?.toDate?.() || undefined,
          expiryDate: (it.expiryDate as { toDate?: () => Date })?.toDate?.() || undefined,
          mrp:
            it.mrp !== undefined && it.mrp !== null
              ? typeof it.mrp === 'number'
                ? it.mrp
                : parseFloat(String(it.mrp))
              : undefined,
          standardDiscount:
            it.standardDiscount !== undefined && it.standardDiscount !== null
              ? typeof it.standardDiscount === 'number'
                ? it.standardDiscount
                : parseFloat(String(it.standardDiscount))
              : undefined,
        };
      }) || [],
  } as PurchaseInvoice;
}

/** Purchase lines for the offer-margin list. QR images and payments are not kept. */
export async function getOfferMarginInvoices(
  onProgress?: (count: number) => void,
  signal?: AbortSignal
): Promise<PurchaseInvoice[]> {
  const invoicesCol = collection(db, 'purchaseInvoices');
  const pageSize = 40;
  const invoices: PurchaseInvoice[] = [];
  let cursor: QueryDocumentSnapshot | null = null;

  for (;;) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const constraints: QueryConstraint[] = [orderBy('invoiceDate', 'desc')];
    if (cursor) constraints.push(startAfter(cursor));
    constraints.push(limit(pageSize));
    const snapshot: QuerySnapshot = await getDocs(query(invoicesCol, ...constraints));
    if (snapshot.empty) break;
    for (const docSnap of snapshot.docs) {
      const data = docSnap.data() as Record<string, unknown>;
      const rawItems = Array.isArray(data.items) ? data.items : [];
      queueStripStoredPurchaseLineQr(docSnap.id, rawItems);
      invoices.push({
        id: docSnap.id,
        invoiceNumber: String(data.invoiceNumber || ''),
        vendorId: String(data.vendorId || ''),
        vendorName: String(data.vendorName || ''),
        invoiceDate:
          (data.invoiceDate as { toDate?: () => Date })?.toDate?.() || new Date(),
        items: rawItems.map((item) => {
          const it = item as Record<string, unknown>;
          return {
            medicineId: String(it.medicineId || ''),
            medicineName: String(it.medicineName || ''),
            batchNumber: String(it.batchNumber || ''),
            receivedBatchNumber: it.receivedBatchNumber
              ? String(it.receivedBatchNumber)
              : undefined,
            quantity: Number(it.quantity) || 0,
            freeQuantity: Number(it.freeQuantity) || 0,
            purchasePrice: Number(it.purchasePrice) || 0,
            discountPercentage: Number(it.discountPercentage) || 0,
            unitPrice: Number(it.unitPrice) || 0,
            totalAmount: Number(it.totalAmount) || 0,
            expiryDate: (it.expiryDate as { toDate?: () => Date })?.toDate?.(),
            gstRate: Number(it.gstRate) || undefined,
            mrp: Number(it.mrp) || undefined,
          };
        }),
        subTotal: Number(data.subTotal) || 0,
        taxAmount: Number(data.taxAmount) || 0,
        totalAmount: Number(data.totalAmount) || 0,
      } as PurchaseInvoice);
    }
    onProgress?.(invoices.length);
    cursor = snapshot.docs[snapshot.docs.length - 1] ?? null;
    if (snapshot.docs.length < pageSize) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return invoices;
}

export const getAllPurchaseInvoices = async (): Promise<PurchaseInvoice[]> => {
  const invoicesCol = collection(db, 'purchaseInvoices');
  try {
    const q = query(invoicesCol, orderBy('invoiceDate', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((docSnap) => mapPurchaseInvoiceDoc(docSnap));
  } catch (error) {
    console.warn('OrderBy query failed, sorting in memory:', error);
    const snapshot = await getDocs(invoicesCol);
    const invoices = snapshot.docs.map((docSnap) => mapPurchaseInvoiceDoc(docSnap));
    
    return invoices.sort((a, b) => {
      const dateA = a.invoiceDate instanceof Date ? a.invoiceDate : new Date(a.invoiceDate);
      const dateB = b.invoiceDate instanceof Date ? b.invoiceDate : new Date(b.invoiceDate);
      return dateB.getTime() - dateA.getTime();
    });
  }
};

/** One purchase bill for the margin page. Line items are not kept. */
export type MarginPurchaseBill = {
  id: string;
  invoiceDate: Date;
  amount: number;
  keys: string[];
};

function mapDiscountHeader(
  id: string,
  data: Record<string, unknown>
): {
  id: string;
  invoiceDate: Date;
  additionalDiscount?: unknown;
  subTotal?: number;
  discount?: number;
  taxAmount?: number;
  totalAmount?: number;
} {
  const raw = data.invoiceDate;
  let invoiceDate = new Date(0);
  if (raw instanceof Date) {
    invoiceDate = raw;
  } else if (raw && typeof raw === 'object') {
    const stamp = raw as { toDate?: () => Date };
    if (typeof stamp.toDate === 'function') invoiceDate = stamp.toDate();
  } else if (typeof raw === 'string' || typeof raw === 'number') {
    invoiceDate = new Date(raw);
  }
  return {
    id,
    invoiceDate: Number.isNaN(invoiceDate.getTime()) ? new Date(0) : invoiceDate,
    additionalDiscount: data.additionalDiscount,
    subTotal: Number(data.subTotal) || 0,
    discount: Number(data.discount) || 0,
    taxAmount: Number(data.taxAmount) || 0,
    totalAmount: Number(data.totalAmount) || 0,
  };
}

function marginBillFromData(id: string, data: Record<string, unknown>): MarginPurchaseBill {
  queueStripStoredPurchaseLineQr(id, data.items);
  const header = mapDiscountHeader(id, data);
  return {
    id,
    invoiceDate: header.invoiceDate,
    amount: resolvedPurchaseAdditionalDiscount(header),
    keys: purchaseInvoiceLineBatchKeys(
      data.items as Parameters<typeof purchaseInvoiceLineBatchKeys>[0]
    ),
  };
}

async function pagePurchaseBills(
  constraintsForPage: (cursor: QueryDocumentSnapshot | null) => QueryConstraint[],
  signal: AbortSignal | undefined,
  keep: (bill: MarginPurchaseBill) => boolean | 'stop'
): Promise<MarginPurchaseBill[]> {
  const invoicesCol = collection(db, 'purchaseInvoices');
  const pageSize = 40;
  const bills: MarginPurchaseBill[] = [];
  let cursor: QueryDocumentSnapshot | null = null;

  for (;;) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const snapshot: QuerySnapshot = await getDocs(
      query(invoicesCol, ...constraintsForPage(cursor), limit(pageSize))
    );
    if (snapshot.empty) break;
    let stop = false;
    for (const docSnap of snapshot.docs) {
      const bill = marginBillFromData(docSnap.id, docSnap.data() as Record<string, unknown>);
      const decision = keep(bill);
      if (decision === true || decision === 'stop') bills.push(bill);
      if (decision === 'stop') {
        stop = true;
        break;
      }
    }
    if (stop) break;
    cursor = snapshot.docs[snapshot.docs.length - 1] ?? null;
    if (snapshot.docs.length < pageSize) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return bills;
}

/** Purchase bills in [startMs, endMs). Keeps totals and batch keys, not line images. */
export async function getMarginPurchaseBillsInRange(
  startMs: number,
  endMs?: number,
  signal?: AbortSignal
): Promise<MarginPurchaseBill[]> {
  return pagePurchaseBills(
    (cursor) => {
      const constraints: QueryConstraint[] = [
        where('invoiceDate', '>=', Timestamp.fromMillis(startMs)),
      ];
      if (endMs != null) constraints.push(where('invoiceDate', '<', Timestamp.fromMillis(endMs)));
      constraints.push(orderBy('invoiceDate', 'desc'));
      if (cursor) constraints.push(startAfter(cursor));
      return constraints;
    },
    signal,
    () => true
  );
}

/**
 * Older purchase bills that still have an additional discount.
 * `coverKeys` is the sold batches not already claimed by a newer bill.
 * The scan stops once every one of those batches has been seen.
 * Null scans every discounted bill (All time, no early stop).
 */
export async function getOlderMarginPurchaseBills(
  beforeMs: number | null,
  signal?: AbortSignal,
  coverKeys?: Set<string> | null
): Promise<MarginPurchaseBill[]> {
  if (coverKeys && coverKeys.size === 0) return [];
  const remaining = coverKeys ? new Set(coverKeys) : null;
  return pagePurchaseBills(
    (cursor) => {
      const constraints: QueryConstraint[] = [];
      if (beforeMs != null) {
        constraints.push(where('invoiceDate', '<', Timestamp.fromMillis(beforeMs)));
      }
      constraints.push(orderBy('invoiceDate', 'desc'));
      if (cursor) constraints.push(startAfter(cursor));
      return constraints;
    },
    signal,
    (bill) => {
      if (bill.amount <= 0) return false;
      if (!remaining) return true;
      if (!bill.keys.some((key) => remaining.has(key))) return false;
      for (const key of bill.keys) remaining.delete(key);
      return remaining.size === 0 ? 'stop' : true;
    }
  );
}

/** Unpaid / partial purchase bills only — for vendor ledger (not the full collection). */
export const getPayablePurchaseInvoices = async (): Promise<PurchaseInvoice[]> => {
  const invoicesCol = collection(db, 'purchaseInvoices');

  try {
    const [unpaidSnap, partialSnap] = await Promise.all([
      getDocs(query(invoicesCol, where('paymentStatus', '==', 'Unpaid'))),
      getDocs(query(invoicesCol, where('paymentStatus', '==', 'Partial'))),
    ]);
    const byId = new Map<string, PurchaseInvoice>();
    for (const docSnap of [...unpaidSnap.docs, ...partialSnap.docs]) {
      byId.set(docSnap.id, mapPurchaseInvoiceDoc(docSnap));
    }
    return [...byId.values()].sort((a, b) => {
      const dateA = a.invoiceDate instanceof Date ? a.invoiceDate : new Date(a.invoiceDate);
      const dateB = b.invoiceDate instanceof Date ? b.invoiceDate : new Date(b.invoiceDate);
      return dateB.getTime() - dateA.getTime();
    });
  } catch (error) {
    console.warn('getPayablePurchaseInvoices query failed, falling back to full scan:', error);
    const all = await getAllPurchaseInvoices();
    return all.filter((inv) => inv.paymentStatus === 'Unpaid' || inv.paymentStatus === 'Partial' || !inv.paymentStatus);
  }
};

/** All purchase invoices for one vendor (for vendor ledger). */
export const getPurchaseInvoicesByVendor = async (vendorId: string): Promise<PurchaseInvoice[]> => {
  const invoicesCol = collection(db, 'purchaseInvoices');
  try {
    const q = query(invoicesCol, where('vendorId', '==', vendorId), orderBy('invoiceDate', 'asc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((docSnap) => mapPurchaseInvoiceDoc(docSnap));
  } catch (error) {
    console.warn('getPurchaseInvoicesByVendor query failed, falling back to full scan:', error);
    const all = await getAllPurchaseInvoices();
    return all
      .filter((inv) => inv.vendorId === vendorId)
      .sort((a, b) => {
        const dateA = a.invoiceDate instanceof Date ? a.invoiceDate : new Date(a.invoiceDate);
        const dateB = b.invoiceDate instanceof Date ? b.invoiceDate : new Date(b.invoiceDate);
        return dateA.getTime() - dateB.getTime();
      });
  }
};

export const getPurchaseInvoiceById = async (invoiceId: string): Promise<PurchaseInvoice | null> => {
  const invoiceRef = doc(db, 'purchaseInvoices', invoiceId);
  const invoiceDoc = await getDoc(invoiceRef);

  if (!invoiceDoc.exists()) return null;

  return mapPurchaseInvoiceDoc(invoiceDoc);
};

/** Purchase invoices whose invoiceDate falls in [startMs, endMs). */
export const getPurchaseInvoicesInRange = async (
  startMs: number,
  endMs?: number
): Promise<PurchaseInvoice[]> => {
  const invoicesCol = collection(db, 'purchaseInvoices');
  const constraints = [where('invoiceDate', '>=', Timestamp.fromMillis(startMs))];
  if (endMs != null) constraints.push(where('invoiceDate', '<', Timestamp.fromMillis(endMs)));
  try {
    const snapshot = await getDocs(
      query(invoicesCol, ...constraints, orderBy('invoiceDate', 'desc'))
    );
    return snapshot.docs.map((d) => mapPurchaseInvoiceDoc(d));
  } catch (error) {
    console.warn('getPurchaseInvoicesInRange query failed, falling back to full scan:', error);
    const all = await getAllPurchaseInvoices();
    return all.filter((inv) => {
      const t =
        inv.invoiceDate instanceof Date
          ? inv.invoiceDate.getTime()
          : new Date(inv.invoiceDate as string | number).getTime();
      return t >= startMs && (endMs == null || t < endMs);
    });
  }
};

/** Resolve PI by Firestore id or human-readable invoice number (as stored on product demands). */
export const getPurchaseInvoiceByReference = async (
  reference: string
): Promise<PurchaseInvoice | null> => {
  const ref = reference.trim();
  if (!ref) return null;

  const byId = await getPurchaseInvoiceById(ref);
  if (byId) return byId;

  const invoicesCol = collection(db, 'purchaseInvoices');
  const q = query(invoicesCol, where('invoiceNumber', '==', ref));
  const snapshot = await getDocs(q);
  if (snapshot.empty) return null;
  return getPurchaseInvoiceById(snapshot.docs[0].id);
};

/** Load PI docs referenced on demands (by Firestore id or invoice number) for order-line repair. */
export const collectPurchaseInvoicesForDemands = async (
  base: PurchaseInvoice[] | undefined,
  demands: ProductDemand[],
  extraRefs: string[] = []
): Promise<PurchaseInvoice[]> => {
  const byId = new Map<string, PurchaseInvoice>();
  for (const inv of base ?? []) {
    byId.set(inv.id, inv);
  }

  const refs = new Set<string>();
  for (const d of demands) {
    const r = d.purchaseInvoiceId?.trim();
    if (r) refs.add(r);
  }
  for (const r of extraRefs) {
    const t = r.trim();
    if (t) refs.add(t);
  }

  await Promise.all(
    [...refs].map(async (ref) => {
      const inv = await getPurchaseInvoiceByReference(ref);
      if (inv) byId.set(inv.id, inv);
    })
  );

  return [...byId.values()].sort((a, b) => {
    const ta = a.invoiceDate instanceof Date ? a.invoiceDate.getTime() : new Date(a.invoiceDate).getTime();
    const tb = b.invoiceDate instanceof Date ? b.invoiceDate.getTime() : new Date(b.invoiceDate).getTime();
    return tb - ta;
  });
};

export const checkInvoiceNumberUnique = async (invoiceNumber: string, excludeId?: string): Promise<boolean> => {
  const invoicesCol = collection(db, 'purchaseInvoices');
  const q = query(invoicesCol, where('invoiceNumber', '==', invoiceNumber));
  const snapshot = await getDocs(q);
  return snapshot.docs.every(d => !excludeId || d.id !== excludeId);
};

// Helper function to remove undefined values from an object
const removeUndefined = (obj: any): any => {
  if (obj === null || obj === undefined) {
    return null;
  }
  if (Array.isArray(obj)) {
    return obj.map(removeUndefined);
  }
  if (typeof obj === 'object') {
    const cleaned: any = {};
    for (const key in obj) {
      if (obj[key] !== undefined) {
        cleaned[key] = removeUndefined(obj[key]);
      }
    }
    return cleaned;
  }
  return obj;
};

export type CreatePurchaseInvoiceProgress = {
  phase: 'saving_invoice' | 'updating_stock' | 'done';
  current: number;
  total: number;
  medicineName?: string;
  batchNumber?: string;
};

export const createPurchaseInvoice = async (
  invoiceData: Omit<PurchaseInvoice, 'id'>,
  updateStock: boolean = true,
  onProgress?: (progress: CreatePurchaseInvoiceProgress) => void
) => {
  // Check invoice number uniqueness
  const isUnique = await checkInvoiceNumberUnique(invoiceData.invoiceNumber);
  if (!isUnique) {
    throw new Error('Invoice Number already exists');
  }
  await assertDocumentDateWritable(invoiceData.invoiceDate || new Date());
  
  const invoiceRef = doc(collection(db, 'purchaseInvoices'));
  
  // Prepare items with proper date conversion and remove undefined values
  const items = invoiceData.items.map(item => {
    const cleanedItem: any = {
      medicineId: item.medicineId,
      medicineName: item.medicineName,
      batchNumber: item.batchNumber,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      purchasePrice: item.purchasePrice,
      totalAmount: item.totalAmount,
    };
    
    // Add optional fields only if they exist
    if (item.mfgDate) {
      cleanedItem.mfgDate = item.mfgDate instanceof Date ? Timestamp.fromDate(item.mfgDate) : item.mfgDate;
    }
    if (item.expiryDate) {
      cleanedItem.expiryDate = item.expiryDate instanceof Date ? Timestamp.fromDate(item.expiryDate) : item.expiryDate;
    }
    if (item.mrp !== undefined && item.mrp !== null) {
      cleanedItem.mrp = item.mrp;
    }
    if (item.freeQuantity !== undefined && item.freeQuantity !== null) {
      cleanedItem.freeQuantity = item.freeQuantity;
    }
    if (
      item.schemePaidQty !== undefined &&
      item.schemePaidQty !== null &&
      item.schemeFreeQty !== undefined &&
      item.schemeFreeQty !== null
    ) {
      const sp = typeof item.schemePaidQty === 'number' ? item.schemePaidQty : parseFloat(String(item.schemePaidQty));
      const sf = typeof item.schemeFreeQty === 'number' ? item.schemeFreeQty : parseFloat(String(item.schemeFreeQty));
      if (!isNaN(sp) && !isNaN(sf) && sp > 0 && sf > 0) {
        cleanedItem.schemePaidQty = Math.floor(sp);
        cleanedItem.schemeFreeQty = Math.floor(sf);
      }
    }
    if (item.gstRate !== undefined && item.gstRate !== null) {
      cleanedItem.gstRate = item.gstRate;
    }
    if (item.standardDiscount !== undefined && item.standardDiscount !== null) {
      const sd = typeof item.standardDiscount === 'number' ? item.standardDiscount : parseFloat(String(item.standardDiscount));
      if (!isNaN(sd)) {
        cleanedItem.standardDiscount = sd;
      }
    }
    if (item.discountPercentage !== undefined && item.discountPercentage !== null) {
      cleanedItem.discountPercentage = item.discountPercentage;
    }
    if (SAVE_PURCHASE_LINE_QR && item.qrCode) {
      cleanedItem.qrCode = item.qrCode;
    }
    if (item.nonReturnable === true) {
      cleanedItem.nonReturnable = true;
    } else if (item.nonReturnable === false) {
      cleanedItem.nonReturnable = false;
    }
    if (item.nrxDrug === true) {
      cleanedItem.nrxDrug = true;
    }
    const receivedBatch = String(item.receivedBatchNumber || '').trim();
    if (receivedBatch) {
      cleanedItem.receivedBatchNumber = receivedBatch;
    }

    return cleanedItem;
  });
  
  // Prepare invoice data, removing undefined values
  const invoiceDoc: any = {
    invoiceNumber: invoiceData.invoiceNumber,
    vendorId: invoiceData.vendorId,
    vendorName: invoiceData.vendorName,
    invoiceDate: invoiceData.invoiceDate instanceof Date 
      ? Timestamp.fromDate(invoiceData.invoiceDate)
      : invoiceData.invoiceDate,
    items,
    subTotal: invoiceData.subTotal,
    taxAmount: invoiceData.taxAmount,
    totalAmount: invoiceData.totalAmount,
    paymentStatus: invoiceData.paymentStatus,
    createdBy: invoiceData.createdBy,
    createdAt: serverTimestamp()
  };
  
  // Add optional fields only if they exist
  if (invoiceData.taxPercentage !== undefined && invoiceData.taxPercentage !== null) {
    invoiceDoc.taxPercentage = invoiceData.taxPercentage;
  }
  if (invoiceData.discount !== undefined && invoiceData.discount !== null) {
    invoiceDoc.discount = invoiceData.discount;
  }
  if (invoiceData.additionalDiscount !== undefined && invoiceData.additionalDiscount !== null) {
    invoiceDoc.additionalDiscount = invoiceData.additionalDiscount;
  }
  if (invoiceData.paymentMethod) {
    invoiceDoc.paymentMethod = invoiceData.paymentMethod;
  }
    if (invoiceData.notes) {
    invoiceDoc.notes = invoiceData.notes;
  }
  if (invoiceData.vendorGstin) {
    invoiceDoc.vendorGstin = invoiceData.vendorGstin;
  }
  if (isAlternateSellingFirm(invoiceData.sellingFirmId)) {
    invoiceDoc.sellingFirmId = invoiceData.sellingFirmId;
  }
  if (invoiceData.vendorInvoiceNumber) {
    invoiceDoc.vendorInvoiceNumber = invoiceData.vendorInvoiceNumber;
  } else if (invoiceData.invoiceNumber) {
    invoiceDoc.vendorInvoiceNumber = invoiceData.invoiceNumber;
  }

  try {
    invoiceDoc.gst = await createInwardGstSnapshot({
      taxAmount: invoiceData.taxAmount,
      taxableValue: Math.max(0, (invoiceData.subTotal || 0) - (invoiceData.discount || 0)),
      vendorGstin: invoiceData.vendorGstin,
      vendorName: invoiceData.vendorName,
      firmId: invoiceData.sellingFirmId,
      lines: gstLinesFromPurchaseItems(
        invoiceData.items,
        Math.max(0, (invoiceData.subTotal || 0) - (invoiceData.discount || 0)),
        invoiceData.taxAmount || 0
      ),
    });
  } catch (error) {
    console.warn('GST snapshot skipped on purchase invoice create:', error);
  }
  
  onProgress?.({
    phase: 'saving_invoice',
    current: 0,
    total: invoiceData.items.length,
  });

  await setDoc(invoiceRef, invoiceDoc);
  
  // Update medicine stock with purchase batches
  if (updateStock) {
    const stockUpdateErrors: string[] = [];

    // Group items by medicineId — one read/write per medicine, parallel across medicines.
    const itemsByMedicine = new Map<string, typeof invoiceData.items>();

    for (const item of invoiceData.items) {
      if (!item.medicineId) continue;

      if (!itemsByMedicine.has(item.medicineId)) {
        itemsByMedicine.set(item.medicineId, []);
      }
      itemsByMedicine.get(item.medicineId)!.push(item);
    }

    const stockItems = invoiceData.items.filter((i) => i.medicineId && i.batchNumber);
    let stockDone = 0;
    onProgress?.({
      phase: 'updating_stock',
      current: 0,
      total: Math.max(1, stockItems.length),
    });

    // Sequential: parallel writeBatch commits against the persistent cache throw
    // FIRESTORE INTERNAL ASSERTION FAILED (client-side; nothing is logged in Cloud Logging).
    for (const [medicineId, items] of itemsByMedicine) {
      await (async () => {
        const batchPayloads: Array<Record<string, unknown>> = [];
        const labels: string[] = [];

        for (const item of items) {
          try {
            if (!item.batchNumber) {
              throw new Error('Batch number is missing');
            }
            const totalQuantity = item.quantity + (item.freeQuantity || 0);
            if (!totalQuantity || totalQuantity <= 0) {
              throw new Error('Invalid quantity');
            }
            if (!purchaseItemStockBatchNumber(item)) {
              throw new Error('Batch number is missing');
            }

            batchPayloads.push(
              buildStockBatchPayloadFromPurchaseItem(
                item,
                totalQuantity,
                invoiceData.invoiceDate
              )
            );
            labels.push(`${item.medicineName || medicineId} / ${item.batchNumber}`);
          } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            const errorMsg = `Failed to update stock for ${item.medicineName || medicineId} (${medicineId}): ${msg}`;
            console.error(errorMsg, error);
            stockUpdateErrors.push(errorMsg);
            stockDone += 1;
            onProgress?.({
              phase: 'updating_stock',
              current: stockDone,
              total: Math.max(1, stockItems.length),
              medicineName: item.medicineName,
              batchNumber: item.batchNumber,
            });
          }
        }

        if (!batchPayloads.length) return;

        try {
          onProgress?.({
            phase: 'updating_stock',
            current: stockDone,
            total: Math.max(1, stockItems.length),
            medicineName: items[0]?.medicineName,
            batchNumber: items[0]?.batchNumber,
          });
          console.log(
            `Updating stock for medicine ${medicineId} with ${batchPayloads.length} batch(es)`
          );
          await addStockBatchesToMedicine(medicineId, batchPayloads as any);
          stockDone += batchPayloads.length;
          onProgress?.({
            phase: 'updating_stock',
            current: stockDone,
            total: Math.max(1, stockItems.length),
            medicineName: items[0]?.medicineName,
            batchNumber: items[items.length - 1]?.batchNumber,
          });
          console.log(`✓ Stock updated successfully for medicine ${medicineId}`);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          for (const label of labels) {
            const errorMsg = `Failed to update stock for ${label}: ${msg}`;
            console.error(errorMsg, error);
            stockUpdateErrors.push(errorMsg);
          }
          stockDone += batchPayloads.length;
          onProgress?.({
            phase: 'updating_stock',
            current: stockDone,
            total: Math.max(1, stockItems.length),
          });
        }
      })();
    }

    console.log(
      `Stock update summary: ${invoiceData.items.length - stockUpdateErrors.length} successful, ${stockUpdateErrors.length} failed`
    );

    if (stockUpdateErrors.some((msg) => isFirestoreInternalAssertion(new Error(msg)))) {
      throw new Error(
        stockUpdateErrors.find((msg) => isFirestoreInternalAssertion(new Error(msg)))
      );
    }

    if (stockUpdateErrors.length > 0) {
      console.warn('Some stock updates failed:', stockUpdateErrors);
    }
  }

  try {
    await syncLastPurchasePricesForInvoice({
      invoiceId: invoiceRef.id,
      invoiceDate: invoiceData.invoiceDate,
      items: invoiceData.items,
    });
  } catch (error) {
    console.error('Failed to store last purchase price on products:', error);
  }

  await syncOpenOrderPurchaseAvailabilitySafe(invoiceData.items.map((item) => item.medicineId));

  onProgress?.({
    phase: 'done',
    current: invoiceData.items.length,
    total: Math.max(1, invoiceData.items.length),
  });
  return invoiceRef.id;
};

export const updatePurchaseInvoice = async (
  invoiceId: string,
  invoiceData: Partial<PurchaseInvoice>
) => {
  const invoiceRef = doc(db, 'purchaseInvoices', invoiceId);

  const updateData: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(invoiceData)) {
    if (key === 'items' || key === 'invoiceDate' || key === 'sellingFirmId' || key === 'gst') continue;
    if (value !== undefined) {
      updateData[key] = value;
    }
  }

  if (invoiceData.invoiceDate) {
    updateData.invoiceDate =
      invoiceData.invoiceDate instanceof Date
        ? Timestamp.fromDate(invoiceData.invoiceDate)
        : invoiceData.invoiceDate;
  }

  if (invoiceData.items) {
    updateData.items = invoiceData.items.map((item: PurchaseInvoiceItem) => {
      const cleanedItem: Record<string, unknown> = {
        medicineId: item.medicineId,
        medicineName: item.medicineName,
        batchNumber: item.batchNumber,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        purchasePrice: item.purchasePrice,
        totalAmount: item.totalAmount,
      };

      if (item.mfgDate) {
        cleanedItem.mfgDate =
          item.mfgDate instanceof Date ? Timestamp.fromDate(item.mfgDate) : item.mfgDate;
      }
      if (item.expiryDate) {
        cleanedItem.expiryDate =
          item.expiryDate instanceof Date ? Timestamp.fromDate(item.expiryDate) : item.expiryDate;
      }
      if (item.mrp !== undefined && item.mrp !== null) {
        cleanedItem.mrp = item.mrp;
      }
      if (item.freeQuantity !== undefined && item.freeQuantity !== null) {
        cleanedItem.freeQuantity = item.freeQuantity;
      }
      if (
        item.schemePaidQty !== undefined &&
        item.schemePaidQty !== null &&
        item.schemeFreeQty !== undefined &&
        item.schemeFreeQty !== null
      ) {
        const sp =
          typeof item.schemePaidQty === 'number'
            ? item.schemePaidQty
            : parseFloat(String(item.schemePaidQty));
        const sf =
          typeof item.schemeFreeQty === 'number'
            ? item.schemeFreeQty
            : parseFloat(String(item.schemeFreeQty));
        if (!isNaN(sp) && !isNaN(sf) && sp > 0 && sf > 0) {
          cleanedItem.schemePaidQty = Math.floor(sp);
          cleanedItem.schemeFreeQty = Math.floor(sf);
        }
      }
      if (item.gstRate !== undefined && item.gstRate !== null) {
        cleanedItem.gstRate = item.gstRate;
      }
      if (item.standardDiscount !== undefined && item.standardDiscount !== null) {
        const sd =
          typeof item.standardDiscount === 'number'
            ? item.standardDiscount
            : parseFloat(String(item.standardDiscount));
        if (!isNaN(sd)) {
          cleanedItem.standardDiscount = sd;
        }
      }
      if (item.discountPercentage !== undefined && item.discountPercentage !== null) {
        cleanedItem.discountPercentage = item.discountPercentage;
      }
      if (SAVE_PURCHASE_LINE_QR && item.qrCode) {
        cleanedItem.qrCode = item.qrCode;
      }
      if (item.nonReturnable === true) {
        cleanedItem.nonReturnable = true;
      } else if (item.nonReturnable === false) {
        cleanedItem.nonReturnable = false;
      }
      if (item.nrxDrug === true) {
        cleanedItem.nrxDrug = true;
      }
      const receivedBatchUpd = String(item.receivedBatchNumber || '').trim();
      if (receivedBatchUpd) {
        cleanedItem.receivedBatchNumber = receivedBatchUpd;
      }

      return cleanedItem;
    });
  }

  if ('sellingFirmId' in invoiceData) {
    const existingSnap = await getDoc(invoiceRef);
    const previousFirmId = existingSnap.data()?.sellingFirmId as string | undefined;
    const nextFirmId = invoiceData.sellingFirmId;
    const previousAlternate = isAlternateSellingFirm(previousFirmId);
    const nextAlternate = isAlternateSellingFirm(nextFirmId);
    if (previousAlternate || nextAlternate) {
      updateData.sellingFirmId = nextAlternate ? nextFirmId : deleteField();
    }
    if (previousFirmId !== nextFirmId && (previousAlternate || nextAlternate)) {
      const existing = existingSnap.data() || {};
      const taxableValue = Math.max(
        0,
        Number(invoiceData.subTotal ?? existing.subTotal) -
          Number(invoiceData.discount ?? existing.discount ?? 0)
      );
      updateData.gst = await createInwardGstSnapshot({
        taxAmount: Number(invoiceData.taxAmount ?? existing.taxAmount) || 0,
        taxableValue,
        vendorGstin: invoiceData.vendorGstin || existing.vendorGstin,
        vendorName: invoiceData.vendorName || existing.vendorName,
        firmId: nextFirmId,
        lines: gstLinesFromPurchaseItems(
          invoiceData.items || existing.items || [],
          taxableValue,
          Number(invoiceData.taxAmount ?? existing.taxAmount) || 0
        ),
      });
    }
  }

  await updateDoc(invoiceRef, updateData);
};

function purchaseLinePhysicalQty(item: PurchaseInvoiceItem): number {
  return (Number(item.quantity) || 0) + (Number(item.freeQuantity) || 0);
}

function purchaseStockLineKey(item: PurchaseInvoiceItem): string {
  return `${item.medicineId || ''}||${purchaseItemStockBatchNumber(item).toLowerCase()}`;
}

function buildStockBatchPayloadFromPurchaseItem(
  item: PurchaseInvoiceItem,
  quantity: number,
  invoiceDate?: Date | unknown
): Record<string, unknown> {
  const stockBatchNumber = purchaseItemStockBatchNumber(item);
  const invoiceBatch = String(item.batchNumber || '').trim();
  const receivedBatch = String(item.receivedBatchNumber || '').trim();
  const batchData: Record<string, unknown> = {
    batchNumber: stockBatchNumber,
    quantity,
    purchasePrice: item.purchasePrice || 0,
  };
  attachLandedCostToBatchData(batchData, item);
  if (item.mfgDate) {
    batchData.mfgDate = item.mfgDate instanceof Date ? item.mfgDate : new Date(item.mfgDate);
  }
  if (item.expiryDate) {
    batchData.expiryDate =
      item.expiryDate instanceof Date ? item.expiryDate : new Date(item.expiryDate);
  }
  if (invoiceDate) {
    batchData.purchaseDate =
      invoiceDate instanceof Date ? invoiceDate : new Date(invoiceDate as string | number | Date);
  }
  if (item.mrp !== undefined && item.mrp !== null) {
    const mrp = typeof item.mrp === 'number' ? item.mrp : parseFloat(String(item.mrp));
    if (!isNaN(mrp)) batchData.mrp = mrp;
  }
  if (item.discountPercentage !== undefined && item.discountPercentage !== null) {
    const d =
      typeof item.discountPercentage === 'number'
        ? item.discountPercentage
        : parseFloat(String(item.discountPercentage));
    if (!isNaN(d)) batchData.discountPercentage = d;
  }
  attachStandardDiscountToBatchData(batchData, item);
  if (
    item.schemePaidQty != null &&
    item.schemeFreeQty != null
  ) {
    const sp =
      typeof item.schemePaidQty === 'number'
        ? item.schemePaidQty
        : parseFloat(String(item.schemePaidQty));
    const sf =
      typeof item.schemeFreeQty === 'number'
        ? item.schemeFreeQty
        : parseFloat(String(item.schemeFreeQty));
    if (!isNaN(sp) && !isNaN(sf) && sp > 0 && sf > 0) {
      batchData.schemePaidQty = Math.floor(sp);
      batchData.schemeFreeQty = Math.floor(sf);
    }
  }
  if (item.nonReturnable === true) {
    batchData.nonReturnable = true;
  } else if (item.nonReturnable === false) {
    batchData.nonReturnable = false;
  }
  if (item.nrxDrug === true) {
    batchData.nrxDrug = true;
  }
  if (receivedBatch && invoiceBatch && receivedBatch.toLowerCase() !== invoiceBatch.toLowerCase()) {
    batchData.invoiceBatchNumber = invoiceBatch;
  }
  return batchData;
}

/**
 * Apply inventory deltas between previous and new PI lines (qty + free).
 * Net by medicine+batch so stock stays aligned after admin edits.
 */
export async function syncStockForPurchaseInvoiceEdit(
  oldItems: PurchaseInvoiceItem[],
  newItems: PurchaseInvoiceItem[],
  invoiceDate?: Date | unknown,
  onProgress?: (progress: CreatePurchaseInvoiceProgress) => void
): Promise<string[]> {
  type Agg = { qty: number; sample: PurchaseInvoiceItem };
  const oldMap = new Map<string, Agg>();
  const newMap = new Map<string, Agg>();

  for (const item of oldItems) {
    if (!item.medicineId || !item.batchNumber) continue;
    const key = purchaseStockLineKey(item);
    const prev = oldMap.get(key);
    const qty = purchaseLinePhysicalQty(item);
    if (prev) prev.qty += qty;
    else oldMap.set(key, { qty, sample: item });
  }
  for (const item of newItems) {
    if (!item.medicineId || !item.batchNumber) continue;
    const key = purchaseStockLineKey(item);
    const prev = newMap.get(key);
    const qty = purchaseLinePhysicalQty(item);
    if (prev) prev.qty += qty;
    else newMap.set(key, { qty, sample: item });
  }

  const keys = new Set([...oldMap.keys(), ...newMap.keys()]);
  const errors: string[] = [];
  let done = 0;
  const total = Math.max(1, keys.size);
  onProgress?.({ phase: 'updating_stock', current: 0, total });

  // Group deltas by medicine so each SKU is one soft-reduce + one upsert write (in parallel across SKUs).
  type MedDelta = {
    medicineId: string;
    reduces: Array<{ batchNumber: string; quantity: number; sample: PurchaseInvoiceItem }>;
    upserts: Array<{
      mode: 'addQty' | 'set';
      batch: Record<string, unknown>;
      sample: PurchaseInvoiceItem;
    }>;
  };
  const byMedicine = new Map<string, MedDelta>();

  for (const key of keys) {
    const oldAgg = oldMap.get(key);
    const newAgg = newMap.get(key);
    const oldQty = oldAgg?.qty ?? 0;
    const newQty = newAgg?.qty ?? 0;
    const delta = newQty - oldQty;
    const sample = newAgg?.sample || oldAgg?.sample;
    if (!sample?.medicineId || !sample.batchNumber) {
      done += 1;
      continue;
    }
    const stockBatchNumber = purchaseItemStockBatchNumber(sample);
    if (!stockBatchNumber) {
      done += 1;
      continue;
    }

    let entry = byMedicine.get(sample.medicineId);
    if (!entry) {
      entry = { medicineId: sample.medicineId, reduces: [], upserts: [] };
      byMedicine.set(sample.medicineId, entry);
    }

    if (delta < 0) {
      entry.reduces.push({
        batchNumber: stockBatchNumber,
        quantity: -delta,
        sample,
      });
    } else if (delta > 0) {
      entry.upserts.push({
        mode: 'addQty',
        batch: buildStockBatchPayloadFromPurchaseItem(sample, delta, invoiceDate),
        sample,
      });
    } else if (newAgg) {
      // Same qty — refresh batch metadata only (add 0), do not overwrite on-hand stock.
      entry.upserts.push({
        mode: 'addQty',
        batch: buildStockBatchPayloadFromPurchaseItem(sample, 0, invoiceDate),
        sample,
      });
    } else {
      done += 1;
    }
  }

  // One medicine at a time so concurrent batch commits do not crash the Firestore client.
  for (const entry of byMedicine.values()) {
    await (async () => {
      const labelOf = (sample: PurchaseInvoiceItem, batchNumber: string) =>
        `${sample.medicineName || sample.medicineId} / ${batchNumber}`;

      onProgress?.({
        phase: 'updating_stock',
        current: done,
        total,
        medicineName: entry.reduces[0]?.sample.medicineName || entry.upserts[0]?.sample.medicineName,
        batchNumber:
          entry.reduces[0]?.batchNumber ||
          String(entry.upserts[0]?.batch.batchNumber || ''),
      });

      try {
        if (entry.reduces.length > 0) {
          const softResults = await reduceStockBatchesFromMedicineSoft(
            entry.medicineId,
            entry.reduces.map((r) => ({
              batchNumber: r.batchNumber,
              quantity: r.quantity,
            }))
          );
          for (let i = 0; i < softResults.length; i++) {
            const r = softResults[i];
            const sample = entry.reduces[i]?.sample;
            if (r.shortfall > 0 && sample) {
              errors.push(
                `${labelOf(sample, r.batchNumber)}: ` +
                  `could only reduce ${r.reduced} of ${entry.reduces[i].quantity} (available ${r.available}). Invoice qty still saved.`
              );
            }
          }
        }

        if (entry.upserts.length > 0) {
          await addStockBatchesToMedicine(
            entry.medicineId,
            entry.upserts.map((u) => u.batch as any),
            'addQty'
          );
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const sample =
          entry.reduces[0]?.sample || entry.upserts[0]?.sample;
        const batchNumber =
          entry.reduces[0]?.batchNumber ||
          String(entry.upserts[0]?.batch.batchNumber || '');
        errors.push(
          `${sample ? labelOf(sample, batchNumber) : entry.medicineId}: ${msg}`
        );
      }

      done += entry.reduces.length + entry.upserts.length;
      onProgress?.({
        phase: 'updating_stock',
        current: Math.min(done, total),
        total,
      });
    })();
  }

  return errors;
}

/**
 * Update an existing purchase invoice and sync inventory to match the new lines.
 * Invoice is always saved; stock sync is best-effort (warnings returned if partial).
 */
export const updatePurchaseInvoiceWithStock = async (
  invoiceId: string,
  invoiceData: Partial<PurchaseInvoice> & { items: PurchaseInvoiceItem[] },
  onProgress?: (progress: CreatePurchaseInvoiceProgress) => void
): Promise<{ stockSyncErrors: string[] }> => {
  const existing = await getPurchaseInvoiceById(invoiceId);
  if (!existing) {
    throw new Error('Invoice not found');
  }

  if (
    invoiceData.invoiceNumber &&
    invoiceData.invoiceNumber.trim() !== (existing.invoiceNumber || '').trim()
  ) {
    const isUnique = await checkInvoiceNumberUnique(invoiceData.invoiceNumber.trim(), invoiceId);
    if (!isUnique) {
      throw new Error('Invoice Number already exists');
    }
  }

  onProgress?.({
    phase: 'saving_invoice',
    current: 0,
    total: invoiceData.items.length,
  });

  await updatePurchaseInvoice(invoiceId, invoiceData);

  onProgress?.({
    phase: 'updating_stock',
    current: 0,
    total: Math.max(1, invoiceData.items.length),
  });

  const invoiceDate = invoiceData.invoiceDate ?? existing.invoiceDate;
  const stockSyncErrors = await syncStockForPurchaseInvoiceEdit(
    existing.items || [],
    invoiceData.items,
    invoiceDate,
    onProgress
  );

  try {
    await syncLastPurchasePricesForInvoice({
      invoiceId,
      invoiceDate,
      items: invoiceData.items,
      previousItems: existing.items || [],
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stockSyncErrors.push(`Last purchase price was not updated on the product: ${msg}`);
  }

  await syncOpenOrderPurchaseAvailabilitySafe([
    ...(existing.items || []).map((item) => item.medicineId),
    ...invoiceData.items.map((item) => item.medicineId),
  ]);

  onProgress?.({
    phase: 'done',
    current: invoiceData.items.length,
    total: Math.max(1, invoiceData.items.length),
  });

  return { stockSyncErrors };
};

/**
 * Delete a purchase bill and remove the stock it added (qty + free qty per batch).
 * Uses soft reduce so already-sold units are skipped; remaining on-hand is reverted.
 */
export const deletePurchaseInvoice = async (
  invoiceId: string
): Promise<{ stockSyncErrors: string[] }> => {
  const existing = await getPurchaseInvoiceById(invoiceId);
  if (!existing) {
    throw new Error('Invoice not found');
  }

  const stockSyncErrors = await syncStockForPurchaseInvoiceEdit(
    existing.items || [],
    [],
    existing.invoiceDate
  );

  await deleteDoc(doc(db, 'purchaseInvoices', invoiceId));

  try {
    await refreshLastPurchasePricesAfterInvoiceDeleted(invoiceId, existing.items || []);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stockSyncErrors.push(`Last purchase price was not restored on the product: ${msg}`);
  }

  await syncOpenOrderPurchaseAvailabilitySafe((existing.items || []).map((item) => item.medicineId));

  return { stockSyncErrors };
};

export const updatePurchaseInvoicePayment = async (
  invoiceId: string,
  paymentStatus: 'Paid' | 'Unpaid' | 'Partial',
  paymentMethod?: 'Cash' | 'Online',
  paidAmount?: number,
  paymentDate?: Date,
  transactionId?: string
) => {
  const invoiceRef = doc(db, 'purchaseInvoices', invoiceId);
  const snap = await getDoc(invoiceRef);
  const existing = snap.exists() ? snap.data() : null;
  const total = typeof existing?.totalAmount === 'number' ? existing.totalAmount : 0;
  const prevPaid = typeof existing?.paidAmount === 'number' ? existing.paidAmount : 0;

  const updateData: Record<string, unknown> = { paymentStatus };
  if (paymentMethod) {
    updateData.paymentMethod = paymentMethod;
  }
  if (paidAmount !== undefined) {
    updateData.paidAmount = paidAmount;
  }
  if (paymentStatus === 'Paid' && paidAmount === undefined) {
    updateData.paidAmount = total;
  }
  if (paymentStatus === 'Unpaid') {
    updateData.paymentMethod = deleteField();
    updateData.paidAmount = 0;
    updateData.paidAt = deleteField();
    updateData.payments = deleteField();
    updateData.transactionId = deleteField();
  } else {
    if (transactionId !== undefined) {
      updateData.transactionId = transactionId || null;
    }
    const nextPaid =
      paymentStatus === 'Paid'
        ? paidAmount ?? total
        : paidAmount ?? prevPaid;
    const creditAmount = Math.max(0, nextPaid - prevPaid);
    if (creditAmount > 0) {
      const when = paymentDate ?? new Date();
      const existingPayments = mapVendorPayments(existing?.payments) ?? [];
      const voucher: VendorInvoicePayment = {
        id: `vip-${Date.now()}`,
        amount: creditAmount,
        paymentDate: when,
        paymentMethod: paymentMethod || (existing?.paymentMethod as VendorInvoicePayment['paymentMethod']),
        transactionId: transactionId || undefined,
      };
      updateData.payments = [
        ...existingPayments,
        {
          ...voucher,
          paymentDate: Timestamp.fromDate(when),
        },
      ];
      updateData.paidAt = Timestamp.fromDate(when);
    }
  }
  await updateDoc(invoiceRef, updateData);
};

export const updateStockForExistingInvoice = async (invoiceId: string) => {
  const invoice = await getPurchaseInvoiceById(invoiceId);
  if (!invoice) {
    throw new Error('Invoice not found');
  }

  const stockUpdateErrors: string[] = [];

  const itemsByMedicine = new Map<string, typeof invoice.items>();

  for (const item of invoice.items) {
    if (!item.medicineId) continue;

    if (!itemsByMedicine.has(item.medicineId)) {
      itemsByMedicine.set(item.medicineId, []);
    }
    itemsByMedicine.get(item.medicineId)!.push(item);
  }

  for (const [medicineId, items] of itemsByMedicine) {
    await (async () => {
      const batchPayloads: Array<Record<string, unknown>> = [];
      const labels: string[] = [];

      for (const item of items) {
        try {
          if (!item.batchNumber) {
            throw new Error('Batch number is missing');
          }
          const totalQuantity = item.quantity + (item.freeQuantity || 0);
          if (!totalQuantity || totalQuantity <= 0) {
            throw new Error('Invalid quantity');
          }

          batchPayloads.push(
            buildStockBatchPayloadFromPurchaseItem(item, totalQuantity, invoice.invoiceDate)
          );
          labels.push(
            `${item.medicineName || medicineId} / ${purchaseItemStockBatchNumber(item)}`
          );
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          stockUpdateErrors.push(
            `Failed to update stock for ${item.medicineName || medicineId} (${medicineId}): ${msg}`
          );
        }
      }

      if (!batchPayloads.length) return;

      try {
        console.log(
          `Updating stock for existing invoice - medicine ${medicineId} with ${batchPayloads.length} batch(es)`
        );
        await addStockBatchesToMedicine(medicineId, batchPayloads as any);
        console.log(`✓ Stock updated successfully for medicine ${medicineId}`);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        for (const label of labels) {
          stockUpdateErrors.push(`Failed to update stock for ${label}: ${msg}`);
        }
      }
    })();
  }

  const totalItems = invoice.items.length;
  const successful = totalItems - stockUpdateErrors.length;
  const failed = stockUpdateErrors.length;

  console.log(`Stock update summary for invoice ${invoiceId}: ${successful} successful, ${failed} failed`);

  if (stockUpdateErrors.length > 0) {
    throw new Error(
      `Failed to update stock for ${stockUpdateErrors.length} item(s): ${stockUpdateErrors.join('; ')}`
    );
  }

  return { successful, failed };
};

export const updateStockForAllExistingInvoices = async () => {
  const invoices = await getAllPurchaseInvoices();
  const results = [];
  
  for (const invoice of invoices) {
    try {
      const result = await updateStockForExistingInvoice(invoice.id);
      results.push({ invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, ...result });
    } catch (error: any) {
      results.push({ 
        invoiceId: invoice.id, 
        invoiceNumber: invoice.invoiceNumber, 
        successful: 0, 
        failed: invoice.items.length,
        error: error.message 
      });
    }
  }
  
  return results;
};

