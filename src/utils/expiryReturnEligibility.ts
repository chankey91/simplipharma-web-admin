import type { Medicine, Order, OrderMedicine } from '../types';
import type { ExpiryReturnItem } from '../services/expiryReturns';

function batchNumberMatches(
  batch: { batchNumber?: string; invoiceBatchNumber?: string },
  batchNumber: string
): boolean {
  const want = batchNumber.trim().toLowerCase();
  if (!want || want === '—') return false;
  return [batch.batchNumber, batch.invoiceBatchNumber].some(
    (value) => String(value ?? '').trim().toLowerCase() === want
  );
}

function isNonReturnableOrderLine(
  med: OrderMedicine,
  allocation: NonNullable<OrderMedicine['batchAllocations']>[number] | undefined,
  medicineById: Map<string, Medicine>
): boolean {
  if (med.nonReturnable === true) return true;
  if (med.appliedOfferId) return true;
  if (allocation?.nonReturnable === true) return true;

  const medicineId = String(med.medicineId ?? '').trim();
  const catalog = medicineId ? medicineById.get(medicineId) : undefined;
  if (catalog?.nonReturnable === true) return true;

  const batchNumber = String(allocation?.batchNumber ?? med.batchNumber ?? '').trim();
  if (!batchNumber || !medicineId) return false;
  const batch = catalog?.stockBatches?.find((row) => batchNumberMatches(row, batchNumber));
  return batch?.nonReturnable === true;
}

/** True when an expiry-return item is non-returnable stock and must not be accepted. */
export function isNonReturnableExpiryReturnItem(
  item: Pick<ExpiryReturnItem, 'medicineId' | 'batchNumber' | 'orderId'>,
  order: Order | undefined,
  medicineById: Map<string, Medicine>
): boolean {
  const medicineId = String(item.medicineId ?? '').trim();
  const batchNumber = String(item.batchNumber ?? '').trim();
  const catalog = medicineId ? medicineById.get(medicineId) : undefined;
  if (catalog?.nonReturnable === true) return true;

  const line = (order?.medicines || []).find((med) => {
    if (String(med.medicineId ?? '').trim() !== medicineId) return false;
    if (!batchNumber || batchNumber === '—') return true;
    if (String(med.batchNumber ?? '').trim() === batchNumber) return true;
    return (med.batchAllocations ?? []).some(
      (allocation) => String(allocation.batchNumber ?? '').trim() === batchNumber
    );
  });
  if (line) {
    const allocation = (line.batchAllocations ?? []).find(
      (row) => String(row.batchNumber ?? '').trim() === batchNumber
    );
    if (isNonReturnableOrderLine(line, allocation, medicineById)) return true;
  }

  if (!batchNumber || batchNumber === '—' || !medicineId) return false;
  const batch = catalog?.stockBatches?.find((row) => batchNumberMatches(row, batchNumber));
  return batch?.nonReturnable === true;
}

export function nonReturnableExpiryItemLabels(
  items: ExpiryReturnItem[],
  orderById: Map<string, Order>,
  medicineById: Map<string, Medicine>
): string[] {
  return items
    .filter((item) =>
      isNonReturnableExpiryReturnItem(
        item,
        item.orderId ? orderById.get(item.orderId) : undefined,
        medicineById
      )
    )
    .map((item) => {
      const name = item.medicineName || item.medicineId || 'Unknown item';
      const batch = String(item.batchNumber || '').trim();
      return batch ? `${name} (batch ${batch})` : name;
    });
}
