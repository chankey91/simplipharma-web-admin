import * as XLSX from 'xlsx';
import { Order, User } from '../types';
import { isAwaitingFulfillmentStatus } from './orderStatus';
import { getMedicineById, getMedicinesByIdsWithBatches } from '../services/inventory';
import { getAllPurchaseInvoices } from '../services/purchaseInvoices';
import { collection, db, documentId, getDocs, query, where } from '../services/firebase';
import { istDateStampCompact } from './dateTime';
import { appAlert } from './appDialog';
import type { SoReceivableSummary } from './soReceivables';
import { rankLiveStockForNames } from '../services/liveStock';
import {
  buildBestDiscountVendorByMedicineId,
  buildLastPurchaseByMedicineId,
  buildRankedPurchaseVendorsByMedicineId,
  suggestVendors,
  formatBestDiscountVendorLabel,
  type BestDiscountVendorPurchase,
  type VendorSuggestion,
} from './vendorLastPurchase';
import { formatPurchaseSchemeLabel } from './purchaseSchemeLabel';

function resolvePackaging(med?: { unit?: string; description?: string } | null): string {
  let packaging = med?.unit?.trim();
  if (!packaging && med?.description) {
    const match = med.description.match(/Packaging:\s*(.+)/i);
    if (match?.[1]) packaging = match[1].trim();
  }
  return packaging || '—';
}

async function loadPackagingByMedicineId(
  medicineIds: Iterable<string>
): Promise<Map<string, string>> {
  const ids = [...new Set([...medicineIds].map((id) => String(id || '').trim()).filter(Boolean))];
  const map = new Map<string, string>();
  if (!ids.length) return map;
  try {
    const meds = await getMedicinesByIdsWithBatches(ids);
    for (const med of meds) {
      map.set(med.id, resolvePackaging(med));
    }
  } catch (error) {
    console.warn('Failed to load packaging for pending-order export:', error);
  }
  return map;
}

export const exportPendingOrdersByStore = async (
  orders: Order[],
  stores: User[],
  filename: string = 'pending-orders-by-store'
) => {
  const pendingOrders = orders.filter((order) => isAwaitingFulfillmentStatus(order.status));

  if (pendingOrders.length === 0) {
    await appAlert('No pending or picked up orders found', { severity: 'warning' });
    return;
  }

  const storeById = new Map(stores.map((s) => [s.id, s]));

  const packagingByMedicineId = await loadPackagingByMedicineId(
    pendingOrders.flatMap((order) =>
      (order.medicines || []).map((m) => m.medicineId).filter(Boolean)
    )
  );

  // Aggregate by store + medicine (name + id when present)
  const medicineAggregate = new Map<
    string,
    {
      storeCode: string;
      townDistrict: string;
      shopName: string;
      medicineName: string;
      packaging: string;
      quantity: number;
      shopNameForSort: string;
    }
  >();

  for (const order of pendingOrders) {
    const store = storeById.get(order.retailerId) || null;
    const storeId = order.retailerId || 'unknown';
    const storeCode = store?.storeCode || 'na';
    const townDistrict = formatTownDistrict(store?.town, store?.district);
    const shopName = store?.shopName || store?.displayName || 'N/A';

    for (const medicine of order.medicines) {
      const medKey = medicine.medicineId?.trim() || medicine.name.trim().toLowerCase();
      const key = `${storeId}|${medKey}`;
      const packaging =
        (medicine.medicineId && packagingByMedicineId.get(medicine.medicineId)) ||
        medicine.requestedUnit?.trim() ||
        '—';

      if (medicineAggregate.has(key)) {
        medicineAggregate.get(key)!.quantity += medicine.quantity || 0;
      } else {
        medicineAggregate.set(key, {
          storeCode,
          townDistrict,
          shopName,
          medicineName: medicine.name,
          packaging,
          quantity: medicine.quantity || 0,
          shopNameForSort: shopName,
        });
      }
    }
  }

  const rows = Array.from(medicineAggregate.values()).sort((a, b) => {
    const shopCompare = a.shopNameForSort.localeCompare(b.shopNameForSort);
    if (shopCompare !== 0) return shopCompare;
    return a.medicineName.localeCompare(b.medicineName);
  });

  const excelData: (string | number)[][] = [
    ['S.No', 'Store Code', 'Town / District', 'Shop Name', 'Medicine Name', 'Packaging', 'Quantity'],
  ];

  rows.forEach((row, index) => {
    excelData.push([
      index + 1,
      row.storeCode,
      row.townDistrict,
      row.shopName,
      row.medicineName,
      row.packaging,
      row.quantity || '',
    ]);
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(excelData);
  ws['!cols'] = [{ wch: 6 }, { wch: 12 }, { wch: 28 }, { wch: 35 }, { wch: 40 }, { wch: 18 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Pending Orders');

  const dateStr = istDateStampCompact();
  XLSX.writeFile(wb, `${filename}-${dateStr}.xlsx`);
};

/** Excel rejects any cell longer than this. */
const EXCEL_CELL_TEXT_MAX = 32767;

function demandImageUrl(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object' && 'url' in raw) {
    return String((raw as { url?: unknown }).url || '').trim();
  }
  return '';
}

/** Web links only. Demand photos are often a JPEG data URL, which is far longer than one Excel cell. */
function excelImageLink(raw: unknown): string {
  const url = demandImageUrl(raw);
  if (!/^https?:\/\//i.test(url) || url.length > EXCEL_CELL_TEXT_MAX) return '';
  return url;
}

function joinExcelLinks(urls: Iterable<string>): string {
  const parts: string[] = [];
  let length = 0;
  for (const url of urls) {
    const extra = (parts.length ? 2 : 0) + url.length;
    if (length + extra > EXCEL_CELL_TEXT_MAX) break;
    parts.push(url);
    length += extra;
  }
  return parts.join(', ');
}

function excelCell(value: string | number): string | number {
  if (typeof value !== 'string' || value.length <= EXCEL_CELL_TEXT_MAX) return value;
  return value.slice(0, EXCEL_CELL_TEXT_MAX);
}

async function loadDemandImageUrls(demandIds: Iterable<string>): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  const unique = [...new Set([...demandIds].map((id) => id.trim()).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 30) {
    const chunk = unique.slice(i, i + 30);
    try {
      const snap = await getDocs(
        query(collection(db, 'product_demands'), where(documentId(), 'in', chunk))
      );
      for (const item of snap.docs) {
        const imageUrl = excelImageLink(item.data().imageUrl ?? item.data().image ?? item.data().photoUrl);
        if (imageUrl) urls.set(item.id, imageUrl);
      }
    } catch (error) {
      console.warn('Product summary: demand photo lookup failed', error);
    }
  }
  return urls;
}

function productAggregateKey(medicine: Order['medicines'][number]): string {
  if (medicine.medicineId?.trim()) return `med:${medicine.medicineId.trim()}`;
  if (medicine.productDemandId?.trim()) return `demand:${medicine.productDemandId.trim()}`;
  return `name:${medicine.name.trim().toLowerCase()}`;
}

/**
 * One row per product with total quantity across the given orders (no store details).
 * Includes vendor that historically gave the highest purchase discount for that medicine.
 * Caller should pass the already date-/status-filtered order list.
 */
export const exportPendingOrdersProductSummary = async (
  orders: Order[],
  filename: string = 'orders-product-summary'
) => {
  if (orders.length === 0) {
    await appAlert('No orders found for the selected date range', { severity: 'warning' });
    return;
  }

  const medicineMap = new Map<
    string,
    { manufacturer: string; packaging: string; productId: string; imageUrl: string; stock: number }
  >();
  const allMedicineIds = new Set<string>();

  for (const order of orders) {
    for (const medicine of order.medicines) {
      if (medicine.medicineId) allMedicineIds.add(medicine.medicineId);
    }
  }

  for (const medicineId of allMedicineIds) {
    if (medicineMap.has(medicineId)) continue;
    try {
      const med = await getMedicineById(medicineId);
      if (med) {
        medicineMap.set(medicineId, {
          manufacturer: med.manufacturer || 'N/A',
          packaging: resolvePackaging(med),
          productId: med.productId?.trim() || '',
          imageUrl: excelImageLink(med.imageUrl),
          stock: typeof med.stock === 'number' ? med.stock : med.currentStock ?? 0,
        });
      }
    } catch (error) {
      console.warn(`Failed to fetch medicine ${medicineId}:`, error);
    }
  }

  let bestDiscountByMedicineId = new Map<string, BestDiscountVendorPurchase>();
  let pastVendorsByMedicineId = new Map<string, VendorSuggestion[]>();
  let lastPurchaseByMedicineId = new Map<string, { schemePaidQty?: number; schemeFreeQty?: number }>();
  try {
    const purchaseInvoices = await getAllPurchaseInvoices();
    bestDiscountByMedicineId = buildBestDiscountVendorByMedicineId(purchaseInvoices);
    pastVendorsByMedicineId = buildRankedPurchaseVendorsByMedicineId(purchaseInvoices);
    lastPurchaseByMedicineId = buildLastPurchaseByMedicineId(purchaseInvoices);
  } catch (error) {
    console.warn('Failed to load purchase invoices for best-discount vendor column:', error);
  }

  const productAggregate = new Map<
    string,
    {
      medicineId: string;
      productId: string;
      medicineName: string;
      manufacturer: string;
      packaging: string;
      totalQty: number;
      stock: number | '';
      productImageUrl: string;
      demandImageUrls: Set<string>;
      demandIds: Set<string>;
    }
  >();

  for (const order of orders) {
    for (const medicine of order.medicines) {
      const key = productAggregateKey(medicine);
      const medInfo = medicine.medicineId ? medicineMap.get(medicine.medicineId) : undefined;
      const manufacturer = medInfo?.manufacturer || medicine.manufacturerName || 'N/A';
      const packaging = medInfo?.packaging || medicine.requestedUnit?.trim() || '—';
      const qty = medicine.quantity || 0;

      const linePhoto = excelImageLink(medicine.imageUrl);
      const demandId = medicine.productDemandId?.trim() || '';
      const existing = productAggregate.get(key);
      if (existing) {
        existing.totalQty += qty;
        if (linePhoto) existing.demandImageUrls.add(linePhoto);
        if (demandId) existing.demandIds.add(demandId);
      } else {
        productAggregate.set(key, {
          medicineId: medicine.medicineId || '',
          productId: medInfo?.productId || '',
          medicineName: medicine.name,
          manufacturer,
          packaging,
          totalQty: qty,
          stock: medInfo ? medInfo.stock : '',
          productImageUrl: medInfo?.imageUrl || '',
          demandImageUrls: new Set(linePhoto ? [linePhoto] : []),
          demandIds: new Set(demandId ? [demandId] : []),
        });
      }
    }
  }

  const demandImageById = await loadDemandImageUrls(
    [...productAggregate.values()].flatMap((row) => [...row.demandIds])
  );
  for (const row of productAggregate.values()) {
    for (const demandId of row.demandIds) {
      const imageUrl = demandImageById.get(demandId);
      if (imageUrl) row.demandImageUrls.add(imageUrl);
    }
  }

  const rows = Array.from(productAggregate.values()).sort((a, b) =>
    a.medicineName.localeCompare(b.medicineName)
  );

  let liveByName = new Map<string, VendorSuggestion[]>();
  try {
    liveByName = await rankLiveStockForNames(rows.map((row) => row.medicineName));
  } catch (error) {
    console.warn('Failed to load live stock for vendor columns:', error);
  }

  const excelData: (string | number)[][] = [
    [
      'S.No',
      'Product ID',
      'Medicine Name',
      'Packaging',
      'Total Quantity',
      'Stock',
      'Last Scheme',
      'Demand Image',
      'Product Image',
      'Best Discount Vendor',
      'Manufacturer',
      'P1 Vendor',
      'P2 Vendor',
      'P3 Vendor',
      'P4 Vendor',
      'P5 Vendor',
    ],
  ];

  rows.forEach((row, index) => {
    const best = row.medicineId
      ? bestDiscountByMedicineId.get(row.medicineId)
      : undefined;
    const lastPurchase = row.medicineId ? lastPurchaseByMedicineId.get(row.medicineId) : undefined;
    const history = row.medicineId ? pastVendorsByMedicineId.get(row.medicineId) || [] : [];
    const live = liveByName.get(row.medicineName) || [];
    const [p1, p2, p3, p4, p5] = suggestVendors(live, history);
    excelData.push([
      index + 1,
      row.productId,
      row.medicineName,
      row.packaging,
      row.totalQty,
      row.stock,
      formatPurchaseSchemeLabel(lastPurchase?.schemePaidQty, lastPurchase?.schemeFreeQty),
      joinExcelLinks(row.demandImageUrls),
      row.productImageUrl,
      formatBestDiscountVendorLabel(best),
      row.manufacturer,
      p1,
      p2,
      p3,
      p4,
      p5,
    ].map(excelCell));
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(excelData);

  ws['!cols'] = [
    { wch: 6 },
    { wch: 16 },
    { wch: 40 },
    { wch: 18 },
    { wch: 14 },
    { wch: 12 },
    { wch: 16 },
    { wch: 40 },
    { wch: 40 },
    { wch: 36 },
    { wch: 30 },
    { wch: 28 },
    { wch: 28 },
    { wch: 28 },
    { wch: 28 },
    { wch: 28 },
  ];

  XLSX.utils.book_append_sheet(wb, ws, 'Product Summary');

  const dateStr = istDateStampCompact();
  XLSX.writeFile(wb, `${filename}-${dateStr}.xlsx`);
};

/**
 * One row per retailer with store details and associated Sales Officer fields.
 * Caller should pass the already filtered/sorted store list.
 */
export const exportRetailersWithSalesOfficers = async (
  retailers: User[],
  salesOfficers: User[],
  filename: string = 'retailers-with-sales-officers'
) => {
  if (retailers.length === 0) {
    await appAlert('No retailers found to export', { severity: 'warning' });
    return;
  }

  const soById = new Map(salesOfficers.map((so) => [so.id, so]));

  const excelData: (string | number)[][] = [
    [
      'SR',
      'Store Code',
      'Shop Name',
      'Owner',
      'Email',
      'Phone',
      'Address',
      'Town',
      'District',
      'Licence No.',
      'Aadhar No.',
      'Licence Holder',
      'PAN',
      'GST',
      'Status',
      'Latitude',
      'Longitude',
      'Retailer ID',
      'SO Name',
      'SO Email',
      'SO Phone',
      'SO ID',
    ],
  ];

  retailers.forEach((store, index) => {
    const so = store.salesOfficerId ? soById.get(store.salesOfficerId) : undefined;
    excelData.push([
      index + 1,
      store.storeCode || '',
      store.shopName || store.displayName || '',
      store.ownerName || store.displayName || '',
      store.email || '',
      store.phoneNumber || '',
      store.address || store.location?.address || '',
      store.town || '',
      store.district || '',
      store.licenceNumber || '',
      store.aadharNumber || '',
      store.licenceHolderName || '',
      store.pan || '',
      store.gst || '',
      store.isActive !== false ? 'Active' : 'Inactive',
      store.location?.latitude ?? '',
      store.location?.longitude ?? '',
      store.id || '',
      so?.displayName || so?.email || '',
      so?.email || '',
      so?.phoneNumber || '',
      store.salesOfficerId || '',
    ]);
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(excelData);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 12 },
    { wch: 30 },
    { wch: 22 },
    { wch: 28 },
    { wch: 14 },
    { wch: 40 },
    { wch: 16 },
    { wch: 16 },
    { wch: 22 },
    { wch: 14 },
    { wch: 16 },
    { wch: 10 },
    { wch: 12 },
    { wch: 12 },
    { wch: 28 },
    { wch: 22 },
    { wch: 28 },
    { wch: 14 },
    { wch: 28 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Retailers');

  const dateStr = istDateStampCompact();
  XLSX.writeFile(wb, `${filename}-${dateStr}.xlsx`);
};

/**
 * Export SO-wise outstanding dues.
 * Pass one summary for a single SO, or multiple for all SOs.
 * Sheet: one row per retailer (store code, shop, contact, phone, bills, outstanding).
 * When exporting multiple SOs, includes SO Name / SO Phone columns.
 */
export const exportSoReceivables = async (
  summaries: SoReceivableSummary[],
  filename: string = 'so-receivables'
) => {
  if (!summaries.length) {
    await appAlert('No SO dues found to export', { severity: 'warning' });
    return;
  }

  const multiSo = summaries.length > 1;
  const header: string[] = ['SR'];
  if (multiSo) {
    header.push('SO Name', 'SO Phone');
  }
  header.push(
    'Store Code',
    'Medical Name',
    'Contact Person',
    'Phone Number',
    'Bill Count',
    'Outstanding'
  );

  const rows: (string | number)[][] = [header];
  let sr = 1;

  for (const so of summaries) {
    const retailers = [...so.retailers].sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
    );
    for (const retailer of retailers) {
      const store = retailer.store;
      const contactPerson =
        store?.ownerName?.trim() ||
        store?.licenceHolderName?.trim() ||
        store?.displayName?.trim() ||
        '';
      const phone = store?.phoneNumber?.trim() || '';
      const row: (string | number)[] = [sr++];
      if (multiSo) {
        row.push(so.displayName, so.phoneNumber || '');
      }
      row.push(
        retailer.storeCode || '',
        retailer.displayName || '',
        contactPerson,
        phone,
        retailer.orderCount,
        Number(retailer.totalOutstanding.toFixed(2))
      );
      rows.push(row);
    }
  }

  if (rows.length <= 1) {
    await appAlert('No retailer dues found to export', { severity: 'warning' });
    return;
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = multiSo
    ? [
        { wch: 5 },
        { wch: 22 },
        { wch: 14 },
        { wch: 12 },
        { wch: 30 },
        { wch: 22 },
        { wch: 14 },
        { wch: 10 },
        { wch: 14 },
      ]
    : [
        { wch: 5 },
        { wch: 12 },
        { wch: 30 },
        { wch: 22 },
        { wch: 14 },
        { wch: 10 },
        { wch: 14 },
      ];
  XLSX.utils.book_append_sheet(wb, ws, 'Retailers');

  const dateStr = istDateStampCompact();
  XLSX.writeFile(wb, `${filename}-${dateStr}.xlsx`);
};

export type SelectedOrderStoreExportRow = {
  orderId: string;
  status: string;
  retailerId: string;
  storeName: string;
  retailerEmail?: string;
};

/** Format town + district for display / Excel combined column. */
export function formatTownDistrict(town?: string, district?: string): string {
  const t = (town || '').trim();
  const d = (district || '').trim();
  if (t && d) return `${t}, ${d}`;
  return t || d || '';
}

/**
 * Unique medical stores from selected orders, sorted by district → town → shop.
 * One Excel row per store (order ids / statuses aggregated).
 */
export const exportSelectedOrderStores = async (
  selected: SelectedOrderStoreExportRow[],
  stores: User[],
  filename: string = 'selected-order-stores'
) => {
  if (!selected.length) {
    await appAlert('No orders selected', { severity: 'warning' });
    return;
  }

  const storeById = new Map<string, User>();
  const storeByEmail = new Map<string, User>();
  for (const s of stores) {
    storeById.set(s.id, s);
    if (s.uid) storeById.set(s.uid, s);
    const email = (s.email || '').trim().toLowerCase();
    if (email) storeByEmail.set(email, s);
  }

  type Agg = {
    key: string;
    storeCode: string;
    shopName: string;
    phone: string;
    email: string;
    town: string;
    district: string;
    townDistrict: string;
    orderIds: string[];
    statuses: Set<string>;
  };

  const byStore = new Map<string, Agg>();

  for (const row of selected) {
    const emailKey = (row.retailerEmail || '').trim().toLowerCase();
    const store =
      (row.retailerId ? storeById.get(row.retailerId) : undefined) ||
      (emailKey ? storeByEmail.get(emailKey) : undefined);
    const key =
      store?.id ||
      row.retailerId ||
      emailKey ||
      row.storeName.trim().toLowerCase() ||
      row.orderId;

    let agg = byStore.get(key);
    if (!agg) {
      const town = store?.town || '';
      const district = store?.district || '';
      agg = {
        key,
        storeCode: store?.storeCode || '',
        shopName: store?.shopName || store?.displayName || row.storeName || 'N/A',
        phone: store?.phoneNumber || '',
        email: store?.email || row.retailerEmail || '',
        town,
        district,
        townDistrict: formatTownDistrict(town, district),
        orderIds: [],
        statuses: new Set(),
      };
      byStore.set(key, agg);
    }
    if (!agg.orderIds.includes(row.orderId)) agg.orderIds.push(row.orderId);
    if (row.status) agg.statuses.add(row.status);
  }

  const sorted = Array.from(byStore.values()).sort((a, b) => {
    const d = a.district.localeCompare(b.district, undefined, { sensitivity: 'base' });
    if (d !== 0) return d;
    const t = a.town.localeCompare(b.town, undefined, { sensitivity: 'base' });
    if (t !== 0) return t;
    return a.shopName.localeCompare(b.shopName, undefined, { sensitivity: 'base' });
  });

  const excelData: (string | number)[][] = [
    ['Store Code', 'Shop Name', 'Town', 'District', 'Phone', 'Order Count'],
  ];

  sorted.forEach((row) => {
    excelData.push([
      row.storeCode,
      row.shopName,
      row.town,
      row.district,
      row.phone,
      row.orderIds.length,
    ]);
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(excelData);
  ws['!cols'] = [
    { wch: 12 },
    { wch: 30 },
    { wch: 18 },
    { wch: 18 },
    { wch: 14 },
    { wch: 12 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Stores');
  XLSX.writeFile(wb, `${filename}-${istDateStampCompact()}.xlsx`);
};
