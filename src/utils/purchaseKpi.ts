import type { CreditNote, DebitNote, Order, PurchaseInvoice, PurchaseReturn } from '../types';
import type { OrderReturnRequest } from '../services/orderReturns';
import type { PurchaseList, PurchaseListItem } from '../services/purchaseLists';
import { itemReturnOutcome } from './purchaseReturnFulfillment';
import { extractOrderShortfalls } from './orderShortfalls';
import { isAwaitingFulfillmentStatus, isCancelledOrderStatus } from './orderStatus';
import { coerceToDate, dateFromISTDateString, formatInIST, getTodayDateStringIST } from './dateTime';

/** Same-day purchase list is expected closed by 6:00 PM IST, after the 3:00 PM refresh. */
export const PURCHASE_KPI_CUTOFF_HOUR_IST = 18;

const WRONG_PRODUCT =
  /wrong\s+(product|item|medicine|drug|goods|sku)|incorrect\s+(product|item|medicine|drug|goods)|different\s+(product|item|medicine)|shipped\s+wrong|wrongly\s+shipped|galat\s+(product|item|medicine|maal|saman)/i;

const WRONG_BILL =
  /wrong\s+(bill|invoice|rate|price|qty|quantity|gst|mrp)|incorrect\s+(bill|invoice|rate|price|qty|quantity)|billing\s+(error|mistake|correction)|bill\s+mismatch|rate\s+difference|excess\s+bill|short\s+bill/i;

export type KpiRate = {
  count: number;
  total: number;
};

export type PurchaseKpiBucket = {
  key: string;
  label: string;
  wrongProducts: KpiRate & { qty: number; qtyTotal: number };
  wrongBills: KpiRate & { purchaseBills: number; salesBills: number };
  notReturned: KpiRate & {
    qty: number;
    qtyTotal: number;
    pending: number;
    markedNotReturned: number;
  };
  shownShort: KpiRate & { qty: number; qtyTotal: number };
  nextDayOrders: KpiRate;
  listClosure: KpiRate;
  sameDayInward: KpiRate & { lines: number; lineTotal: number };
};

export type PurchaseKpiReport = {
  fromDate: string;
  toDate: string;
  cutoffHourIst: number;
  months: PurchaseKpiBucket[];
  total: PurchaseKpiBucket;
  purchaseReturnLinesWithoutReason: number;
  ordersMissingProcessTime: number;
  listItemsWithoutTime: number;
};

export type PurchaseListWithItems = PurchaseList & { items: PurchaseListItem[] };

export type PurchaseKpiSources = {
  fromDate: string;
  toDate: string;
  now?: Date;
  cutoffHourIst?: number;
  orders: Order[];
  purchaseInvoices: PurchaseInvoice[];
  purchaseReturns: PurchaseReturn[];
  orderReturns: OrderReturnRequest[];
  creditNotes: CreditNote[];
  debitNotes: DebitNote[];
  purchaseLists: PurchaseListWithItems[];
};

type Acc = {
  wrongProductLines: number;
  wrongProductQty: number;
  returnLines: number;
  returnQty: number;
  wrongPurchaseBills: number;
  wrongSalesBills: number;
  purchaseBills: number;
  salesBills: number;
  notReturnedLines: number;
  notReturnedQty: number;
  pendingLines: number;
  markedNotReturnedLines: number;
  vendorReturnLines: number;
  vendorReturnQty: number;
  shortLines: number;
  shortQty: number;
  orderLines: number;
  orderedQty: number;
  nextDayOrders: number;
  processOrders: number;
  listClosed: number;
  listItems: number;
  sameDayBills: number;
  inwardBills: number;
  sameDayLines: number;
  inwardLines: number;
};

function emptyAcc(): Acc {
  return {
    wrongProductLines: 0,
    wrongProductQty: 0,
    returnLines: 0,
    returnQty: 0,
    wrongPurchaseBills: 0,
    wrongSalesBills: 0,
    purchaseBills: 0,
    salesBills: 0,
    notReturnedLines: 0,
    notReturnedQty: 0,
    pendingLines: 0,
    markedNotReturnedLines: 0,
    vendorReturnLines: 0,
    vendorReturnQty: 0,
    shortLines: 0,
    shortQty: 0,
    orderLines: 0,
    orderedQty: 0,
    nextDayOrders: 0,
    processOrders: 0,
    listClosed: 0,
    listItems: 0,
    sameDayBills: 0,
    inwardBills: 0,
    sameDayLines: 0,
    inwardLines: 0,
  };
}

export function isWrongProductText(value: string | undefined | null): boolean {
  return WRONG_PRODUCT.test(String(value || ''));
}

export function isWrongBillText(value: string | undefined | null): boolean {
  return WRONG_BILL.test(String(value || ''));
}

export function kpiPercent(count: number, total: number): number | null {
  if (total <= 0) return null;
  return (count / total) * 100;
}

export function formatKpiPercent(count: number, total: number): string {
  const percent = kpiPercent(count, total);
  if (percent == null) return '—';
  return `${percent.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

export function monthKeyFromIstDay(day: string): string {
  return day.slice(0, 7);
}

export function formatKpiMonthLabel(monthKey: string): string {
  return formatInIST(dateFromISTDateString(`${monthKey}-01`), { month: 'short', year: 'numeric' });
}

/** First day of the month `monthsAgo` months before `today` (yyyy-MM-dd, IST). */
export function istMonthStartMonthsAgo(monthsAgo: number, today = getTodayDateStringIST()): string {
  const [year, month] = today.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1 - monthsAgo, 1));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}-01`;
}

export function monthsInIstRange(fromDate: string, toDate: string): string[] {
  const months: string[] = [];
  let cursor = fromDate.slice(0, 7);
  const end = toDate.slice(0, 7);
  while (cursor <= end) {
    months.push(cursor);
    const [year, month] = cursor.split('-').map(Number);
    const next = new Date(Date.UTC(year, month, 1));
    cursor = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  return months;
}

function istDay(value: unknown): string | null {
  const date = coerceToDate(value);
  if (!date) return null;
  return getTodayDateStringIST(date);
}

function inRange(day: string | null, fromDate: string, toDate: string): day is string {
  return !!day && day >= fromDate && day <= toDate;
}

function toNum(value: unknown): number {
  const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : 0;
}

function lineQty(line: Order['medicines'][number]): number {
  const original = toNum(line.originalQuantity);
  const quantity = toNum(line.quantity);
  if (line.lineType === 'product_demand') return Math.max(1, quantity || original || 1);
  return original > 0 ? original : quantity;
}

function listPublishedMs(list: PurchaseList): number {
  return coerceToDate(list.publishedAt)?.getTime() ?? coerceToDate(list.createdAt)?.getTime() ?? 0;
}

/** One list per day: the latest list that was not superseded, else the latest snapshot. */
export function selectPurchaseListsForKpi(
  lists: PurchaseList[],
  fromDate: string,
  toDate: string
): PurchaseList[] {
  const byDay = new Map<string, PurchaseList[]>();
  for (const list of lists) {
    const day = String(list.fromDate || '').trim();
    if (!inRange(day, fromDate, toDate)) continue;
    const rows = byDay.get(day) ?? [];
    rows.push(list);
    byDay.set(day, rows);
  }
  const chosen: PurchaseList[] = [];
  for (const rows of byDay.values()) {
    const active = rows.filter((row) => row.status !== 'superseded');
    const pool = active.length > 0 ? active : rows;
    pool.sort((a, b) => listPublishedMs(b) - listPublishedMs(a));
    chosen.push(pool[0]);
  }
  chosen.sort((a, b) => String(a.fromDate).localeCompare(String(b.fromDate)));
  return chosen;
}

function cutoffMs(day: string, hour: number): number {
  const hh = String(hour).padStart(2, '0');
  return new Date(`${day}T${hh}:00:00+05:30`).getTime();
}

function firstProcessingMs(order: Order): number | null {
  let best: number | null = null;
  for (const event of order.timeline || []) {
    if (
      event.status !== 'Order Fulfillment' &&
      event.status !== 'In Transit' &&
      event.status !== 'Delivered'
    ) {
      continue;
    }
    const stamp = coerceToDate(event.timestamp)?.getTime();
    if (stamp == null) continue;
    if (best == null || stamp < best) best = stamp;
  }
  return best;
}

function batchesDiffer(billed: unknown, received: unknown): boolean {
  const bill = String(billed || '').trim().toLowerCase();
  const pack = String(received || '').trim().toLowerCase();
  if (!pack) return false;
  return bill !== pack;
}

function purchaseBillIsWrong(invoice: PurchaseInvoice): boolean {
  if (isWrongBillText(invoice.notes)) return true;
  return (invoice.items || []).some((item) =>
    batchesDiffer(item.batchNumber, item.receivedBatchNumber)
  );
}

function noteKey(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function toBucket(key: string, label: string, acc: Acc): PurchaseKpiBucket {
  return {
    key,
    label,
    wrongProducts: {
      count: acc.wrongProductLines,
      total: acc.returnLines,
      qty: acc.wrongProductQty,
      qtyTotal: acc.returnQty,
    },
    wrongBills: {
      count: acc.wrongPurchaseBills + acc.wrongSalesBills,
      total: acc.purchaseBills + acc.salesBills,
      purchaseBills: acc.wrongPurchaseBills,
      salesBills: acc.wrongSalesBills,
    },
    notReturned: {
      count: acc.notReturnedLines,
      total: acc.vendorReturnLines,
      qty: acc.notReturnedQty,
      qtyTotal: acc.vendorReturnQty,
      pending: acc.pendingLines,
      markedNotReturned: acc.markedNotReturnedLines,
    },
    shownShort: {
      count: acc.shortLines,
      total: acc.orderLines,
      qty: acc.shortQty,
      qtyTotal: acc.orderedQty,
    },
    nextDayOrders: {
      count: acc.nextDayOrders,
      total: acc.processOrders,
    },
    listClosure: {
      count: acc.listClosed,
      total: acc.listItems,
    },
    sameDayInward: {
      count: acc.sameDayBills,
      total: acc.inwardBills,
      lines: acc.sameDayLines,
      lineTotal: acc.inwardLines,
    },
  };
}

export function buildPurchaseKpiReport(sources: PurchaseKpiSources): PurchaseKpiReport {
  const fromDate = sources.fromDate;
  const toDate = sources.toDate;
  const now = sources.now ?? new Date();
  const today = getTodayDateStringIST(now);
  const cutoffHourIst = sources.cutoffHourIst ?? PURCHASE_KPI_CUTOFF_HOUR_IST;
  const monthKeys = monthsInIstRange(fromDate, toDate);
  const byMonth = new Map<string, Acc>(monthKeys.map((key) => [key, emptyAcc()]));
  const total = emptyAcc();
  let purchaseReturnLinesWithoutReason = 0;
  let ordersMissingProcessTime = 0;
  let listItemsWithoutTime = 0;

  const touch = (day: string, apply: (acc: Acc) => void) => {
    const month = byMonth.get(monthKeyFromIstDay(day));
    if (!month) return;
    apply(month);
    apply(total);
  };

  for (const ret of sources.purchaseReturns) {
    const day = istDay(ret.returnDate);
    if (!inRange(day, fromDate, toDate)) continue;
    const text = `${ret.reason || ''} ${ret.notes || ''}`.trim();
    const wrong = isWrongProductText(text);
    if (!text) purchaseReturnLinesWithoutReason += (ret.items || []).length;
    for (const item of ret.items || []) {
      const qty = Math.max(0, toNum(item.quantity));
      const outcome = itemReturnOutcome(item, ret);
      touch(day, (acc) => {
        acc.returnLines += 1;
        acc.returnQty += qty;
        if (wrong) {
          acc.wrongProductLines += 1;
          acc.wrongProductQty += qty;
        }
        acc.vendorReturnLines += 1;
        acc.vendorReturnQty += qty;
        if (outcome === 'pending') {
          acc.pendingLines += 1;
          acc.notReturnedLines += 1;
          acc.notReturnedQty += qty;
        } else if (outcome === 'not_returned') {
          acc.markedNotReturnedLines += 1;
          acc.notReturnedLines += 1;
          acc.notReturnedQty += qty;
        }
      });
    }
  }

  for (const request of sources.orderReturns) {
    if (request.status === 'rejected') continue;
    const day = istDay(request.createdAt);
    if (!inRange(day, fromDate, toDate)) continue;
    const wrong = isWrongProductText(request.soNotes);
    for (const item of request.items || []) {
      const qty = Math.max(0, toNum(item.quantity));
      touch(day, (acc) => {
        acc.returnLines += 1;
        acc.returnQty += qty;
        if (wrong) {
          acc.wrongProductLines += 1;
          acc.wrongProductQty += qty;
        }
      });
    }
  }

  const wrongSalesKeys = new Set<string>();
  const flagSales = (orderId: unknown, invoiceNumber: unknown) => {
    const orderKey = noteKey(orderId);
    const invoiceKey = noteKey(invoiceNumber);
    if (orderKey) wrongSalesKeys.add(`order:${orderKey}`);
    if (invoiceKey) wrongSalesKeys.add(`invoice:${invoiceKey}`);
  };
  for (const note of sources.debitNotes) {
    const day = istDay(note.debitNoteDate ?? note.createdAt);
    if (!inRange(day, fromDate, toDate)) continue;
    if (note.status === 'cancelled') continue;
    if (note.sourceType === 'billing_correction' || isWrongBillText(note.reason)) {
      flagSales(note.orderId, note.originalInvoiceNumber);
    }
  }
  for (const note of sources.creditNotes) {
    const day = istDay(note.creditNoteDate ?? note.createdAt);
    if (!inRange(day, fromDate, toDate)) continue;
    if (note.status === 'cancelled') continue;
    if (isWrongBillText(note.reason)) flagSales(note.orderId, note.originalInvoiceNumber);
  }

  for (const invoice of sources.purchaseInvoices) {
    const day = istDay(invoice.invoiceDate);
    if (!inRange(day, fromDate, toDate)) continue;
    const lineCount = (invoice.items || []).length;
    const createdDay = istDay(invoice.createdAt);
    const sameDay = createdDay != null && createdDay === day;
    const wrong = purchaseBillIsWrong(invoice);
    touch(day, (acc) => {
      acc.purchaseBills += 1;
      acc.inwardBills += 1;
      acc.inwardLines += lineCount;
      if (wrong) acc.wrongPurchaseBills += 1;
      if (sameDay) {
        acc.sameDayBills += 1;
        acc.sameDayLines += lineCount;
      }
    });
  }

  for (const order of sources.orders) {
    const day = istDay(order.orderDate);
    if (!inRange(day, fromDate, toDate)) continue;
    if (isCancelledOrderStatus(order.status)) continue;

    const invoiceNumber = String(order.invoiceNumber || '').trim();
    if (invoiceNumber) {
      const wrong =
        wrongSalesKeys.has(`order:${noteKey(order.id)}`) ||
        wrongSalesKeys.has(`invoice:${noteKey(invoiceNumber)}`);
      touch(day, (acc) => {
        acc.salesBills += 1;
        if (wrong) acc.wrongSalesBills += 1;
      });
    }

    if (!isAwaitingFulfillmentStatus(order.status)) {
      const shorts = extractOrderShortfalls(order);
      const shortQty = shorts.reduce((sum, row) => sum + Math.max(0, row.shortfallQty), 0);
      let lines = 0;
      let ordered = 0;
      for (const line of order.medicines || []) {
        const qty = lineQty(line);
        if (qty <= 0) continue;
        lines += 1;
        ordered += qty;
      }
      touch(day, (acc) => {
        acc.shortLines += shorts.length;
        acc.shortQty += shortQty;
        acc.orderLines += lines;
        acc.orderedQty += ordered;
      });
    }

    const processedAt = firstProcessingMs(order);
    if (processedAt != null) {
      const processDay = getTodayDateStringIST(new Date(processedAt));
      touch(day, (acc) => {
        acc.processOrders += 1;
        if (processDay > day) acc.nextDayOrders += 1;
      });
    } else if (isAwaitingFulfillmentStatus(order.status) && day < today) {
      touch(day, (acc) => {
        acc.processOrders += 1;
        acc.nextDayOrders += 1;
      });
    } else if (!isAwaitingFulfillmentStatus(order.status)) {
      ordersMissingProcessTime += 1;
    }
  }

  for (const list of sources.purchaseLists) {
    const day = String(list.fromDate || '').trim();
    if (!inRange(day, fromDate, toDate)) continue;
    const limit = cutoffMs(day, cutoffHourIst);
    const stillOpen = day === today && now.getTime() < limit;
    for (const item of list.items || []) {
      const resolved = item.status === 'found' || item.status === 'partial' || item.status === 'not_found';
      if (!resolved) {
        if (stillOpen) continue;
        touch(day, (acc) => {
          acc.listItems += 1;
        });
        continue;
      }
      const stamp = coerceToDate(item.updatedAt) ?? coerceToDate(list.confirmedAt);
      if (!stamp) {
        listItemsWithoutTime += 1;
        continue;
      }
      touch(day, (acc) => {
        acc.listItems += 1;
        if (stamp.getTime() <= limit) acc.listClosed += 1;
      });
    }
  }

  return {
    fromDate,
    toDate,
    cutoffHourIst,
    months: monthKeys.map((key) =>
      toBucket(key, formatKpiMonthLabel(key), byMonth.get(key) ?? emptyAcc())
    ),
    total: toBucket('total', 'Selected range', total),
    purchaseReturnLinesWithoutReason,
    ordersMissingProcessTime,
    listItemsWithoutTime,
  };
}
