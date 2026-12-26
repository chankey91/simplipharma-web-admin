import { addDoc, collection, db, doc, serverTimestamp, setDoc, updateDoc, writeBatch } from './firebase';
import { getOpenPurchaseLists, getPurchaseListItems, type PurchaseListItem } from './purchaseLists';
import type { ProductSummaryRow, ProductSummaryVendorSlot } from '../utils/export';

const PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'] as const;

export type ProductSummaryPlanRow = ProductSummaryRow & {
  vendors: ProductSummaryVendorSlot[];
};

function itemKey(item: { medicineId?: string; medicineName?: string }): string {
  if (item.medicineId?.trim()) return `med:${item.medicineId.trim()}`;
  return `name:${String(item.medicineName || '')
    .trim()
    .toLowerCase()}`;
}

function dealsFromVendors(vendors: ProductSummaryVendorSlot[], needQty: number) {
  return vendors
    .filter((vendor) => vendor.vendorName.trim())
    .slice(0, 5)
    .map((vendor, index) => ({
      priority: PRIORITIES[index],
      vendorId: vendor.vendorId || '',
      vendorName: vendor.vendorName.trim(),
      productName: '',
      pack: '',
      stockQty: 0,
      rate: null,
      effectiveRate: null,
      scheme: '',
      coversNeed: false,
      preference: index + 1,
      needQty,
    }));
}

function sortOpenListsLikePurchaseApp<T extends { toDate?: string; source?: string; publishedAt?: unknown }>(
  lists: T[]
): T[] {
  return [...lists].sort((a, b) => {
    const byDate = String(b.toDate || '').localeCompare(String(a.toDate || ''));
    if (byDate !== 0) return byDate;
    return String(b.source || '').localeCompare(String(a.source || ''));
  });
}

async function ensureOpenList(args: {
  fromDate: string;
  toDate: string;
  createdBy: string;
  itemCount: number;
  totalQtyNeeded: number;
}): Promise<string> {
  const open = sortOpenListsLikePurchaseApp(await getOpenPurchaseLists());
  if (open[0]?.id) {
    await updateDoc(doc(db, 'purchaseLists', open[0].id), {
      fromDate: args.fromDate,
      toDate: args.toDate,
      source: 'manual-admin',
      lastMergeSource: 'manual-admin',
      publishedAt: serverTimestamp(),
      itemCount: args.itemCount,
      totalQtyNeeded: args.totalQtyNeeded,
      updatedAt: serverTimestamp(),
    });
    for (const extra of open.slice(1)) {
      await updateDoc(doc(db, 'purchaseLists', extra.id), {
        status: 'superseded',
        supersededAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    return open[0].id;
  }
  const ref = await addDoc(collection(db, 'purchaseLists'), {
    fromDate: args.fromDate,
    toDate: args.toDate,
    status: 'open',
    createdBy: args.createdBy,
    source: 'manual-admin',
    createdAt: serverTimestamp(),
    publishedAt: serverTimestamp(),
    itemCount: args.itemCount,
    totalQtyNeeded: args.totalQtyNeeded,
  });
  return ref.id;
}

/** Write P1–P5 vendor choices onto the open purchase list for the purchase app. */
export async function submitProductSummaryVendorPlan(args: {
  rows: ProductSummaryPlanRow[];
  fromDate: string;
  toDate: string;
  createdBy: string;
}): Promise<{ listId: string; updated: number; created: number }> {
  if (args.rows.length === 0) throw new Error('No product rows to submit');
  const totalQtyNeeded = args.rows.reduce((sum, row) => sum + (row.totalQty || 0), 0);
  const listId = await ensureOpenList({
    fromDate: args.fromDate,
    toDate: args.toDate,
    createdBy: args.createdBy,
    itemCount: args.rows.length,
    totalQtyNeeded,
  });
  const existing = await getPurchaseListItems(listId);
  const byKey = new Map<string, PurchaseListItem>();
  for (const item of existing) {
    byKey.set(itemKey(item), item);
    if (item.medicineName) byKey.set(`name:${item.medicineName.trim().toLowerCase()}`, item);
  }

  let updated = 0;
  let created = 0;
  const chunkSize = 400;
  for (let i = 0; i < args.rows.length; i += chunkSize) {
    const batch = writeBatch(db);
    for (const row of args.rows.slice(i, i + chunkSize)) {
      const match = byKey.get(row.key) || byKey.get(`name:${row.medicineName.trim().toLowerCase()}`);
      const foundQty =
        match && match.foundQty !== null && match.foundQty !== undefined
          ? Math.max(0, Math.floor(Number(match.foundQty) || 0))
          : null;
      const remainingQty = Math.max(0, row.totalQty - (foundQty || 0));
      const deals = dealsFromVendors(row.vendors, remainingQty || row.totalQty);
      const payload = {
        medicineId: row.medicineId,
        medicineName: row.medicineName,
        manufacturer: row.manufacturer,
        totalQty: row.totalQty,
        remainingQty,
        orderCount: row.orderIds.length,
        orderNumbers: row.orderNumbers,
        orderIds: row.orderIds,
        deals,
        currentVendorIndex: deals.length > 0 && remainingQty > 0 ? 0 : deals.length,
        vendorAttempts: match?.vendorAttempts || [],
        remainingClosed: remainingQty <= 0,
        assignedVendorId: deals[0]?.vendorId || '',
        assignedVendorName: deals[0]?.vendorName || '',
        updatedAt: serverTimestamp(),
        updatedBy: args.createdBy,
      };
      if (match) {
        batch.update(doc(db, 'purchaseLists', listId, 'items', match.id), payload);
        updated += 1;
      } else {
        const itemRef = doc(collection(db, 'purchaseLists', listId, 'items'));
        batch.set(itemRef, {
          ...payload,
          foundQty,
          status: remainingQty <= 0 ? 'found' : 'pending',
          createdAt: serverTimestamp(),
        });
        created += 1;
      }
    }
    await batch.commit();
  }

  await setDoc(
    doc(db, 'purchaseLists', listId),
    {
      itemCount: Math.max(existing.length, args.rows.length),
      totalQtyNeeded,
      vendorPlanSubmittedAt: serverTimestamp(),
      vendorPlanSubmittedBy: args.createdBy,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );

  return { listId, updated, created };
}

export async function loadOpenPurchaseListItems(): Promise<PurchaseListItem[]> {
  const open = await getOpenPurchaseLists();
  if (!open[0]?.id) return [];
  return getPurchaseListItems(open[0].id);
}
