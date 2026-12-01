import { PurchaseInvoice } from '../types';
import type { LastRetailerScheme } from './retailerLastScheme';

function toDate(v: unknown): Date {
  if (v instanceof Date && !isNaN(v.getTime())) return v;
  if (v && typeof (v as { toDate?: () => Date }).toDate === 'function') {
    const d = (v as { toDate: () => Date }).toDate();
    if (d instanceof Date && !isNaN(d.getTime())) return d;
  }
  const d = new Date(v as string | number);
  return isNaN(d.getTime()) ? new Date(0) : d;
}

function toNum(v: unknown): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

/** Same shape as retailer last-line history — reused by the hint UI. */
export type LastVendorPurchaseLine = LastRetailerScheme;

function toHintLine(
  inv: PurchaseInvoice,
  item: PurchaseInvoice['items'][number],
  schemePaid: number,
  schemeFree: number,
  hasScheme: boolean
): LastVendorPurchaseLine {
  const discount = toNum(item.discountPercentage);
  const price = toNum(item.purchasePrice ?? item.unitPrice);
  const mrp = toNum(item.mrp);
  const gstRate = toNum(item.gstRate);
  const quantity = toNum(item.quantity);
  const freeQuantity = toNum(item.freeQuantity);
  const batchNumber = (item.batchNumber || '').trim() || undefined;
  const vendorLabel = (inv.vendorName || '').trim();
  return {
    medicineId: (item.medicineId || '').trim(),
    medicineName: item.medicineName,
    schemePaidQty: hasScheme ? schemePaid : undefined,
    schemeFreeQty: hasScheme ? schemeFree : undefined,
    discountPercentage:
      item.discountPercentage !== undefined && item.discountPercentage !== null
        ? discount
        : undefined,
    price: price > 0 ? price : undefined,
    mrp: mrp > 0 ? mrp : undefined,
    gstRate: gstRate > 0 ? gstRate : undefined,
    quantity: quantity > 0 ? quantity : undefined,
    freeQuantity: freeQuantity > 0 ? freeQuantity : undefined,
    batchNumber,
    orderId: inv.id,
    orderDate: toDate(inv.invoiceDate),
    invoiceNumber: vendorLabel
      ? `${inv.invoiceNumber || inv.id} (${vendorLabel})`
      : inv.invoiceNumber,
  };
}

function invoiceTime(inv: PurchaseInvoice): number {
  const invoiceMs = toDate(inv.invoiceDate).getTime();
  if (invoiceMs > 0) return invoiceMs;
  return toDate(inv.createdAt).getTime();
}

/**
 * Oldest purchase line that actually carried a scheme, per medicineId.
 * Used on Order Details fulfill — gift icon shows first time we got a scheme on the item.
 */
export function buildFirstPurchaseSchemeByMedicineId(
  invoices: PurchaseInvoice[]
): Map<string, LastVendorPurchaseLine> {
  const sorted = [...invoices].sort((a, b) => {
    const byDate = invoiceTime(a) - invoiceTime(b);
    if (byDate !== 0) return byDate;
    return (a.id || '').localeCompare(b.id || '');
  });
  const map = new Map<string, LastVendorPurchaseLine>();

  for (const inv of sorted) {
    if (!inv?.id) continue;
    for (const item of inv.items || []) {
      const medicineId = (item.medicineId || '').trim();
      if (!medicineId || map.has(medicineId)) continue;
      const schemePaid = toNum(item.schemePaidQty);
      const schemeFree = toNum(item.schemeFreeQty);
      if (!(schemePaid > 0 && schemeFree > 0)) continue;
      map.set(medicineId, toHintLine(inv, item, schemePaid, schemeFree, true));
    }
  }

  return map;
}

/**
 * Most recent purchase line per medicineId across all vendors
 * (excludes current invoice). Includes scheme, discount, rate, MRP, GST, qty, batch.
 *
 * Pricing comes from the newest line. If that line has no scheme, scheme is backfilled
 * from the most recent older purchase that did carry a scheme.
 */
export function buildLastPurchaseByMedicineId(
  invoices: PurchaseInvoice[],
  excludeInvoiceId?: string
): Map<string, LastVendorPurchaseLine> {
  const sorted = [...invoices].sort(
    (a, b) => toDate(b.invoiceDate).getTime() - toDate(a.invoiceDate).getTime()
  );
  const map = new Map<string, LastVendorPurchaseLine>();
  /** Medicine ids still missing scheme after their newest line was recorded. */
  const needsScheme = new Set<string>();

  for (const inv of sorted) {
    if (!inv?.id) continue;
    if (excludeInvoiceId && inv.id === excludeInvoiceId) continue;

    for (const item of inv.items || []) {
      const medicineId = (item.medicineId || '').trim();
      if (!medicineId) continue;

      const schemePaid = toNum(item.schemePaidQty);
      const schemeFree = toNum(item.schemeFreeQty);
      const hasScheme = schemePaid > 0 && schemeFree > 0;

      const existing = map.get(medicineId);
      if (existing) {
        if (needsScheme.has(medicineId) && hasScheme) {
          existing.schemePaidQty = schemePaid;
          existing.schemeFreeQty = schemeFree;
          needsScheme.delete(medicineId);
        }
        continue;
      }

      const price = toNum(item.purchasePrice ?? item.unitPrice);
      const mrp = toNum(item.mrp);
      const quantity = toNum(item.quantity);
      if (!hasScheme && !(price > 0) && !(mrp > 0) && !(quantity > 0)) continue;

      map.set(medicineId, toHintLine(inv, item, schemePaid, schemeFree, hasScheme));
      if (!hasScheme) needsScheme.add(medicineId);
    }
  }

  return map;
}

export type MedicineNrNrxFlags = {
  nonReturnable: boolean;
  nrxDrug: boolean;
};

/** If this medicine was ever bought as NR and/or NRX, remember those flags. */
export function buildMedicineNrNrxFlags(
  invoices: PurchaseInvoice[]
): Map<string, MedicineNrNrxFlags> {
  const map = new Map<string, MedicineNrNrxFlags>();
  for (const inv of invoices) {
    for (const item of inv.items || []) {
      const medicineId = (item.medicineId || '').trim();
      if (!medicineId) continue;
      if (item.nonReturnable !== true && item.nrxDrug !== true) continue;
      const existing = map.get(medicineId) || { nonReturnable: false, nrxDrug: false };
      if (item.nonReturnable === true) existing.nonReturnable = true;
      if (item.nrxDrug === true) existing.nrxDrug = true;
      map.set(medicineId, existing);
    }
  }
  return map;
}

export function flagsFromStockBatches(
  batches: Array<{ nonReturnable?: boolean; nrxDrug?: boolean }> | undefined
): MedicineNrNrxFlags {
  let nonReturnable = false;
  let nrxDrug = false;
  for (const b of batches || []) {
    if (b.nonReturnable === true) nonReturnable = true;
    if (b.nrxDrug === true) nrxDrug = true;
    if (nonReturnable && nrxDrug) break;
  }
  return { nonReturnable, nrxDrug };
}

/** Prior NR/NRX for a medicine: previous bills, lines on this bill, or existing stock batches. */
export function resolveMedicineNrNrxFlags(opts: {
  medicineId: string;
  fromInvoices?: Map<string, MedicineNrNrxFlags>;
  invoiceItems?: Array<{ medicineId?: string; nonReturnable?: boolean; nrxDrug?: boolean }>;
  stockBatches?: Array<{ nonReturnable?: boolean; nrxDrug?: boolean }>;
}): MedicineNrNrxFlags {
  const medicineId = (opts.medicineId || '').trim();
  const hist = medicineId ? opts.fromInvoices?.get(medicineId) : undefined;
  const fromItems = (opts.invoiceItems || []).filter(
    (i) => (i.medicineId || '').trim() === medicineId
  );
  const fromBatches = flagsFromStockBatches(opts.stockBatches);
  return {
    nonReturnable:
      hist?.nonReturnable === true ||
      fromItems.some((i) => i.nonReturnable === true) ||
      fromBatches.nonReturnable,
    nrxDrug:
      hist?.nrxDrug === true ||
      fromItems.some((i) => i.nrxDrug === true) ||
      fromBatches.nrxDrug,
  };
}

export type BestDiscountVendorPurchase = {
  medicineId: string;
  vendorName: string;
  discountPercentage: number;
  invoiceNumber?: string;
  invoiceDate: Date;
};

/**
 * Per medicineId: purchase line with the highest discountPercentage across all vendors.
 * Ties broken by more recent invoice date.
 */
export function buildBestDiscountVendorByMedicineId(
  invoices: PurchaseInvoice[]
): Map<string, BestDiscountVendorPurchase> {
  const map = new Map<string, BestDiscountVendorPurchase>();

  for (const inv of invoices) {
    if (!inv?.id) continue;
    const vendorName = (inv.vendorName || '').trim() || 'Unknown vendor';
    const invoiceDate = toDate(inv.invoiceDate);
    const invoiceNumber = (inv.invoiceNumber || '').trim() || undefined;

    for (const item of inv.items || []) {
      const medicineId = (item.medicineId || '').trim();
      if (!medicineId) continue;
      if (item.discountPercentage === undefined || item.discountPercentage === null) continue;

      const discountPercentage = toNum(item.discountPercentage);
      if (!(discountPercentage > 0)) continue;

      const existing = map.get(medicineId);
      if (
        !existing ||
        discountPercentage > existing.discountPercentage ||
        (discountPercentage === existing.discountPercentage &&
          invoiceDate.getTime() > existing.invoiceDate.getTime())
      ) {
        map.set(medicineId, {
          medicineId,
          vendorName,
          discountPercentage,
          invoiceNumber,
          invoiceDate,
        });
      }
    }
  }

  return map;
}

export type VendorSuggestion = {
  vendorName: string;
  discount: number;
  stockQty: number;
  /** False when this row has stock but the file did not state a discount. */
  discountKnown?: boolean;
  /** 1 is the first vendor to buy from. Missing means no purchase preference. */
  preference?: number | null;
};

/** Lower rank is chosen first. Vendors with no rank sort after every ranked vendor. */
export function preferenceSortKey(value: number | null | undefined): number {
  if (value == null || !Number.isFinite(value) || value < 1) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

/**
 * Vendors we have purchased this medicine from.
 * Highest discount first, then the more recent bill.
 */
export function buildRankedPurchaseVendorsByMedicineId(
  invoices: PurchaseInvoice[]
): Map<string, VendorSuggestion[]> {
  type Row = { vendorName: string; discount: number; invoiceMs: number };
  const byMedicine = new Map<string, Map<string, Row>>();

  for (const inv of invoices) {
    if (!inv?.id) continue;
    const vendorName = (inv.vendorName || '').trim();
    if (!vendorName) continue;
    const invoiceMs = toDate(inv.invoiceDate).getTime();
    for (const item of inv.items || []) {
      const medicineId = (item.medicineId || '').trim();
      if (!medicineId) continue;
      const discount = toNum(item.discountPercentage);
      const vendors = byMedicine.get(medicineId) || new Map<string, Row>();
      const key = vendorName.toLowerCase();
      const existing = vendors.get(key);
      if (
        !existing ||
        discount > existing.discount ||
        (discount === existing.discount && invoiceMs > existing.invoiceMs)
      ) {
        vendors.set(key, { vendorName, discount, invoiceMs });
      }
      byMedicine.set(medicineId, vendors);
    }
  }

  const out = new Map<string, VendorSuggestion[]>();
  for (const [medicineId, vendors] of byMedicine) {
    const ranked = [...vendors.values()].sort((a, b) => {
      if (b.discount !== a.discount) return b.discount - a.discount;
      return b.invoiceMs - a.invoiceMs;
    });
    out.set(
      medicineId,
      ranked.map((row) => ({
        vendorName: row.vendorName,
        discount: row.discount,
        stockQty: 0,
        discountKnown: true,
      }))
    );
  }
  return out;
}

/**
 * P1–P5. A vendor whose live-stock file lists the product comes first, even when
 * the quantity is 0. Preference 1 is chosen before preference 2 whenever that
 * vendor lists the product. Vendors with no preference follow, ranked by
 * discount, then quantity. Past bills fill any slot still open.
 */
export function suggestVendors(live: VendorSuggestion[], history: VendorSuggestion[]): string[] {
  const byName = new Map<string, VendorSuggestion>();
  for (const row of history) {
    const vendorName = row.vendorName.trim();
    const key = vendorName.toLowerCase();
    if (!key) continue;
    const existing = byName.get(key);
    if (!existing || row.discount > existing.discount) {
      byName.set(key, { vendorName, discount: row.discount, stockQty: 0, discountKnown: true });
    }
  }
  const liveKeys = new Set<string>();
  for (const row of live) {
    const vendorName = row.vendorName.trim();
    const key = vendorName.toLowerCase();
    if (!key) continue;
    liveKeys.add(key);
    const existing = byName.get(key);
    const useLiveDiscount = row.discountKnown !== false;
    byName.set(key, {
      vendorName: vendorName || existing?.vendorName || '',
      discount: useLiveDiscount ? row.discount : existing?.discount ?? row.discount,
      stockQty: row.stockQty,
      discountKnown: useLiveDiscount || existing?.discountKnown === true,
      preference: row.preference ?? null,
    });
  }
  const ranked = [...byName.values()].sort((a, b) => {
    const aListed = liveKeys.has(a.vendorName.trim().toLowerCase());
    const bListed = liveKeys.has(b.vendorName.trim().toLowerCase());
    if (aListed !== bListed) return aListed ? -1 : 1;
    const preferenceA = preferenceSortKey(a.preference);
    const preferenceB = preferenceSortKey(b.preference);
    if (preferenceA !== preferenceB) return preferenceA - preferenceB;
    if (b.discount !== a.discount) return b.discount - a.discount;
    return b.stockQty - a.stockQty;
  });
  const names = ranked.slice(0, 5).map((row) => row.vendorName);
  while (names.length < 5) names.push('');
  return names;
}

/** Excel / UI label: "Vendor — 12%" */
export function formatBestDiscountVendorLabel(
  row: BestDiscountVendorPurchase | undefined | null
): string {
  if (!row) return '—';
  const pct = Number.isInteger(row.discountPercentage)
    ? String(row.discountPercentage)
    : row.discountPercentage.toFixed(2).replace(/\.?0+$/, '');
  return `${row.vendorName} — ${pct}%`;
}

