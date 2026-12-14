import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import { 
  getAllPurchaseInvoices,
  getOfferMarginInvoices,
  getOlderMarginPurchaseBills,
  getMarginPurchaseBillsInRange,
  getPayablePurchaseInvoices,
  getPurchaseInvoicesByVendor,
  getPurchaseInvoicesInRange,
  getPurchaseInvoiceById, 
  createPurchaseInvoice, 
  updatePurchaseInvoice,
  updatePurchaseInvoiceWithStock,
  deletePurchaseInvoice,
  updatePurchaseInvoicePayment,
  updateStockForExistingInvoice,
  updateStockForAllExistingInvoices,
  type CreatePurchaseInvoiceProgress,
} from '../services/purchaseInvoices';
import {
  searchPurchaseInvoicesTypesense,
  PurchaseInvoiceRow,
} from '../services/purchaseInvoiceSearch';
import { TypesenseSearchParams, TypesenseSearchResult } from '../services/typesenseSearch';
import { getPurchaseInvoiceAmountTotal } from '../services/dashboardAggregations';
import { PurchaseInvoice } from '../types';
import { marginPeriodRange, type MarginPeriodFilter } from '../utils/marginPeriod';
import { buildLastPurchaseByMedicineId, buildMedicineNrNrxFlags } from '../utils/vendorLastPurchase';

/** Offer list: purchase lines only, paged, without QR images. */
export const useOfferMarginInvoices = (onProgress?: (count: number) => void) => {
  return useQuery({
    queryKey: ['offerMarginInvoices'],
    queryFn: ({ signal }) => getOfferMarginInvoices(onProgress, signal),
    staleTime: 5 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

export const usePurchaseInvoices = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['purchaseInvoices'],
    queryFn: getAllPurchaseInvoices,
    enabled: options?.enabled ?? true,
    // Full PI catalog is large — keep warm so Order Details does not re-download every visit.
    staleTime: 5 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

function coverKey(keys: string[]): string {
  const sorted = [...keys].sort();
  let hash = 2166136261;
  for (const key of sorted) {
    for (let i = 0; i < key.length; i += 1) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 0xff;
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16)}:${sorted.length}`;
}

/**
 * Margin additional discount.
 * This month / last month reads that month's bills first.
 * Older bills are read only until every sold batch not already on a newer bill is matched.
 * `soldBatchKeys` null means the orders are not loaded yet.
 */
export const useMarginPurchaseDiscounts = (
  period: MarginPeriodFilter,
  soldBatchKeys: string[] | null
) => {
  const range = marginPeriodRange(period);
  const periodQuery = useQuery({
    queryKey: ['marginPurchaseBillsInPeriod', range?.startMs ?? null, range?.endMs ?? null],
    queryFn: ({ signal }) => getMarginPurchaseBillsInRange(range!.startMs, range?.endMs, signal),
    enabled: range != null,
    staleTime: 5 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  const uncoveredKeys = useMemo(() => {
    if (soldBatchKeys == null) return null;
    if (range != null && !periodQuery.isSuccess) return null;
    const remaining = new Set(soldBatchKeys);
    const periodBills = [...(periodQuery.data ?? [])].sort(
      (a, b) => b.invoiceDate.getTime() - a.invoiceDate.getTime()
    );
    for (const bill of periodBills) {
      if (!bill.keys.some((key) => remaining.has(key))) continue;
      for (const key of bill.keys) remaining.delete(key);
    }
    return [...remaining];
  }, [soldBatchKeys, range, periodQuery.isSuccess, periodQuery.data]);
  const fullHistory = range == null;
  const olderQuery = useQuery({
    queryKey: [
      'marginOlderPurchaseBills',
      range?.startMs ?? 'all',
      fullHistory ? 'all-discounted' : uncoveredKeys ? coverKey(uncoveredKeys) : 'wait',
    ],
    queryFn: ({ signal }) =>
      getOlderMarginPurchaseBills(
        range?.startMs ?? null,
        signal,
        fullHistory ? null : new Set(uncoveredKeys ?? [])
      ),
    enabled: fullHistory ? soldBatchKeys != null : uncoveredKeys != null,
    staleTime: 5 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
  return { periodQuery, olderQuery };
};

export const usePurchaseInvoicesInDateRange = (
  fromMs: number | null,
  toMs: number | null,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: ['purchaseInvoicesInRange', fromMs, toMs],
    queryFn: () => getPurchaseInvoicesInRange(fromMs ?? 0, toMs ?? undefined),
    enabled: options?.enabled ?? true,
  });
};

export const useVendorPurchaseInvoices = (vendorId: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['vendorPurchaseInvoices', vendorId],
    queryFn: () => getPurchaseInvoicesByVendor(vendorId),
    enabled: (options?.enabled ?? true) && !!vendorId,
    staleTime: 0,
  });
};

/**
 * Last purchase line per medicineId across all vendors
 * (scheme, discount, rate, etc.). Used on Create / Purchase Invoice Details.
 */
export const useVendorLastPurchases = (
  _vendorId?: string | undefined,
  excludeInvoiceId?: string,
  options?: { enabled?: boolean }
) => {
  const query = useQuery({
    queryKey: ['purchaseLastByMedicine'],
    queryFn: async () => {
      try {
        return await getAllPurchaseInvoices();
      } catch (error) {
        console.warn('Last-purchase history unavailable:', error);
        return [];
      }
    },
    enabled: options?.enabled ?? true,
    staleTime: 5 * 60 * 1000,
  });
  const lastPurchaseByMedicineId = useMemo(
    () => buildLastPurchaseByMedicineId(query.data ?? [], excludeInvoiceId),
    [query.data, excludeInvoiceId]
  );
  const nrNrxByMedicineId = useMemo(
    () => buildMedicineNrNrxFlags(query.data ?? []),
    [query.data]
  );
  return { ...query, lastPurchaseByMedicineId, nrNrxByMedicineId };
};

/** Payable purchase bills only (Unpaid/Partial) — vendor ledger. */
export const usePayablePurchaseInvoices = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: ['payablePurchaseInvoices'],
    queryFn: getPayablePurchaseInvoices,
    enabled: options?.enabled ?? true,
    staleTime: 2 * 60 * 1000,
  });
};

/** Server-side purchase invoice search via Typesense (search + filter + sort + pagination). */
export const usePurchaseInvoicesSearch = (
  params: TypesenseSearchParams,
  options?: { enabled?: boolean }
) => {
  return useQuery<TypesenseSearchResult<PurchaseInvoiceRow>>({
    queryKey: ['purchaseInvoicesSearch', params],
    queryFn: () => searchPurchaseInvoicesTypesense(params),
    enabled: options?.enabled ?? true,
    placeholderData: keepPreviousData,
    retry: 1,
  });
};

/** Server-side sum of all purchase invoice amounts (Firestore aggregation). */
export const usePurchaseInvoiceAmountTotal = (options?: { enabled?: boolean }) => {
  return useQuery<number>({
    queryKey: ['purchaseInvoiceAmountTotal'],
    queryFn: getPurchaseInvoiceAmountTotal,
    enabled: options?.enabled ?? true,
  });
};

export const usePurchaseInvoice = (invoiceId: string) => {
  return useQuery({
    queryKey: ['purchaseInvoice', invoiceId],
    queryFn: () => getPurchaseInvoiceById(invoiceId),
    enabled: !!invoiceId
  });
};

export const useCreatePurchaseInvoice = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({
      invoiceData,
      updateStock,
      onProgress,
    }: {
      invoiceData: Omit<PurchaseInvoice, 'id'>;
      updateStock?: boolean;
      onProgress?: (progress: CreatePurchaseInvoiceProgress) => void;
    }) => createPurchaseInvoice(invoiceData, updateStock ?? true, onProgress),
    onSuccess: () => {
      // Refresh lists after the save returns. Do not wait on those refetches —
      // they reload large catalogs and were keeping the save button spinning.
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      void queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
      void queryClient.invalidateQueries({ queryKey: ['medicines'] });
      void queryClient.invalidateQueries({ queryKey: ['medicine'] });
    }
  });
};

export const useUpdatePurchaseInvoice = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: ({ invoiceId, invoiceData }: { 
      invoiceId: string; 
      invoiceData: Partial<PurchaseInvoice> 
    }) => updatePurchaseInvoice(invoiceId, invoiceData),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoice', variables.invoiceId] });
    }
  });
};

/** Delete a purchase bill and revert inventory qty added by its lines. */
export const useDeletePurchaseInvoice = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (invoiceId: string) => deletePurchaseInvoice(invoiceId),
    onSuccess: async (_, invoiceId) => {
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      await queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseLastByMedicine'] });
      await queryClient.invalidateQueries({ queryKey: ['vendorPurchaseInvoices'] });
      await queryClient.removeQueries({ queryKey: ['purchaseInvoice', invoiceId] });
      await queryClient.invalidateQueries({ queryKey: ['medicines'] });
      await queryClient.invalidateQueries({ queryKey: ['medicine'] });
    },
  });
};

/** Full invoice edit: persist lines/totals and sync inventory qty deltas. */
export const useUpdatePurchaseInvoiceWithStock = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      invoiceId,
      invoiceData,
      onProgress,
    }: {
      invoiceId: string;
      invoiceData: Partial<PurchaseInvoice> & { items: PurchaseInvoice['items'] };
      onProgress?: (progress: CreatePurchaseInvoiceProgress) => void;
    }) => updatePurchaseInvoiceWithStock(invoiceId, invoiceData, onProgress),
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      void queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
      void queryClient.invalidateQueries({ queryKey: ['purchaseInvoice', variables.invoiceId] });
      void queryClient.invalidateQueries({ queryKey: ['medicines'] });
      void queryClient.invalidateQueries({ queryKey: ['medicine'] });
    },
  });
};

export const useUpdatePurchaseInvoicePayment = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      invoiceId,
      vendorId,
      paymentStatus,
      paymentMethod,
      paidAmount,
      transactionId,
    }: {
      invoiceId: string;
      vendorId?: string;
      paymentStatus: 'Paid' | 'Unpaid' | 'Partial';
      paymentMethod?: 'Cash' | 'Online';
      paidAmount?: number;
      transactionId?: string;
    }) =>
      updatePurchaseInvoicePayment(
        invoiceId,
        paymentStatus,
        paymentMethod,
        paidAmount,
        undefined,
        transactionId
      ),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
      if (variables.vendorId) {
        queryClient.invalidateQueries({ queryKey: ['vendorPurchaseInvoices', variables.vendorId] });
      } else {
        queryClient.invalidateQueries({ queryKey: ['vendorPurchaseInvoices'] });
      }
      queryClient.invalidateQueries({ queryKey: ['purchaseInvoice', variables.invoiceId] });
    },
  });
};

export const useUpdateStockForInvoice = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: (invoiceId: string) => updateStockForExistingInvoice(invoiceId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['medicines'] });
      await queryClient.invalidateQueries({ queryKey: ['medicine'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoices'] });
      await queryClient.invalidateQueries({ queryKey: ['payablePurchaseInvoices'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoicesSearch'] });
      await queryClient.invalidateQueries({ queryKey: ['purchaseInvoiceAmountTotal'] });
    }
  });
};

export const useUpdateStockForAllInvoices = () => {
  const queryClient = useQueryClient();
  
  return useMutation({
    mutationFn: () => updateStockForAllExistingInvoices(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['medicines'] });
      await queryClient.invalidateQueries({ queryKey: ['medicine'] });
    }
  });
};

