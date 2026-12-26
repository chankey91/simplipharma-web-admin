import {
  collection,
  getDocs,
  getDoc,
  doc,
  query,
  where,
  orderBy,
  onSnapshot,
  updateDoc,
  serverTimestamp,
  db,
  functions,
  auth,
} from './firebase';
import { httpsCallable } from 'firebase/functions';
import type { PurchaseItemStatus } from '../utils/purchaseListStatus';

export type PurchaseListStatus = 'open' | 'confirmed' | 'superseded';

export interface PurchaseList {
  id: string;
  fromDate: string;
  toDate: string;
  status: PurchaseListStatus;
  createdBy: string;
  source?: string;
  createdAt?: unknown;
  publishedAt?: unknown;
  confirmedAt?: unknown;
  confirmedBy?: string;
  supersededAt?: unknown;
  invoiceFileUrl?: string;
  invoiceFileName?: string;
  invoiceUploadedAt?: unknown;
  itemCount?: number;
  totalQtyNeeded?: number;
  pendingOrderCount?: number;
  eliminatedCount?: number;
  reducedCount?: number;
}

export interface PurchaseListItem {
  id: string;
  medicineId: string;
  medicineName: string;
  manufacturer: string;
  totalQty: number;
  grossQty?: number;
  coveredQty?: number;
  orderCount: number;
  orderNumbers: string[];
  orderIds?: string[];
  /** Product-demand docs whose retailer photo belongs on this row. */
  productDemandIds?: string[];
  status: PurchaseItemStatus;
  foundQty: number | null;
  remainingQty?: number;
  currentVendorIndex?: number;
  remainingClosed?: boolean;
  assignedVendorId?: string;
  assignedVendorName?: string;
  vendorAttempts?: Array<{
    vendorId: string;
    vendorName: string;
    priority: string;
    foundQty: number;
  }>;
  deals?: Array<{
    priority: string;
    vendorId: string;
    vendorName: string;
    productName: string;
    pack?: string;
    stockQty: number;
    rate?: number | null;
    effectiveRate?: number | null;
    scheme?: string;
    coversNeed?: boolean;
    preference?: number | null;
  }>;
  remark?: string;
  updatedBy?: string;
  updatedAt?: unknown;
}

export type PublishPurchaseListNetResult = {
  listId: string | null;
  itemCount: number;
  totalQtyNeeded: number;
  pendingOrderCount: number;
  eliminatedCount: number;
  reducedCount: number;
  supersededOpenLists: number;
  fromDate: string;
  toDate: string;
  message: string;
};

/**
 * Publish net remaining need for a day (default today IST).
 * Subtracts purchase-officer foundQty from prior lists; supersedes open lists.
 */
export async function publishPurchaseListNet(args?: {
  dateStr?: string;
  fromDate?: string;
  toDate?: string;
}): Promise<PublishPurchaseListNetResult> {
  const fn = httpsCallable<
    { dateStr?: string; fromDate?: string; toDate?: string },
    PublishPurchaseListNetResult
  >(functions, 'publishPurchaseListNet');
  const result = await fn(args || {});
  return result.data;
}

/** Publish for a date range (manual admin). Uses cloud function net logic. */
export async function publishPurchaseList(args: {
  orders: unknown[];
  fromDate: string;
  toDate: string;
}): Promise<{
  listId: string;
  itemCount: number;
  eliminatedCount?: number;
  reducedCount?: number;
  message?: string;
}> {
  const result = await publishPurchaseListNet({
    fromDate: args.fromDate,
    toDate: args.toDate,
  });
  if (!result.listId && result.itemCount === 0) {
    throw new Error(result.message || 'Nothing to publish');
  }
  return {
    listId: result.listId || '',
    itemCount: result.itemCount,
    eliminatedCount: result.eliminatedCount,
    reducedCount: result.reducedCount,
    message: result.message,
  };
}

export async function getPurchaseLists(): Promise<PurchaseList[]> {
  const snap = await getDocs(query(collection(db, 'purchaseLists'), orderBy('publishedAt', 'desc')));
  return snap.docs.map(
    (d) =>
      ({
        id: d.id,
        ...d.data(),
      }) as PurchaseList
  );
}

export async function getOpenPurchaseLists(): Promise<PurchaseList[]> {
  const snap = await getDocs(query(collection(db, 'purchaseLists'), where('status', '==', 'open')));
  const lists = snap.docs.map(
    (d) =>
      ({
        id: d.id,
        ...d.data(),
      }) as PurchaseList
  );
  lists.sort((a, b) => {
    const ta = (a.publishedAt as { toMillis?: () => number })?.toMillis?.() ?? 0;
    const tb = (b.publishedAt as { toMillis?: () => number })?.toMillis?.() ?? 0;
    return tb - ta;
  });
  return lists;
}

export async function getPurchaseListById(listId: string): Promise<PurchaseList | null> {
  const snap = await getDoc(doc(db, 'purchaseLists', listId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() } as PurchaseList;
}

export async function getPurchaseListItems(listId: string): Promise<PurchaseListItem[]> {
  const snap = await getDocs(collection(db, 'purchaseLists', listId, 'items'));
  return snap.docs.map(
    (d) =>
      ({
        id: d.id,
        ...d.data(),
      }) as PurchaseListItem
  );
}

export function subscribeOpenPurchaseLists(
  onData: (lists: PurchaseList[]) => void,
  onError?: (error: Error) => void
): () => void {
  return onSnapshot(
    query(collection(db, 'purchaseLists'), where('status', '==', 'open')),
    (snap) => {
      const lists = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as PurchaseList);
      lists.sort((a, b) => String(b.toDate || '').localeCompare(String(a.toDate || '')));
      onData(lists);
    },
    (error) => onError?.(error)
  );
}

export function subscribePurchaseListItems(
  listId: string,
  onData: (items: PurchaseListItem[]) => void,
  onError?: (error: Error) => void
): () => void {
  return onSnapshot(
    collection(db, 'purchaseLists', listId, 'items'),
    (snap) => {
      onData(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as PurchaseListItem));
    },
    (error) => onError?.(error)
  );
}

export function itemRemainingNeed(item: PurchaseListItem): number {
  if (typeof item.remainingQty === 'number') return Math.max(0, Math.floor(item.remainingQty));
  return Math.max(0, Math.floor(item.totalQty || 0) - Math.floor(item.foundQty || 0));
}

export function itemIsRemaining(item: PurchaseListItem): boolean {
  if (itemRemainingNeed(item) <= 0) return false;
  const deals = (item.deals || []).filter((deal) => String(deal.vendorName || '').trim());
  if (deals.length === 0) return true;
  const index =
    typeof item.currentVendorIndex === 'number' ? Math.floor(item.currentVendorIndex) : 0;
  return index >= deals.length;
}

/** Send a leftover line back to the purchase app under a new vendor. */
export async function assignRemainingItemVendor(
  listId: string,
  item: PurchaseListItem,
  vendor: { id: string; vendorName: string }
): Promise<void> {
  const deals = [...(item.deals || [])];
  deals.push({
    priority: `P${deals.length + 1}`,
    vendorId: vendor.id,
    vendorName: vendor.vendorName.trim(),
    productName: item.medicineName,
    pack: '',
    stockQty: 0,
    rate: null,
    effectiveRate: null,
    scheme: '',
    coversNeed: false,
    preference: deals.length + 1,
  });
  await updateDoc(doc(db, 'purchaseLists', listId, 'items', item.id), {
    deals,
    currentVendorIndex: deals.length - 1,
    assignedVendorId: vendor.id,
    assignedVendorName: vendor.vendorName.trim(),
    remainingClosed: false,
    status: 'pending',
    updatedBy: auth.currentUser?.uid || 'admin',
    updatedAt: serverTimestamp(),
  });
}
