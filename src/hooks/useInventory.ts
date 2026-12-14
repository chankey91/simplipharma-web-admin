import { useMemo } from 'react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import {
  getAllMedicines,
  getAllMedicinesMasterOnly,
  getMedicineById,
  getMedicineBatches,
  getMedicinesByIdsWithBatches,
  getMedicinesForSoldBatches,
  type SoldBatchRequest,
  updateMedicineStock,
  addStockBatch,
  setStockBatchQuantity,
  updateStockBatch,
  type StockBatchEdit,
  findMedicineByBarcode,
  getExpiringMedicines,
  getExpiredMedicines,
  createMedicine,
  updateMedicine,
} from '../services/inventory';
import { Medicine, StockBatch } from '../types';

/**
 * @deprecated Prefer useMedicinesMaster / useMedicinesByIds / Typesense search.
 * Full catalog + batch hydrate — expensive; keep only for rare admin tooling.
 */
export const useMedicines = (options?: { fresh?: boolean }) => {
  return useQuery({
    queryKey: ['medicines'],
    queryFn: getAllMedicines,
    staleTime: options?.fresh ? 0 : 30 * 1000,
    refetchOnMount: options?.fresh ? 'always' : true,
    refetchOnWindowFocus: true,
  });
};

/** Master catalog only (no batch docs).
 * @deprecated Do not use for list/search UIs — does not scale past tens of thousands of docs.
 * Prefer `useMedicineSearch` / `searchMedicinesCatalog` (Typesense) and `useMedicine` / `useMedicinesByIds` for detail.
 */
export const useMedicinesMaster = (options?: { fresh?: boolean }) => {
  return useQuery({
    queryKey: ['medicines', 'master'],
    queryFn: getAllMedicinesMasterOnly,
    staleTime: options?.fresh ? 0 : 60 * 1000,
    refetchOnMount: options?.fresh ? 'always' : true,
    refetchOnWindowFocus: true,
  });
};

/** Load specific medicines with stockBatches (order fulfillment, margin for those SKUs). */
export const useMedicinesByIds = (
  medicineIds: string[] | undefined,
  options?: { fresh?: boolean; enabled?: boolean }
) => {
  const ids = [...new Set((medicineIds ?? []).filter(Boolean))].sort();
  const sortedKey = ids.join(',');
  // `undefined` = caller not ready yet (e.g. order still loading) — do not fetch [].
  // `[]` = ready, no medicine ids — resolve empty list.
  const idsReady = medicineIds !== undefined;
  return useQuery({
    queryKey: ['medicines', 'byIds', sortedKey],
    queryFn: () => getMedicinesByIdsWithBatches(ids),
    enabled: (options?.enabled ?? true) && idsReady,
    staleTime: options?.fresh ? 0 : 2 * 60 * 1000,
    refetchOnMount: options?.fresh ? 'always' : false,
    refetchOnWindowFocus: false,
  });
};

function soldBatchKey(requests: SoldBatchRequest[]): string {
  const parts = requests
    .map((request) => {
      const batches = [...new Set(request.batchNumbers.map((batch) => batch.trim()).filter(Boolean))].sort();
      return `${request.medicineId}:${batches.join('|')}`;
    })
    .sort();
  let hash = 2166136261;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${(hash >>> 0).toString(16)}:${parts.length}`;
}

/** Stock lots that were actually sold. Does not download every batch on those medicines. */
export const useMedicinesForSoldBatches = (requests: SoldBatchRequest[] | undefined) => {
  const requestKey = useMemo(
    () => (requests ? soldBatchKey(requests) : ''),
    [requests]
  );
  return useQuery({
    queryKey: ['medicines', 'soldBatches', requestKey],
    queryFn: () => getMedicinesForSoldBatches(requests ?? []),
    enabled: requests !== undefined,
    placeholderData: keepPreviousData,
    staleTime: 2 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
};

export const useMedicine = (medicineId: string | undefined) => {
  return useQuery({
    queryKey: ['medicines', medicineId],
    queryFn: () => getMedicineById(medicineId!),
    enabled: !!medicineId,
    staleTime: 30 * 1000,
  });
};

export const useMedicineBatches = (medicineId: string | undefined) => {
  return useQuery({
    queryKey: ['medicineBatches', medicineId],
    queryFn: () => getMedicineBatches(medicineId!),
    enabled: !!medicineId,
    staleTime: 15 * 1000,
  });
};

export const useUpdateStock = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      medicineId,
      updates,
    }: {
      medicineId: string;
      updates: Parameters<typeof updateMedicineStock>[1];
    }) => updateMedicineStock(medicineId, updates),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['medicineBatches', vars.medicineId] });
    },
  });
};

export const useAddStockBatch = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      medicineId,
      batch,
    }: {
      medicineId: string;
      batch: Omit<StockBatch, 'id'>;
    }) => addStockBatch(medicineId, batch),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['medicineBatches', vars.medicineId] });
    },
  });
};

export const useUpdateStockBatch = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      medicineId,
      currentBatchNumber,
      edit,
    }: {
      medicineId: string;
      currentBatchNumber: string;
      edit: StockBatchEdit;
    }) => updateStockBatch(medicineId, currentBatchNumber, edit),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['medicines', vars.medicineId] });
      queryClient.invalidateQueries({ queryKey: ['medicineBatches', vars.medicineId] });
    },
  });
};

export const useSetStockBatchQuantity = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      medicineId,
      batchNumber,
      quantity,
    }: {
      medicineId: string;
      batchNumber: string;
      quantity: number;
    }) => setStockBatchQuantity(medicineId, batchNumber, quantity),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['medicines', vars.medicineId] });
      queryClient.invalidateQueries({ queryKey: ['medicineBatches', vars.medicineId] });
    },
  });
};

export const useFindMedicineByBarcode = () => {
  return useMutation({
    mutationFn: (barcode: string) => findMedicineByBarcode(barcode),
  });
};

export const useExpiringMedicines = (days: number = 30) => {
  return useQuery({
    queryKey: ['expiringMedicines', days],
    queryFn: () => getExpiringMedicines(days),
  });
};

export const useExpiredMedicines = () => {
  return useQuery({
    queryKey: ['expiredMedicines'],
    queryFn: getExpiredMedicines,
  });
};

export const useCreateMedicine = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (medicineData: Omit<Medicine, 'id'>) => createMedicine(medicineData),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
    },
  });
};

export const useUpdateMedicine = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ medicineId, updates }: { medicineId: string; updates: Partial<Medicine> }) =>
      updateMedicine(medicineId, updates),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['medicines'] });
      queryClient.invalidateQueries({ queryKey: ['medicines', vars.medicineId] });
    },
  });
};
