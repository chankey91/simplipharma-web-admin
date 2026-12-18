import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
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

/** Catalog `imageUrl` is one link, or several links separated by commas. Use the first. */
function firstCatalogImage(raw: unknown): string {
  const value = demandImageUrl(raw);
  if (!value || value.startsWith('data:')) return value;
  return value.split(',').map((part) => part.trim()).find(Boolean) || '';
}

/** Shrink a photo so it can sit in one Excel cell. A raw demand photo is too long to store as text. */
async function excelThumbnail(
  src: string,
  maxSide = 800
): Promise<{ base64: string; extension: 'jpeg' | 'png' } | null> {
  const raw = src.trim();
  if (!raw) return null;
  let url = raw;
  if (!url.startsWith('data:') && !/^https?:/i.test(url)) {
    url = `data:image/jpeg;base64,${url}`;
  }
  if (/^https?:/i.test(url)) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        const blob = await response.blob();
        url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('photo'));
          reader.readAsDataURL(blob);
        });
      }
    } catch {
      // The image element can still decode a URL the bucket allows.
    }
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('photo'));
      if (!url.startsWith('data:')) el.crossOrigin = 'anonymous';
      el.src = url;
    });
    const max = maxSide;
    const scale = Math.min(max / img.width, max / img.height, 1);
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return embeddedOriginal(url);
    ctx.drawImage(img, 0, 0, width, height);
    const encoded = canvas.toDataURL('image/jpeg', 0.72);
    const comma = encoded.indexOf(',');
    return comma >= 0 ? { base64: encoded.slice(comma + 1), extension: 'jpeg' } : null;
  } catch {
    return embeddedOriginal(url);
  }
}

function namesClose(a: string, b: string): boolean {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  if (shorter.length < 6 || !longer.startsWith(shorter)) return false;
  return longer.length === shorter.length || longer[shorter.length] === ' ';
}

type DemandPhoto = {
  id: string;
  imageUrl: string;
  productName: string;
  fulfilledName: string;
  fulfilledMedicineId: string;
  orderId: string;
};

async function loadDemandPhotos(orderIds: string[], demandIds: string[]): Promise<DemandPhoto[]> {
  const photos: DemandPhoto[] = [];
  const seen = new Set<string>();
  const take = (id: string, data: Record<string, unknown>) => {
    if (seen.has(id)) return;
    const imageUrl = demandImageUrl(data.imageUrl ?? data.image ?? data.photoUrl);
    if (!imageUrl) return;
    seen.add(id);
    photos.push({
      id,
      imageUrl,
      productName: String(data.productName || ''),
      fulfilledName: String(data.fulfilledMedicineName || ''),
      fulfilledMedicineId: String(data.fulfilledMedicineId || ''),
      orderId: String(data.orderId || ''),
    });
  };

  const runChunks = async (ids: string[], field: 'orderId' | 'id') => {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    for (let i = 0; i < unique.length; i += 10) {
      const chunk = unique.slice(i, i + 10);
      try {
        const snap = await getDocs(
          query(
            collection(db, 'product_demands'),
            where(field === 'id' ? documentId() : 'orderId', 'in', chunk)
          )
        );
        snap.docs.forEach((item) => take(item.id, item.data() as Record<string, unknown>));
      } catch (error) {
        console.warn('Product summary: demand photo lookup failed', error);
      }
    }
  };

  await runChunks(orderIds, 'orderId');
  await runChunks(
    demandIds.filter((id) => !seen.has(id)),
    'id'
  );
  return photos;
}

function demandPhotoForRow(
  row: { medicineId: string; medicineName: string; demandIds: Set<string>; orderIds: Set<string> },
  photos: DemandPhoto[]
): string {
  for (const photo of photos) {
    if (row.demandIds.has(photo.id)) return photo.imageUrl;
  }
  for (const photo of photos) {
    const sameOrder = Boolean(photo.orderId) && row.orderIds.has(photo.orderId);
    const sameMedicine = Boolean(row.medicineId) && photo.fulfilledMedicineId === row.medicineId;
    const sameName =
      namesClose(row.medicineName, photo.productName) || namesClose(row.medicineName, photo.fulfilledName);
    if (sameMedicine && sameOrder) return photo.imageUrl;
    if (sameOrder && sameName) return photo.imageUrl;
  }
  return '';
}

function embeddedOriginal(url: string): { base64: string; extension: 'jpeg' | 'png' } | null {
  const match = url.trim().match(/^data:image\/(png|jpe?g)(?:;[^,]*)?;base64,([\s\S]+)$/i);
  if (!match) return null;
  const base64 = match[2].replace(/\s+/g, '');
  if (base64.length < 20) return null;
  return { base64, extension: match[1].toLowerCase() === 'png' ? 'png' : 'jpeg' };
}

function excelCell(value: string | number): string | number {
  if (typeof value !== 'string' || value.length <= EXCEL_CELL_TEXT_MAX) return value;
  return value.slice(0, EXCEL_CELL_TEXT_MAX);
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
          imageUrl: firstCatalogImage(med.imageUrl),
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
      demandImageUrl: string;
      demandIds: Set<string>;
      orderIds: Set<string>;
    }
  >();

  for (const order of orders) {
    for (const medicine of order.medicines) {
      const key = productAggregateKey(medicine);
      const medInfo = medicine.medicineId ? medicineMap.get(medicine.medicineId) : undefined;
      const manufacturer = medInfo?.manufacturer || medicine.manufacturerName || 'N/A';
      const packaging = medInfo?.packaging || medicine.requestedUnit?.trim() || '—';
      const qty = medicine.quantity || 0;

      const linePhoto = demandImageUrl(medicine.imageUrl);
      const demandId = medicine.productDemandId?.trim() || '';
      const existing = productAggregate.get(key);
      if (existing) {
        existing.totalQty += qty;
        existing.orderIds.add(order.id);
        if (linePhoto && !existing.demandImageUrl) existing.demandImageUrl = linePhoto;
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
          demandImageUrl: linePhoto,
          demandIds: new Set(demandId ? [demandId] : []),
          orderIds: new Set(order.id ? [order.id] : []),
        });
      }
    }
  }

  const aggregateRows = [...productAggregate.values()];
  const demandPhotos = await loadDemandPhotos(
    aggregateRows.flatMap((row) => [...row.orderIds]),
    aggregateRows.flatMap((row) => [...row.demandIds])
  );
  for (const row of aggregateRows) {
    if (row.demandImageUrl) continue;
    row.demandImageUrl = demandPhotoForRow(row, demandPhotos);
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
      'Image',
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
      '',
      formatBestDiscountVendorLabel(best),
      row.manufacturer,
      p1,
      p2,
      p3,
      p4,
      p5,
    ].map(excelCell));
  });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Product Summary');
  ws.columns = [
    { width: 6 },
    { width: 16 },
    { width: 40 },
    { width: 18 },
    { width: 16, alignment: { horizontal: 'center', vertical: 'middle' } },
    { width: 12, alignment: { horizontal: 'center', vertical: 'middle' } },
    { width: 16 },
    { width: 14 },
    { width: 36 },
    { width: 30 },
    { width: 28 },
    { width: 28 },
    { width: 28 },
    { width: 28 },
    { width: 28 },
  ];
  const header = ws.addRow(excelData[0]);
  header.font = { bold: true };
  const imageColumn = 7;

  const imagesSheet = wb.addWorksheet('Images');
  imagesSheet.columns = [{ width: 42 }, { width: 56 }];
  const imagesHeader = imagesSheet.addRow(['Product', 'Photo']);
  imagesHeader.font = { bold: true };
  imagesSheet.getCell('A1').note = 'Click a photo on Product Summary to open the larger picture here.';

  for (let index = 0; index < rows.length; index += 1) {
    const excelRow = ws.addRow(excelData[index + 1]);
    const src = rows[index].demandImageUrl || rows[index].productImageUrl;
    const photo = src ? await excelThumbnail(src, 800) : null;
    if (!photo) continue;
    excelRow.height = 48;
    const imageId = wb.addImage({ base64: photo.base64, extension: photo.extension });
    const rowIndex = excelRow.number - 1;
    const photoRow = imagesSheet.addRow([rows[index].medicineName, '']);
    photoRow.height = 280;
    photoRow.getCell(1).alignment = { vertical: 'middle', wrapText: true };
    ws.addImage(imageId, {
      tl: { col: imageColumn, row: rowIndex },
      ext: { width: 60, height: 60 },
      editAs: 'oneCell',
      hyperlinks: {
        hyperlink: `#Images!A${photoRow.number}`,
        tooltip: 'Open larger image',
      },
    });
    imagesSheet.addImage(imageId, {
      tl: { col: 1, row: photoRow.number - 1 },
      ext: { width: 360, height: 360 },
      editAs: 'oneCell',
    });
  }

  const dateStr = istDateStampCompact();
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename}-${dateStr}.xlsx`;
  link.click();
  URL.revokeObjectURL(url);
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
