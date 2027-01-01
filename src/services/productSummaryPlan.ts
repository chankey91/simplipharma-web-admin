import { addDoc, collection, db, doc, serverTimestamp, setDoc, updateDoc, writeBatch } from './firebase';
import { getOpenPurchaseLists, getPurchaseListItems, type PurchaseListItem } from './purchaseLists';
import { getAllVendors } from './vendors';
import type { ProductSummaryRow, ProductSummaryVendorSlot } from '../utils/export';
import type { ProductSummaryExcelRow } from '../utils/productSummaryExcel';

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

function vendorQueueNames(
  deals: Array<{ vendorName?: string }> | undefined
): string[] {
  return (deals || [])
    .map((deal) => String(deal.vendorName || '').trim().toLowerCase())
    .filter(Boolean);
}

function sameVendorQueue(
  existing: Array<{ vendorName?: string }> | undefined,
  next: Array<{ vendorName?: string }>
): boolean {
  const left = vendorQueueNames(existing);
  const right = vendorQueueNames(next);
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function slotsFromNames(
  names: string[],
  vendorIdByName: Map<string, string>
): ProductSummaryVendorSlot[] {
  return names
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((vendorName) => ({
      vendorId: vendorIdByName.get(vendorName.toLowerCase()) || '',
      vendorName,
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

/** Prefer P1–P5 already on the open purchase list so a re-download keeps edited vendors. */
export async function overlayOpenPurchaseListVendors(
  rows: ProductSummaryRow[]
): Promise<Array<ProductSummaryRow & { vendorNames?: string[] }>> {
  try {
    const open = sortOpenListsLikePurchaseApp(await getOpenPurchaseLists());
    if (!open[0]?.id) return rows;
    const items = await getPurchaseListItems(open[0].id);
    const byKey = new Map<string, PurchaseListItem>();
    for (const item of items) {
      byKey.set(itemKey(item), item);
      if (item.medicineName) byKey.set(`name:${item.medicineName.trim().toLowerCase()}`, item);
    }
    return rows.map((row) => {
      const match = byKey.get(row.key) || byKey.get(`name:${row.medicineName.trim().toLowerCase()}`);
      const vendorNames = (match?.deals || [])
        .map((deal) => String(deal.vendorName || '').trim())
        .filter(Boolean)
        .slice(0, 5);
      return vendorNames.length > 0 ? { ...row, vendorNames } : row;
    });
  } catch (error) {
    console.warn('Product summary: could not load purchase-list vendors', error);
    return rows;
  }
}

/** Match Excel P1–P5 onto summary rows by Product ID, then medicine name. */
export async function applyProductSummaryExcelVendors(
  rows: ProductSummaryRow[],
  excelRows: ProductSummaryExcelRow[]
): Promise<{ rows: ProductSummaryPlanRow[]; matched: number; unmatchedExcel: number }> {
  const vendors = await getAllVendors();
  const vendorIdByName = new Map<string, string>();
  for (const vendor of vendors) {
    const name = String(vendor.vendorName || '').trim();
    if (name) vendorIdByName.set(name.toLowerCase(), vendor.id);
  }

  const byProductId = new Map<string, ProductSummaryExcelRow>();
  const byName = new Map<string, ProductSummaryExcelRow>();
  for (const excelRow of excelRows) {
    if (excelRow.productId) byProductId.set(excelRow.productId.toLowerCase(), excelRow);
    if (excelRow.medicineName) byName.set(excelRow.medicineName.toLowerCase(), excelRow);
  }

  const used = new Set<ProductSummaryExcelRow>();
  let matched = 0;
  const planRows = rows.map((row) => {
    const excel =
      (row.productId && byProductId.get(row.productId.toLowerCase())) ||
      byName.get(row.medicineName.trim().toLowerCase());
    if (excel) {
      used.add(excel);
      matched += 1;
    }
    const names = excel ? excel.vendorNames : row.suggestedVendorNames;
    return {
      ...row,
      vendors: slotsFromNames(names, vendorIdByName),
    };
  });

  return {
    rows: planRows,
    matched,
    unmatchedExcel: excelRows.filter((row) => !used.has(row)).length,
  };
}

/**
 * Write P1–P5 vendor choices onto the open purchase list for the purchase app.
 * Fully found lines stay complete. Found quantity is kept. Leftover follows the new P1
 * only when the vendor queue actually changed.
 */
export async function submitProductSummaryVendorPlan(args: {
  rows: ProductSummaryPlanRow[];
  fromDate: string;
  toDate: string;
  createdBy: string;
}): Promise<{ listId: string; updated: number; created: number; skippedComplete: number }> {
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
  let skippedComplete = 0;
  const chunkSize = 400;
  for (let i = 0; i < args.rows.length; i += chunkSize) {
    const batch = writeBatch(db);
    let writes = 0;
    for (const row of args.rows.slice(i, i + chunkSize)) {
      const match = byKey.get(row.key) || byKey.get(`name:${row.medicineName.trim().toLowerCase()}`);
      const foundQty =
        match && match.foundQty !== null && match.foundQty !== undefined
          ? Math.max(0, Math.floor(Number(match.foundQty) || 0))
          : 0;
      const remainingQty = Math.max(0, row.totalQty - foundQty);
      if (match && remainingQty <= 0) {
        skippedComplete += 1;
        continue;
      }
      const deals = dealsFromVendors(row.vendors, remainingQty || row.totalQty);
      const keepQueue = Boolean(match && sameVendorQueue(match.deals, deals));
      const currentVendorIndex = keepQueue
        ? typeof match?.currentVendorIndex === 'number'
          ? Math.max(0, Math.floor(match.currentVendorIndex))
          : deals.length > 0
            ? 0
            : deals.length
        : deals.length > 0 && remainingQty > 0
          ? 0
          : deals.length;
      const remainingClosed = keepQueue
        ? Boolean(match?.remainingClosed) && remainingQty > 0
        : remainingQty <= 0;
      const assignedDeal = deals[Math.min(currentVendorIndex, Math.max(deals.length - 1, 0))];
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
        currentVendorIndex,
        vendorAttempts: match?.vendorAttempts || [],
        remainingClosed,
        assignedVendorId: keepQueue
          ? match?.assignedVendorId || assignedDeal?.vendorId || ''
          : deals[0]?.vendorId || '',
        assignedVendorName: keepQueue
          ? match?.assignedVendorName || assignedDeal?.vendorName || ''
          : deals[0]?.vendorName || '',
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
          foundQty: foundQty || null,
          status: remainingQty <= 0 ? 'found' : 'pending',
          createdAt: serverTimestamp(),
        });
        created += 1;
      }
      writes += 1;
    }
    if (writes > 0) await batch.commit();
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

  return { listId, updated, created, skippedComplete };
}

export async function loadOpenPurchaseListItems(): Promise<PurchaseListItem[]> {
  const open = await getOpenPurchaseLists();
  if (!open[0]?.id) return [];
  return getPurchaseListItems(open[0].id);
}
