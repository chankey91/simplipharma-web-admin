import { useMemo } from 'react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { startOfMonth, subMonths } from 'date-fns';
import {
  searchOrdersTypesense,
  OrderSearchParams,
  OrderSearchResult,
} from '../services/orderSearch';
import { 
  getAllOrders, 
  getReportOrders,
  getOrdersByStatuses,
  getOrdersInRange,
  getOrderPaymentStatuses,
  getReceivableOrders,
  getRecentOrders,
  updateOrderStatus, 
  updateOrderDispatch, 
  markOrderDelivered, 
  cancelOrder, 
  fulfillOrder,
  unfulfillOrder,
  recalculateOrderPricing,
  restoreStockForCancelledOrder,
  restoreStockAfterUnfulfill,
  mergePendingOrders,
  getOrderById,
  getOrdersByRetailer,
  getRetailerOrdersForSchemeHistory,
  updatePaymentStatus,
  applyWalletToUnpaidOrder,
  getUnpaidInvoicesByRetailer,
} from '../services/orders';
import { getCreditNotesByRetailer } from '../services/creditNotes';
import { getDebitNotesByRetailer } from '../services/debitNotes';
import type { PurchaseInvoice } from '../types';
import { getOrderDashboardStats, getOrderInvoicedAmountTotal } from '../services/orderAggregations';
import { Order, OrderStatus } from '../types';
import {
  buildOrderPlacementBlockedRetailerIds,
  buildPaymentOverdueRetailerIds,
} from '../utils/retailerPaymentBlock';
import { buildLastSchemeByMedicineId } from '../utils/retailerLastScheme';
import { useStores } from './useStores';

/** Shared invalidation for every Orders Management list source (Typesense + Firestore ranges). */
export const invalidateOrderListQueries = async (
  queryClient: ReturnType<typeof useQueryClient>
) => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['orders'] }),
    queryClient.invalidateQueries({ queryKey: ['ordersSearch'] }),
    queryClient.invalidateQueries({ queryKey: ['ordersInRange'] }),
    queryClient.invalidateQueries({ queryKey: ['ordersInDateRange'] }),
    queryClient.invalidateQueries({ queryKey: ['ordersByStatuses'] }),
    queryClient.invalidateQueries({ queryKey: ['orderDashboardStats'] }),
    queryClient.invalidateQueries({ queryKey: ['recentOrders'] }),
    queryClient.invalidateQueries({ queryKey: ['orderInvoicedAmountTotal'] }),
    queryClient.invalidateQueries({ queryKey: ['receivableOrders'] }),
    queryClient.invalidateQueries({ queryKey: ['ordersInPeriod'] }),
  ]);
};

const markOrderCancelledInLists = (
  queryClient: ReturnType<typeof useQueryClient>,
  orderId: string
) => {
  const patchStatus = <T extends { id: string; status: OrderStatus }>(rows: T[] | undefined) =>
    rows?.map((row) => (row.id === orderId ? { ...row, status: 'Cancelled' as const } : row));

  queryClient.setQueriesData<OrderSearchResult>({ queryKey: ['ordersSearch'] }, (old) => {
    if (!old) return old;
    const previous = old.orders.find((o) => o.id === orderId);
    const orders = patchStatus(old.orders) ?? old.orders;
    const statusCounts = { ...old.statusCounts };
    if (previous && previous.status !== 'Cancelled') {
      statusCounts[previous.status] = Math.max(0, (statusCounts[previous.status] ?? 1) - 1);
      statusCounts['Cancelled'] = (statusCounts['Cancelled'] ?? 0) + 1;
    }
    return { ...old, orders, statusCounts };
  });

  const patchOrderArray = (old: Order[] | undefined) => patchStatus(old);
  queryClient.setQueriesData<Order[]>({ queryKey: ['orders'] }, patchOrderArray);
  queryClient.setQueriesData<Order[]>({ queryKey: ['ordersInRange'] }, patchOrderArray);
  queryClient.setQueriesData<Order[]>({ queryKey: ['ordersInDateRange'] }, patchOrderArray);
  queryClient.setQueriesData<Order[]>({ queryKey: ['ordersByStatuses'] }, patchOrderArray);
  queryClient.setQueriesData<Order[]>({ queryKey: ['ordersInPeriod'] }, patchOrderArray);
};

export const useOrders = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['orders'],
    queryFn: getAllOrders,
    enabled: options?.enabled ?? true,
    staleTime: 0,
    refetchOnMount: 'always',
  });
};

/**
 * Orders in the given statuses only (default: pre-dispatch statuses that still
 * hold stock reservations). Avoids pulling the whole collection.
 */
export const useOrdersByStatuses = (
  statuses: OrderStatus[] = ['Pending', 'Order Fulfillment'],
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: ['ordersByStatuses', [...statuses].sort()],
    queryFn: () => getOrdersByStatuses(statuses),
    enabled: options?.enabled ?? true,
    staleTime: 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

/**
 * Orders scoped to a reporting period. "this month"/"last month" run a
 * date-range query so the Margin report doesn't scan the entire orders history;
 * "all" still loads everything (unavoidable for an all-time report).
 */
/** All orders for the offer list, paged, without order timelines. */
export const useReportOrders = (onProgress?: (count: number) => void) => {
  return useQuery({
    queryKey: ['reportOrders'],
    queryFn: () => getReportOrders(onProgress),
    staleTime: 5 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

export const useOrdersInPeriod = (period: 'this_month' | 'last_month' | 'all') => {
  const range = useMemo(() => {
    const now = new Date();
    if (period === 'this_month') {
      return { startMs: startOfMonth(now).getTime(), endMs: undefined as number | undefined };
    }
    if (period === 'last_month') {
      return {
        startMs: startOfMonth(subMonths(now, 1)).getTime(),
        endMs: startOfMonth(now).getTime(),
      };
    }
    return null;
  }, [period]);

  return useQuery({
    queryKey: ['ordersInPeriod', period, range?.startMs ?? null, range?.endMs ?? null],
    queryFn: () => (range ? getOrdersInRange(range.startMs, range.endMs) : getReportOrders()),
    staleTime: 2 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
};

/** Orders in an explicit millisecond range (stock demand / custom reports). */
export const useOrdersInDateRange = (
  startMs: number,
  endMs: number,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: ['ordersInDateRange', startMs, endMs],
    queryFn: () => getOrdersInRange(startMs, endMs),
    enabled: (options?.enabled ?? true) && Number.isFinite(startMs) && Number.isFinite(endMs),
    staleTime: 60 * 1000,
  });
};

/** Orders with outstanding balance (Unpaid/Partial) for the Store Receivables page. */
export const useReceivableOrders = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['receivableOrders'],
    queryFn: getReceivableOrders,
    enabled: options?.enabled ?? true,
  });
};

/**
 * Retailer IDs blocked from placing new orders (delivered unpaid past 2-day grace).
 * Same rule as the retailer app checkout block. Respects admin 6h unlock.
 */
export const useOrderPlacementBlockedRetailerIds = (options?: { enabled?: boolean }) => {
  const { data: orders, isLoading: ordersLoading, error, isFetching } = useReceivableOrders(options);
  const { data: stores, isLoading: storesLoading } = useStores(options?.enabled ?? true);
  const overrideUntilByRetailerId = useMemo(() => {
    const map = new Map<string, unknown>();
    for (const s of stores ?? []) {
      map.set(s.id, s.orderBlockOverrideUntil);
    }
    return map;
  }, [stores]);
  const overdueRetailerIds = useMemo(
    () => buildPaymentOverdueRetailerIds(orders ?? []),
    [orders]
  );
  const blockedRetailerIds = useMemo(
    () =>
      buildOrderPlacementBlockedRetailerIds(orders ?? [], {
        overrideUntilByRetailerId,
      }),
    [orders, overrideUntilByRetailerId]
  );
  return {
    blockedRetailerIds,
    overdueRetailerIds,
    isLoading: ordersLoading || storesLoading,
    isFetching,
    error,
  };
};

/** Orders, credit notes, and debit notes for a retailer ledger. */
export const useRetailerLedgerData = (
  retailerId: string,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: ['retailerLedgerData', retailerId],
    queryFn: async () => {
      const [orders, creditNotes, debitNotes] = await Promise.all([
        getOrdersByRetailer(retailerId),
        getCreditNotesByRetailer(retailerId),
        getDebitNotesByRetailer(retailerId),
      ]);
      return { orders, creditNotes, debitNotes };
    },
    enabled: (options?.enabled ?? true) && !!retailerId,
    staleTime: 0,
  });
};

/**
 * Last applied sales scheme per medicineId for this retailer (prior fulfilled orders).
 * Order Details gift icon now uses first purchase scheme; keep this for retailer-history callers.
 */
export const useRetailerLastSchemes = (
  retailerId: string | undefined,
  excludeOrderId?: string,
  options?: { enabled?: boolean }
) => {
  const rid = retailerId?.trim() ?? '';
  const query = useQuery({
    queryKey: ['retailerLastSchemes', rid],
    queryFn: () => getRetailerOrdersForSchemeHistory(rid),
    enabled: (options?.enabled ?? true) && !!rid,
    staleTime: 5 * 60 * 1000,
  });
  const lastSchemeByMedicineId = useMemo(
    () => buildLastSchemeByMedicineId(query.data ?? [], excludeOrderId),
    [query.data, excludeOrderId]
  );
  return { ...query, lastSchemeByMedicineId };
};

/** Live payment status for a bounded set of orders (Payment Requests page). */
export const useOrderPaymentStatuses = (orderIds: string[]) => {
  const key = [...new Set(orderIds)].sort();
  return useQuery({
    queryKey: ['orderPaymentStatuses', key],
    queryFn: () => getOrderPaymentStatuses(orderIds),
    enabled: key.length > 0,
    staleTime: 60 * 1000,
  });
};

/** Server-side order KPI aggregation for the Dashboard (no full-collection read). */
export const useOrderDashboardStats = (monthStartMs: number) => {
  return useQuery({
    queryKey: ['orderDashboardStats', monthStartMs],
    queryFn: () => getOrderDashboardStats(new Date(monthStartMs)),
  });
};

/** The N most recent orders (small limit query) for the Dashboard panel. */
export const useRecentOrders = (max = 6) => {
  return useQuery({
    queryKey: ['recentOrders', max],
    queryFn: () => getRecentOrders(max),
  });
};

/** Server-side sum of invoiced-order amounts for the Invoices "Total Amount" KPI. */
export const useOrderInvoicedAmountTotal = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['orderInvoicedAmountTotal'],
    queryFn: getOrderInvoicedAmountTotal,
    enabled: options?.enabled ?? true,
  });
};

/**
 * Server-side order search via Typesense (search + filter + sort + pagination).
 * Avoids downloading the whole `orders` collection. `keepPreviousData` keeps the
 * current page visible while the next page/query loads.
 */
export const useOrdersSearch = (
  params: OrderSearchParams,
  options?: { enabled?: boolean }
) => {
  return useQuery<OrderSearchResult>({
    queryKey: ['ordersSearch', params],
    queryFn: () => searchOrdersTypesense(params),
    enabled: options?.enabled ?? true,
    placeholderData: keepPreviousData,
    retry: 1,
    // Fresh list whenever Orders Management is opened from another page.
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
};

export const useOrder = (orderId: string) => {
  return useQuery({
    queryKey: ['order', orderId],
    queryFn: () => getOrderById(orderId),
    enabled: !!orderId,
    staleTime: 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

export const useUpdateOrderStatus = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ 
      orderId, 
      status, 
      updatedBy, 
      note 
    }: { 
      orderId: string; 
      status: OrderStatus; 
      updatedBy: string; 
      note?: string 
    }) => updateOrderStatus(orderId, status, updatedBy, note),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
    }
  });
};

export const useCancelOrder = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ 
      orderId, 
      cancelledBy, 
      reason 
    }: { 
      orderId: string; 
      cancelledBy: string; 
      reason: string 
    }) => cancelOrder(orderId, cancelledBy, reason),
    onSuccess: (_, variables) => {
      // Immediate row update (Typesense can lag; date-range list also needs this key).
      markOrderCancelledInLists(queryClient, variables.orderId);
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['expiringMedicines'] });
      queryClient.invalidateQueries({ queryKey: ['expiredMedicines'] });
    }
  });
};

export const useMergePendingOrders = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { orderIds: string[]; mergedBy: string; targetOrderId?: string }) =>
      mergePendingOrders(args),
    onSuccess: async (result) => {
      await invalidateOrderListQueries(queryClient);
      await queryClient.invalidateQueries({ queryKey: ['order', result.targetOrderId] });
      await Promise.all(
        result.cancelledOrderIds.map((id) =>
          queryClient.invalidateQueries({ queryKey: ['order', id] })
        )
      );
      await queryClient.invalidateQueries({ queryKey: ['productDemands'] });
      // Force active list queries to reload immediately (Orders Management table).
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ['ordersSearch'], type: 'active' }),
        queryClient.refetchQueries({ queryKey: ['ordersInRange'], type: 'active' }),
        queryClient.refetchQueries({ queryKey: ['orders'], type: 'active' }),
      ]);
    },
  });
};

const invalidateInventoryStockQueries = (
  queryClient: ReturnType<typeof useQueryClient>
) => {
  queryClient.invalidateQueries({ queryKey: ['medicines'] });
  queryClient.invalidateQueries({ queryKey: ['medicineBatches'] });
  queryClient.invalidateQueries({ queryKey: ['expiringMedicines'] });
  queryClient.invalidateQueries({ queryKey: ['expiredMedicines'] });
};

export const useRestoreCancelledOrderStock = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (orderId: string) => restoreStockForCancelledOrder(orderId),
    onSuccess: (_, orderId) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      invalidateInventoryStockQueries(queryClient);
    },
  });
};

export const useRestoreStockAfterUnfulfill = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      orderId,
      restoredBy,
    }: {
      orderId: string;
      restoredBy?: string;
    }) => restoreStockAfterUnfulfill(orderId, restoredBy),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      invalidateInventoryStockQueries(queryClient);
    },
  });
};

export const useFulfillOrder = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ 
      orderId, 
      fulfilledBy, 
      fulfillmentData,
      purchaseInvoices,
      applyWallet,
      sellingFirmId,
    }: { 
      orderId: string; 
      fulfilledBy: string; 
      fulfillmentData: any;
      /** Cached PI list from Order Details — skips a full collection download. */
      purchaseInvoices?: PurchaseInvoice[];
      applyWallet?: boolean;
      sellingFirmId?: string;
    }) => fulfillOrder(orderId, fulfilledBy, fulfillmentData, { purchaseInvoices, applyWallet, sellingFirmId }),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      invalidateInventoryStockQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['traysInUse'] }); // Refresh tray availability
      queryClient.invalidateQueries({ queryKey: ['retailerWallet'] });
      queryClient.invalidateQueries({ queryKey: ['creditNotes'] });
      queryClient.invalidateQueries({ queryKey: ['debitNotes'] });
    },
    onError: () => {
      invalidateInventoryStockQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['retailerWallet'] });
    },
  });
};

export const useUnfulfillOrder = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      orderId,
      unfulfilledBy,
      note,
    }: {
      orderId: string;
      unfulfilledBy: string;
      note?: string;
    }) => unfulfillOrder(orderId, unfulfilledBy, note),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      invalidateInventoryStockQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['traysInUse'] });
      queryClient.invalidateQueries({ queryKey: ['retailerWallet'] });
      queryClient.invalidateQueries({ queryKey: ['creditNotes'] });
      queryClient.invalidateQueries({ queryKey: ['debitNotes'] });
    },
  });
};

export const useRecalculateOrderPricing = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      orderId,
      medicinesCatalog,
      purchaseInvoices,
    }: {
      orderId: string;
      medicinesCatalog: Parameters<typeof recalculateOrderPricing>[1];
      purchaseInvoices: Parameters<typeof recalculateOrderPricing>[2];
    }) => recalculateOrderPricing(orderId, medicinesCatalog, purchaseInvoices),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
    },
  });
};

export const useUpdateOrderDispatch = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ orderId, dispatchData }: { 
      orderId: string; 
      dispatchData: Parameters<typeof updateOrderDispatch>[1] 
    }) => updateOrderDispatch(orderId, dispatchData),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      queryClient.invalidateQueries({ queryKey: ['traysInUse'] }); // Refresh tray availability when dispatched
    }
  });
};

export const useMarkOrderDelivered = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ orderId, deliveredBy }: { orderId: string; deliveredBy: string }) =>
      markOrderDelivered(orderId, deliveredBy),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
    }
  });
};

export const useUpdatePaymentStatus = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      orderId,
      paymentStatus,
      paidAmount,
      totalAmount,
      paymentMethod,
      transactionId,
    }: {
      orderId: string;
      paymentStatus: 'Paid' | 'Unpaid' | 'Partial';
      paidAmount?: number;
      totalAmount?: number;
      paymentMethod?: 'Cash' | 'Online';
      transactionId?: string;
    }) => updatePaymentStatus(orderId, paymentStatus, paidAmount, totalAmount, paymentMethod, transactionId),
    onSuccess: (_, variables) => {
      invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['retailerLedgerData'] });
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
    }
  });
};

export const useUnpaidInvoicesByRetailer = (
  retailerId: string | null | undefined,
  open: boolean
) => {
  const rid = retailerId?.trim() || '';
  return useQuery({
    queryKey: ['unpaidInvoices', rid],
    queryFn: () => getUnpaidInvoicesByRetailer(rid),
    enabled: open && !!rid,
    staleTime: 0,
  });
};

export const useApplyWalletToUnpaidOrder = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, amount }: { orderId: string; amount?: number }) =>
      applyWalletToUnpaidOrder(orderId, amount),
    onSuccess: (_, variables) => {
      void invalidateOrderListQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ['order', variables.orderId] });
      queryClient.invalidateQueries({ queryKey: ['unpaidInvoices'] });
      queryClient.invalidateQueries({ queryKey: ['retailerWallet'] });
      queryClient.invalidateQueries({ queryKey: ['creditNotes'] });
      queryClient.invalidateQueries({ queryKey: ['debitNotes'] });
      queryClient.invalidateQueries({ queryKey: ['retailerLedgerData'] });
    },
  });
};
