import { getCreditNotesInRange } from './creditNotes';
import { getDebitNotesInRange } from './debitNotes';
import { getOrderReturnRequestsInRange } from './orderReturns';
import { getOrdersInRange } from './orders';
import { getPurchaseInvoicesInRange } from './purchaseInvoices';
import { getPurchaseListItems, getPurchaseLists } from './purchaseLists';
import { getPurchaseReturnsInRange } from './purchaseReturns';
import { istDateRangeBounds } from '../utils/dateTime';
import {
  selectPurchaseListsForKpi,
  type PurchaseKpiSources,
  type PurchaseListWithItems,
} from '../utils/purchaseKpi';

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function loadPurchaseKpiSources(
  fromDate: string,
  toDate: string
): Promise<Omit<PurchaseKpiSources, 'now' | 'cutoffHourIst'>> {
  const { startMs, endMsExclusive } = istDateRangeBounds(fromDate, toDate);
  const [orders, purchaseInvoices, purchaseReturns, orderReturns, creditNotes, debitNotes, lists] =
    await Promise.all([
      getOrdersInRange(startMs, endMsExclusive),
      getPurchaseInvoicesInRange(startMs, endMsExclusive),
      getPurchaseReturnsInRange(startMs, endMsExclusive),
      getOrderReturnRequestsInRange(startMs, endMsExclusive),
      getCreditNotesInRange(startMs, endMsExclusive),
      getDebitNotesInRange(startMs, endMsExclusive),
      getPurchaseLists(),
    ]);

  const chosen = selectPurchaseListsForKpi(lists, fromDate, toDate);
  const purchaseLists: PurchaseListWithItems[] = await mapPool(chosen, 6, async (list) => ({
    ...list,
    items: await getPurchaseListItems(list.id),
  }));

  return {
    fromDate,
    toDate,
    orders,
    purchaseInvoices,
    purchaseReturns,
    orderReturns,
    creditNotes,
    debitNotes,
    purchaseLists,
  };
}
