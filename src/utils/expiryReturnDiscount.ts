import type { Medicine, Order, OrderMedicine } from '../types';

type ExpiryReturnPricedItem = {
  medicineId: string;
  batchNumber: string;
  quantity: number;
  unitRefundPrice: number;
  refundAmount: number;
  billedUnitPrice?: number;
  expiryDiscountPercent?: number;
  paidQuantity?: number;
  freeQuantity?: number;
};

/** Expiry / breakage returns are accepted at this discount off the billed unit rate. */
export const EXPIRY_RETURN_DISCOUNT_PERCENT = 35;

function toPrice(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const n = parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function expiryReturnDiscountedUnitPrice(billedUnitPrice: number): number {
  const billed = Math.max(0, Number(billedUnitPrice) || 0);
  return round2(billed * (1 - EXPIRY_RETURN_DISCOUNT_PERCENT / 100));
}

export function expiryReturnDiscountAmount(billedUnitPrice: number): number {
  const billed = Math.max(0, Number(billedUnitPrice) || 0);
  return round2(billed - expiryReturnDiscountedUnitPrice(billed));
}

export type ExpiryReturnLinePricing = {
  mrp: number;
  purchasePrice: number;
  discountPercentage: number;
  gstRate: number;
  billedUnitPrice: number;
};

function findExpiryOrderLine(
  order: Order | undefined,
  item: { medicineId?: string; batchNumber?: string }
): { line: OrderMedicine; batchNumber: string } | null {
  if (!order) return null;
  const medicineId = String(item.medicineId || '').trim();
  const batchNumber = String(item.batchNumber || '').trim();
  const line = (order.medicines || []).find((med) => {
    if (String(med.medicineId || '').trim() !== medicineId) return false;
    if (!batchNumber || batchNumber === '—') return true;
    if (String(med.batchNumber || '').trim() === batchNumber) return true;
    return (med.batchAllocations || []).some(
      (allocation) => String(allocation.batchNumber || '').trim() === batchNumber
    );
  });
  return line ? { line, batchNumber } : null;
}

function catalogBatchMrp(catalogMed: Medicine | undefined, batchNumber: string): number {
  if (!catalogMed) return 0;
  const match = (catalogMed.stockBatches || []).find(
    (batch) => String(batch.batchNumber || '').trim() === batchNumber
  );
  return toPrice(match?.mrp) || toPrice(catalogMed.mrp);
}

export function expiryReturnLinePricing(
  order: Order | undefined,
  item: { medicineId?: string; batchNumber?: string; mrp?: number; billedUnitPrice?: number },
  catalogMed?: Medicine
): ExpiryReturnLinePricing {
  const found = findExpiryOrderLine(order, item);
  const line = found?.line;
  const batchNumber = found?.batchNumber || String(item.batchNumber || '').trim();
  const allocation = (line?.batchAllocations || []).find(
    (row) => String(row.batchNumber || '').trim() === batchNumber
  );
  const allocPurchase = toPrice(allocation?.purchasePrice);
  const purchasePrice = allocPurchase > 0 ? allocPurchase : toPrice(line?.price);
  const discountPercentage =
    allocation?.discountPercentage !== undefined && allocation?.discountPercentage !== null
      ? toPrice(allocation.discountPercentage)
      : toPrice(line?.discountPercentage);
  let gstRate = toPrice(allocation?.gstRate);
  if (gstRate <= 0) gstRate = toPrice(line?.gstRate);
  if (gstRate <= 0) gstRate = toPrice(order?.taxPercentage);
  if (gstRate <= 0 && line) gstRate = 5;
  const billedUnitPrice =
    billedExpiryUnitPrice(order, {
      medicineId: String(item.medicineId || ''),
      batchNumber,
    }) || toPrice(item.billedUnitPrice);
  return {
    mrp:
      toPrice(item.mrp) ||
      toPrice(allocation?.mrp) ||
      toPrice(line?.mrp) ||
      catalogBatchMrp(catalogMed, batchNumber),
    purchasePrice,
    discountPercentage,
    gstRate,
    billedUnitPrice,
  };
}

function billedUnitPriceFromLine(
  line: OrderMedicine,
  batchNumber: string,
  orderTaxPercentage?: number
): number {
  const allocation = (line.batchAllocations || []).find(
    (row) => String(row.batchNumber || '').trim() === batchNumber
  );
  const allocPurchase = toPrice(allocation?.purchasePrice);
  const basePrice = allocPurchase > 0 ? allocPurchase : toPrice(line.price);
  if (basePrice <= 0) return 0;
  const discountPercentage =
    allocation?.discountPercentage !== undefined && allocation?.discountPercentage !== null
      ? toPrice(allocation.discountPercentage)
      : toPrice(line.discountPercentage);
  let gst = toPrice(allocation?.gstRate);
  if (gst <= 0) gst = toPrice(line.gstRate);
  if (gst <= 0) gst = toPrice(orderTaxPercentage);
  if (gst <= 0) gst = 5;
  const disc = Math.min(100, Math.max(0, discountPercentage));
  return round2(basePrice * (1 - disc / 100) * (1 + gst / 100));
}

export function billedExpiryUnitPrice(
  order: Order | undefined,
  item: Pick<ExpiryReturnPricedItem, 'medicineId' | 'batchNumber'>
): number {
  if (!order) return 0;
  const medicineId = String(item.medicineId || '').trim();
  const batchNumber = String(item.batchNumber || '').trim();
  const line = (order.medicines || []).find((med) => {
    if (String(med.medicineId || '').trim() !== medicineId) return false;
    if (!batchNumber || batchNumber === '—') return true;
    if (String(med.batchNumber || '').trim() === batchNumber) return true;
    return (med.batchAllocations || []).some(
      (allocation) => String(allocation.batchNumber || '').trim() === batchNumber
    );
  });
  if (!line) return 0;
  return billedUnitPriceFromLine(line, batchNumber, order.taxPercentage);
}

function refundForExpiryQty(item: ExpiryReturnPricedItem, unitRefundPrice: number): number {
  const qty = Math.max(0, Math.floor(Number(item.quantity) || 0));
  const paidQty = Number(item.paidQuantity);
  const freeQty = Number(item.freeQuantity);
  const billable =
    Number.isFinite(freeQty) && freeQty > 0
      ? Math.max(0, Number.isFinite(paidQty) ? paidQty : qty - freeQty)
      : qty;
  return round2(billable * Math.max(0, unitRefundPrice));
}

export function priceExpiryReturnItem<T extends ExpiryReturnPricedItem>(
  item: T,
  order: Order | undefined
): T {
  const storedDiscount = toPrice(item.expiryDiscountPercent);
  const alreadyDiscounted = storedDiscount > 0 && storedDiscount < 100;
  const billed =
    billedExpiryUnitPrice(order, item) ||
    toPrice(item.billedUnitPrice) ||
    (alreadyDiscounted
      ? toPrice(item.unitRefundPrice) / (1 - storedDiscount / 100)
      : toPrice(item.unitRefundPrice));
  const unitRefundPrice = expiryReturnDiscountedUnitPrice(billed);
  return {
    ...item,
    billedUnitPrice: billed,
    expiryDiscountPercent: EXPIRY_RETURN_DISCOUNT_PERCENT,
    unitRefundPrice,
    refundAmount: refundForExpiryQty(item, unitRefundPrice),
  };
}
