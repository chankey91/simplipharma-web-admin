import {
  collection,
  getDocs,
  doc,
  updateDoc,
  query,
  where,
  documentId,
  Timestamp,
  getDoc,
  setDoc,
  deleteDoc,
  writeBatch,
  deleteField,
  limit,
  db,
  functions,
} from './firebase';
import { httpsCallable } from 'firebase/functions';
import { nestedFirestoreTimestamp } from '../utils/firestoreTimestamps';
import { Medicine, StockBatch } from '../types';
import { standardDiscountFromStockBatch } from '../utils/orderFulfillmentDiscount';
import { allocateSpsProductId } from '../utils/spsProductId';
import { resolveGstRate } from '../utils/gstRate';
import {
  defaultNonReturnableForMedicine,
  matchesDefaultNonReturnable,
} from '../utils/nonReturnableDefault';

/** Top-level collection for on-hand lots (transactional). Master stays on `medicines`. */
export const MEDICINE_BATCHES_COLLECTION = 'medicineBatches';

/**
 * While true, stock mutations also keep the legacy embedded `stockBatches` array
 * on the medicine doc in sync (safe cutover / rollback).
 * Off on simplipharma-dev after soak testing — source of truth is medicineBatches only.
 */
export const DUAL_WRITE_EMBEDDED_STOCK_BATCHES = false;

export const MEDICINE_MIGRATION_VERSION = 2;

/**
 * Firestore Timestamp, Date, ISO string, or plain { seconds, nanoseconds } → Date.
 * Missing or invalid → undefined (caller should treat as "no expiry" / not expired for allocation UI).
 */
export function normalizeFirestoreDate(val: any): Date | undefined {
  if (val == null || val === '') return undefined;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? undefined : val;
  }
  if (typeof val.toDate === 'function') {
    try {
      const d = val.toDate();
      return d instanceof Date && !isNaN(d.getTime()) ? d : undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    return isNaN(d.getTime()) ? undefined : d;
  }
  if (typeof val === 'object' && typeof val.seconds === 'number') {
    const d = new Date(
      val.seconds * 1000 + (typeof val.nanoseconds === 'number' ? val.nanoseconds / 1e6 : 0)
    );
    return isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

function normalizeBatchQuantity(batch: any): number {
  if (typeof batch.quantity === 'number' && !isNaN(batch.quantity)) {
    return Math.max(0, batch.quantity);
  }
  const n = parseFloat(String(batch.quantity ?? '0'));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function parseOptionalPositiveNumber(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = typeof val === 'number' ? val : parseFloat(String(val));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function mapBatchLandedCost(batch: any): { landedUnitCostExGst?: number } {
  const landed = parseOptionalPositiveNumber(batch.landedUnitCostExGst);
  return landed !== undefined ? { landedUnitCostExGst: landed } : {};
}

function appendLandedCostToFirestoreBatch(firestoreBatch: Record<string, unknown>, b: any): void {
  const landed = parseOptionalPositiveNumber(b.landedUnitCostExGst);
  if (landed !== undefined) {
    firestoreBatch.landedUnitCostExGst = landed;
  }
}

/** Buy schemePaidQty, get schemeFreeQty free; accepts legacy purchaseSchemeDeal / purchaseSchemeFree on batches. */
function normalizeSchemeFromBatch(batch: any): { schemePaidQty?: number; schemeFreeQty?: number } {
  const paidRaw = batch.schemePaidQty ?? batch.purchaseSchemeDeal;
  const freeRaw = batch.schemeFreeQty ?? batch.purchaseSchemeFree;
  if (paidRaw == null || paidRaw === '' || freeRaw == null || freeRaw === '') return {};
  const p = typeof paidRaw === 'number' ? paidRaw : parseFloat(String(paidRaw));
  const f = typeof freeRaw === 'number' ? freeRaw : parseFloat(String(freeRaw));
  if (isNaN(p) || isNaN(f) || p <= 0 || f <= 0) return {};
  return { schemePaidQty: Math.floor(p), schemeFreeQty: Math.floor(f) };
}

function appendSchemeFieldsToFirestoreBatch(firestoreBatch: any, b: any) {
  const s = normalizeSchemeFromBatch(b);
  if (s.schemePaidQty != null && s.schemeFreeQty != null) {
    firestoreBatch.schemePaidQty = s.schemePaidQty;
    firestoreBatch.schemeFreeQty = s.schemeFreeQty;
  }
}

function batchKey(batchNumber: string | undefined | null): string {
  return String(batchNumber ?? '')
    .trim()
    .toLowerCase();
}

function signatureNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = typeof val === 'number' ? val : parseFloat(String(val));
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null;
}

/** Fields that matter for a medicineBatches write. Ignores a missing purchaseDate so a fresh Timestamp.now() stamp does not rewrite every legacy lot. */
function batchWriteSignature(data: Record<string, any>, includePurchaseDate: boolean): string {
  return JSON.stringify({
    medicineId: String(data.medicineId || ''),
    batchNumber: String(data.batchNumber || '').trim(),
    quantity: signatureNumber(data.quantity) ?? 0,
    expiryDate: normalizeFirestoreDate(data.expiryDate)?.getTime() ?? null,
    mfgDate: normalizeFirestoreDate(data.mfgDate)?.getTime() ?? null,
    purchaseDate: includePurchaseDate
      ? normalizeFirestoreDate(data.purchaseDate)?.getTime() ?? null
      : null,
    purchasePrice: signatureNumber(data.purchasePrice),
    mrp: signatureNumber(data.mrp),
    discountPercentage: signatureNumber(data.discountPercentage),
    standardDiscount: signatureNumber(data.standardDiscount),
    schemePaidQty: signatureNumber(data.schemePaidQty),
    schemeFreeQty: signatureNumber(data.schemeFreeQty),
    nonReturnable: data.nonReturnable === true,
    nrxDrug: data.nrxDrug === true,
    invoiceBatchNumber: String(data.invoiceBatchNumber || ''),
    landedUnitCostExGst: signatureNumber(data.landedUnitCostExGst),
  });
}

function sameBatchDocument(existing: Record<string, any>, next: Record<string, any>): boolean {
  const existingHasPurchaseDate = normalizeFirestoreDate(existing.purchaseDate) != null;
  return (
    batchWriteSignature(existing, existingHasPurchaseDate) ===
    batchWriteSignature(next, existingHasPurchaseDate)
  );
}

function toFirestoreTimestamp(val: any): Timestamp | undefined {
  if (val == null || val === '') return undefined;
  if (val instanceof Timestamp) return val;
  if (typeof val?.toDate === 'function') {
    try {
      return Timestamp.fromDate(val.toDate());
    } catch {
      return undefined;
    }
  }
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? undefined : Timestamp.fromDate(val);
  }
  const d = new Date(val);
  return isNaN(d.getTime()) ? undefined : Timestamp.fromDate(d);
}

function parseMrp(rawMrp: unknown): number | undefined {
  if (rawMrp === undefined || rawMrp === null) return undefined;
  if (typeof rawMrp === 'number') return isNaN(rawMrp) ? undefined : rawMrp;
  if (typeof rawMrp === 'string') {
    const trimmed = rawMrp.trim();
    if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined') return undefined;
    const parsed = parseFloat(trimmed);
    return !isNaN(parsed) ? parsed : undefined;
  }
  if (typeof rawMrp === 'object' && rawMrp !== null && 'value' in (rawMrp as object)) {
    return parseMrp((rawMrp as { value: unknown }).value);
  }
  return undefined;
}

/** Normalize a raw batch (embedded or medicineBatches doc) into StockBatch. */
export function parseStockBatchFromRaw(
  batch: any,
  opts?: { docId?: string; medicineId?: string; gstRate?: number }
): StockBatch {
  const mrpValue = parseMrp(batch.mrp);
  const gstRate = opts?.gstRate ?? 5;
  return {
    id: String(opts?.docId || batch.id || ''),
    ...(opts?.medicineId || batch.medicineId
      ? { medicineId: String(opts?.medicineId || batch.medicineId) }
      : {}),
    batchNumber: String(batch.batchNumber ?? '').trim(),
    quantity: normalizeBatchQuantity(batch),
    expiryDate: normalizeFirestoreDate(batch.expiryDate),
    mfgDate: normalizeFirestoreDate(batch.mfgDate),
    purchaseDate: normalizeFirestoreDate(batch.purchaseDate),
    purchasePrice:
      batch.purchasePrice !== undefined && batch.purchasePrice !== null
        ? typeof batch.purchasePrice === 'number'
          ? batch.purchasePrice
          : parseFloat(String(batch.purchasePrice))
        : undefined,
    mrp: mrpValue,
    discountPercentage:
      batch.discountPercentage !== undefined && batch.discountPercentage !== null
        ? typeof batch.discountPercentage === 'number'
          ? batch.discountPercentage
          : parseFloat(String(batch.discountPercentage))
        : undefined,
    standardDiscount: standardDiscountFromStockBatch(
      { ...batch, mrp: mrpValue, purchasePrice: batch.purchasePrice },
      gstRate
    ),
    ...(batch.nonReturnable === true ? { nonReturnable: true as const } : {}),
    ...(batch.nrxDrug === true ? { nrxDrug: true as const } : {}),
    ...(String(batch.invoiceBatchNumber || '').trim()
      ? { invoiceBatchNumber: String(batch.invoiceBatchNumber).trim() }
      : {}),
    ...mapBatchLandedCost(batch),
    ...normalizeSchemeFromBatch(batch),
  };
}

/** Serialize a StockBatch for Firestore (medicineBatches doc or embedded array element). */
export function serializeBatchForFirestore(
  b: StockBatch | Record<string, any>,
  medicineId?: string
): Record<string, any> {
  const firestoreBatch: Record<string, any> = {
    id: b.id || Date.now().toString(),
    batchNumber: String(b.batchNumber ?? '').trim(),
    quantity: normalizeBatchQuantity(b),
  };

  if (medicineId || (b as StockBatch).medicineId) {
    firestoreBatch.medicineId = medicineId || (b as StockBatch).medicineId;
  }

  const expiry = toFirestoreTimestamp(b.expiryDate);
  if (expiry) firestoreBatch.expiryDate = expiry;
  const mfg = toFirestoreTimestamp(b.mfgDate);
  if (mfg) firestoreBatch.mfgDate = mfg;
  const purchase = toFirestoreTimestamp(b.purchaseDate);
  if (purchase) firestoreBatch.purchaseDate = purchase;
  else if (!(b as any).purchaseDate) {
    firestoreBatch.purchaseDate = nestedFirestoreTimestamp();
  }

  if (b.purchasePrice !== undefined && b.purchasePrice !== null) {
    firestoreBatch.purchasePrice =
      typeof b.purchasePrice === 'number' ? b.purchasePrice : parseFloat(String(b.purchasePrice));
  }
  if (b.mrp !== undefined && b.mrp !== null) {
    const mrpValue = typeof b.mrp === 'number' ? b.mrp : parseFloat(String(b.mrp));
    if (!isNaN(mrpValue)) firestoreBatch.mrp = mrpValue;
  }
  if (b.discountPercentage !== undefined && b.discountPercentage !== null) {
    const discountValue =
      typeof b.discountPercentage === 'number'
        ? b.discountPercentage
        : parseFloat(String(b.discountPercentage));
    if (!isNaN(discountValue)) firestoreBatch.discountPercentage = discountValue;
  }
  if (b.standardDiscount !== undefined && b.standardDiscount !== null) {
    const stdValue =
      typeof b.standardDiscount === 'number'
        ? b.standardDiscount
        : parseFloat(String(b.standardDiscount));
    if (!isNaN(stdValue)) firestoreBatch.standardDiscount = stdValue;
  }

  appendLandedCostToFirestoreBatch(firestoreBatch, b);
  appendSchemeFieldsToFirestoreBatch(firestoreBatch, b);
  if ((b as any).nonReturnable === true) {
    firestoreBatch.nonReturnable = true;
  }
  if ((b as any).nrxDrug === true) {
    firestoreBatch.nrxDrug = true;
  }
  const invoiceBatch = String((b as any).invoiceBatchNumber ?? '').trim();
  if (invoiceBatch) {
    firestoreBatch.invoiceBatchNumber = invoiceBatch;
  }

  return firestoreBatch;
}

export function computeBatchAggregates(batches: StockBatch[]): {
  stock: number;
  nearestExpiry: Date | null;
  activeBatchCount: number;
} {
  let stock = 0;
  let nearestExpiry: Date | null = null;
  let activeBatchCount = 0;

  for (const b of batches) {
    const qty = normalizeBatchQuantity(b);
    stock += qty;
    if (qty <= 0) continue;
    activeBatchCount += 1;
    const exp = normalizeFirestoreDate(b.expiryDate);
    if (exp && (!nearestExpiry || exp.getTime() < nearestExpiry.getTime())) {
      nearestExpiry = exp;
    }
  }

  return { stock, nearestExpiry, activeBatchCount };
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) ? n : undefined;
}

function parseGstRate(data: any): number {
  return resolveGstRate(data?.gstRate);
}

function masterFromDoc(
  docSnapshot: { id: string; data: () => any },
  stockBatches?: StockBatch[]
): Medicine {
  const data = docSnapshot.data();
  const gstRate = parseGstRate(data);
  const batches = stockBatches;
  const fromBatches = batches && batches.length > 0 ? computeBatchAggregates(batches) : null;

  const stock =
    fromBatches?.stock ??
    (typeof data.stock === 'number'
      ? data.stock
      : typeof data.currentStock === 'number'
        ? data.currentStock
        : 0);

  const { stockBatches: _ignored, ...dataWithoutBatches } = data;

  return {
    id: docSnapshot.id,
    ...dataWithoutBatches,
    name: String(data.name || ''),
    manufacturer: String(data.manufacturer || ''),
    category: String(data.category || ''),
    code: data.code ? String(data.code) : undefined,
    productId: data.productId ? String(data.productId) : undefined,
    unit: data.unit ? String(data.unit) : undefined,
    stock,
    currentStock: stock,
    nearestExpiry:
      fromBatches?.nearestExpiry ??
      normalizeFirestoreDate(data.nearestExpiry) ??
      normalizeFirestoreDate(data.expiryDate),
    activeBatchCount: fromBatches?.activeBatchCount ?? data.activeBatchCount ?? batches?.length,
    price: data.price || data.mrp || 0,
    lastPurchasePrice: parseOptionalNumber(data.lastPurchasePrice),
    lastPurchasePriceAt: normalizeFirestoreDate(data.lastPurchasePriceAt),
    lastPurchaseInvoiceId: data.lastPurchaseInvoiceId
      ? String(data.lastPurchaseInvoiceId)
      : undefined,
    stockBatches: batches,
    gstRate,
    description: data.description != null ? String(data.description) : undefined,
    nonReturnable:
      data.nonReturnable === true ? true : data.nonReturnable === false ? false : undefined,
  };
}

async function fetchMedicineBatchDocs(medicineId: string, gstRate: number): Promise<StockBatch[]> {
  const snapshot = await getDocs(
    query(collection(db, MEDICINE_BATCHES_COLLECTION), where('medicineId', '==', medicineId))
  );
  if (snapshot.empty) return [];
  return snapshot.docs.map((d) =>
    parseStockBatchFromRaw(d.data(), { docId: d.id, medicineId, gstRate })
  );
}

/** Load batches for one medicine from medicineBatches (preferred). */
export const getMedicineBatches = async (medicineId: string): Promise<StockBatch[]> => {
  const medicineDoc = await getDoc(doc(db, 'medicines', medicineId));
  const gstRate = medicineDoc.exists() ? parseGstRate(medicineDoc.data()) : 5;
  return fetchMedicineBatchDocs(medicineId, gstRate);
};

/**
 * Prefer medicineBatches; fall back to embedded stockBatches when collection has
 * no rows for this medicine (pre-migration / dual-write window).
 */
export const loadBatchesForMedicine = async (
  medicineId: string,
  embeddedFallback?: any[],
  gstRate: number = 5
): Promise<StockBatch[]> => {
  const fromCollection = await fetchMedicineBatchDocs(medicineId, gstRate);
  if (fromCollection.length > 0) return fromCollection;

  if (Array.isArray(embeddedFallback) && embeddedFallback.length > 0) {
    return embeddedFallback.map((b) =>
      parseStockBatchFromRaw(b, { docId: b.id, medicineId, gstRate })
    );
  }
  return [];
};

/** One full collection read of medicineBatches, grouped by medicineId. */
export const getAllMedicineBatchesGrouped = async (): Promise<Map<string, StockBatch[]>> => {
  const snapshot = await getDocs(collection(db, MEDICINE_BATCHES_COLLECTION));
  const map = new Map<string, StockBatch[]>();
  for (const d of snapshot.docs) {
    const data = d.data();
    const medicineId = String(data.medicineId || '');
    if (!medicineId) continue;
    const list = map.get(medicineId) || [];
    list.push(parseStockBatchFromRaw(data, { docId: d.id, medicineId }));
    map.set(medicineId, list);
  }
  return map;
};

async function persistMedicineStockState(
  medicineId: string,
  batches: StockBatch[]
): Promise<void> {
  const medicineRef = doc(db, 'medicines', medicineId);
  const aggregates = computeBatchAggregates(batches);
  const embedded = batches.map((b) => serializeBatchForFirestore(b, medicineId));

  // Remove medicineId from embedded array elements (legacy shape had no medicineId)
  const embeddedLegacy = embedded.map(({ medicineId: _m, ...rest }) => rest);

  const updateData: Record<string, any> = {
    stock: aggregates.stock,
    currentStock: aggregates.stock,
    activeBatchCount: aggregates.activeBatchCount,
    nearestExpiry: aggregates.nearestExpiry
      ? Timestamp.fromDate(aggregates.nearestExpiry)
      : null,
  };

  if (DUAL_WRITE_EMBEDDED_STOCK_BATCHES) {
    updateData.stockBatches = embeddedLegacy;
  } else {
    // Strip legacy embedded array if still present on the master doc
    updateData.stockBatches = deleteField();
  }

  await updateDoc(medicineRef, updateData);
}

/**
 * Replace all medicineBatches docs for a medicine with the given in-memory list,
 * then update master aggregates (+ dual-write embedded if enabled).
 */
async function replaceMedicineBatchesDocs(
  medicineId: string,
  batches: StockBatch[],
  /** Batches just loaded for this medicine. Skips a second full batch read. */
  preloadedExisting?: StockBatch[]
): Promise<void> {
  // Prefer updating in place by batchNumber to keep stable doc ids across merges.
  // A renamed lot keeps its document id so the old row is not deleted and recreated.
  const existingByKey = new Map<string, { id: string; data: Record<string, any> }>();
  const existingIds = new Set<string>();
  const existingRows: Array<{ id: string; batchNumber: string }> = [];

  if (preloadedExisting) {
    for (const batch of preloadedExisting) {
      if (!batch.id) continue;
      const data = serializeBatchForFirestore(batch, medicineId) as Record<string, any>;
      existingByKey.set(batchKey(batch.batchNumber), { id: batch.id, data });
      existingIds.add(batch.id);
      existingRows.push({ id: batch.id, batchNumber: batch.batchNumber });
    }
  } else {
    const existingSnap = await getDocs(
      query(collection(db, MEDICINE_BATCHES_COLLECTION), where('medicineId', '==', medicineId))
    );
    for (const d of existingSnap.docs) {
      existingByKey.set(batchKey(d.data().batchNumber), { id: d.id, data: d.data() });
      existingIds.add(d.id);
      existingRows.push({ id: d.id, batchNumber: String(d.data().batchNumber || '') });
    }
  }

  const desiredKeys = new Set(batches.map((b) => batchKey(b.batchNumber)));
  const desiredIds = new Set(batches.map((b) => b.id).filter(Boolean));
  const finalized: StockBatch[] = [];

  let batchWriter = writeBatch(db);
  let opCount = 0;
  const flush = async (force = false) => {
    if (opCount === 0) return;
    if (!force && opCount < 450) return;
    await batchWriter.commit();
    batchWriter = writeBatch(db);
    opCount = 0;
  };

  // Delete docs whose batch number and document id are both gone.
  for (const row of existingRows) {
    if (!desiredKeys.has(batchKey(row.batchNumber)) && !desiredIds.has(row.id)) {
      batchWriter.delete(doc(db, MEDICINE_BATCHES_COLLECTION, row.id));
      opCount += 1;
      await flush();
    }
  }

  for (const b of batches) {
    const key = batchKey(b.batchNumber);
    const existing = existingByKey.get(key);
    const stableId = b.id && existingIds.has(b.id) ? b.id : existing?.id;
    const ref = stableId
      ? doc(db, MEDICINE_BATCHES_COLLECTION, stableId)
      : doc(collection(db, MEDICINE_BATCHES_COLLECTION));
    const payload = serializeBatchForFirestore({ ...b, id: ref.id }, medicineId);
    payload.id = ref.id;
    finalized.push({ ...b, id: ref.id, medicineId });
    const unchanged =
      existing != null &&
      stableId === existing.id &&
      sameBatchDocument(existing.data, payload);
    if (unchanged) continue;
    batchWriter.set(ref, payload);
    opCount += 1;
    await flush();
  }
  await flush(true);

  await persistMedicineStockState(medicineId, finalized);
}

/** Upsert a single batch doc by batchNumber (merge qty / fields), update aggregates. */
async function upsertMedicineBatchDoc(
  medicineId: string,
  batchInput: Omit<StockBatch, 'id'> & { id?: string },
  mode: 'addQty' | 'set'
): Promise<StockBatch[]> {
  return upsertMedicineBatchesDocs(medicineId, [{ batch: batchInput, mode }]);
}

function mergeBatchIntoList(
  batches: StockBatch[],
  batchInput: Omit<StockBatch, 'id'> & { id?: string },
  mode: 'addQty' | 'set',
  medicineId: string,
  gstRate: number
): StockBatch[] {
  const key = batchKey(batchInput.batchNumber);
  const idx = batches.findIndex((b) => batchKey(b.batchNumber) === key);
  const incoming = serializeBatchForFirestore(
    {
      id: batchInput.id || Date.now().toString(),
      ...batchInput,
    } as StockBatch,
    medicineId
  );

  if (idx >= 0) {
    const existing = batches[idx];
    const nextQty =
      mode === 'addQty'
        ? normalizeBatchQuantity(existing) + normalizeBatchQuantity(batchInput)
        : normalizeBatchQuantity(batchInput);

    batches[idx] = parseStockBatchFromRaw(
      {
        ...serializeBatchForFirestore(existing, medicineId),
        ...incoming,
        quantity: nextQty,
        id: existing.id,
        medicineId,
        nonReturnable:
          batchInput.nonReturnable === false
            ? undefined
            : batchInput.nonReturnable === true || existing.nonReturnable === true
              ? true
              : undefined,
        nrxDrug: batchInput.nrxDrug === true || existing.nrxDrug === true ? true : undefined,
        invoiceBatchNumber:
          String(batchInput.invoiceBatchNumber || '').trim() ||
          existing.invoiceBatchNumber ||
          undefined,
      },
      { docId: existing.id, medicineId, gstRate }
    );
  } else {
    const newId = batchInput.id || doc(collection(db, MEDICINE_BATCHES_COLLECTION)).id;
    batches.push(
      parseStockBatchFromRaw(
        { ...incoming, id: newId, quantity: normalizeBatchQuantity(batchInput) },
        { docId: newId, medicineId, gstRate }
      )
    );
  }
  return batches;
}

/** Upsert multiple batches on one medicine in a single read/write. */
export async function upsertMedicineBatchesDocs(
  medicineId: string,
  ops: Array<{ batch: Omit<StockBatch, 'id'> & { id?: string }; mode: 'addQty' | 'set' }>
): Promise<StockBatch[]> {
  if (!ops.length) return [];

  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) {
    throw new Error('Medicine not found');
  }

  const gstRate = parseGstRate(medicineDoc.data());
  const loaded = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );
  const existingSnapshot = loaded.map((batch) => ({ ...batch }));
  let batches = loaded;

  for (const op of ops) {
    if (!op.batch?.batchNumber) continue;
    batches = mergeBatchIntoList(batches, op.batch, op.mode, medicineId, gstRate);
  }

  await replaceMedicineBatchesDocs(medicineId, batches, existingSnapshot);
  return batches;
}

export const getAllMedicines = async (): Promise<Medicine[]> => {
  const medicinesCol = collection(db, 'medicines');
  const snapshot = await getDocs(medicinesCol);

  // Prefer one collection read of medicineBatches over N per-medicine queries
  const grouped = await getAllMedicineBatchesGrouped();

  return snapshot.docs.map((docSnapshot) => {
    const data = docSnapshot.data();
    const gstRate = parseGstRate(data);
    let batches: StockBatch[] | undefined;

    const fromCollection = grouped.get(docSnapshot.id);
    if (fromCollection && fromCollection.length > 0) {
      batches = fromCollection.map((b) =>
        parseStockBatchFromRaw(
          { ...b, expiryDate: b.expiryDate, mfgDate: b.mfgDate, purchaseDate: b.purchaseDate },
          { docId: b.id, medicineId: docSnapshot.id, gstRate }
        )
      );
    } else if (Array.isArray(data.stockBatches) && data.stockBatches.length > 0) {
      // Fallback for pre-migration / dual-write window
      batches = data.stockBatches.map((b: any) =>
        parseStockBatchFromRaw(b, { docId: b.id, medicineId: docSnapshot.id, gstRate })
      );
    } else {
      batches = [];
    }

    return masterFromDoc(docSnapshot, batches);
  });
};

/** Master fields only — no batch hydration (lighter list reads). */
export const getAllMedicinesMasterOnly = async (): Promise<Medicine[]> => {
  const snapshot = await getDocs(collection(db, 'medicines'));
  return snapshot.docs.map((docSnapshot) => masterFromDoc(docSnapshot, undefined));
};

export const getMedicineById = async (medicineId: string): Promise<Medicine | null> => {
  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) return null;

  const data = medicineDoc.data();
  const gstRate = parseGstRate(data);
  const batches = await loadBatchesForMedicine(medicineId, data.stockBatches, gstRate);
  return masterFromDoc(medicineDoc, batches);
};

/**
 * Resolve a medicine by on-hand batch number via medicineBatches (scales; no full-catalog scan).
 * Prefers a unique match; if multiple medicines share the batch string, returns null.
 */
export const findMedicineByBatchNumberQuery = async (
  batchNumber: string
): Promise<Medicine | null> => {
  const matches = await findMedicinesByBatchNumberQuery(batchNumber);
  if (matches.length === 1) return matches[0];
  return null;
};

/**
 * All medicines that have an on-hand batch matching the given batch number
 * (exact match on medicineBatches.batchNumber, case variants tried).
 */
export const findMedicinesByBatchNumberQuery = async (
  batchNumber: string
): Promise<Medicine[]> => {
  const key = batchNumber.trim();
  if (!key) return [];
  const variants = [...new Set([key, key.toUpperCase(), key.toLowerCase()])];
  const medicineIds = new Set<string>();
  for (const variant of variants) {
    const snap = await getDocs(
      query(
        collection(db, MEDICINE_BATCHES_COLLECTION),
        where('batchNumber', '==', variant),
        limit(25)
      )
    );
    for (const d of snap.docs) {
      const mid = String(d.data().medicineId || '');
      if (mid) medicineIds.add(mid);
    }
  }
  if (medicineIds.size === 0) return [];
  return getMedicinesByIdsWithBatches([...medicineIds]);
};

/** Hydrate specific medicines with batches (order fulfillment). Batched Firestore reads. */
export const getMedicinesByIdsWithBatches = async (
  medicineIds: string[]
): Promise<Medicine[]> => {
  const unique = [...new Set(medicineIds.filter(Boolean))];
  if (unique.length === 0) return [];

  const IN_LIMIT = 30;
  const medicineById = new Map<string, { id: string; data: () => any }>();
  const batchesByMedicine = new Map<string, StockBatch[]>();

  // Masters: documentId() in […] (≤30 per query)
  for (let i = 0; i < unique.length; i += IN_LIMIT) {
    const chunk = unique.slice(i, i + IN_LIMIT);
    const snap = await getDocs(
      query(collection(db, 'medicines'), where(documentId(), 'in', chunk))
    );
    for (const d of snap.docs) {
      medicineById.set(d.id, d);
    }
  }

  // Batches: medicineId in […] (≤30 per query)
  for (let i = 0; i < unique.length; i += IN_LIMIT) {
    const chunk = unique.slice(i, i + IN_LIMIT);
    const snap = await getDocs(
      query(
        collection(db, MEDICINE_BATCHES_COLLECTION),
        where('medicineId', 'in', chunk)
      )
    );
    for (const d of snap.docs) {
      const data = d.data();
      const mid = String(data.medicineId || '');
      if (!mid) continue;
      const gstRate = medicineById.has(mid)
        ? parseGstRate(medicineById.get(mid)!.data())
        : 5;
      const list = batchesByMedicine.get(mid) || [];
      list.push(parseStockBatchFromRaw(data, { docId: d.id, medicineId: mid, gstRate }));
      batchesByMedicine.set(mid, list);
    }
  }

  const results: Medicine[] = [];
  for (const id of unique) {
    const snap = medicineById.get(id);
    if (!snap) continue;
    const data = snap.data();
    const gstRate = parseGstRate(data);
    let batches = batchesByMedicine.get(id) || [];
    // Legacy fallback if collection empty but embedded array still present
    if (
      batches.length === 0 &&
      Array.isArray(data.stockBatches) &&
      data.stockBatches.length > 0
    ) {
      batches = data.stockBatches.map((b: any) =>
        parseStockBatchFromRaw(b, { docId: b.id, medicineId: id, gstRate })
      );
    }
    results.push(masterFromDoc(snap, batches));
  }
  return results;
};

export type SoldBatchRequest = {
  medicineId: string;
  batchNumbers: string[];
};

/** Medicine id, GST, and only the stock lots named in `requests` (margin report). */
export type SoldBatchMedicine = {
  id: string;
  gstRate: number;
  stockBatches: StockBatch[];
};

async function mapPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

function isMissingIndexError(error: unknown): boolean {
  const code = (error as { code?: string })?.code ?? '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return code === 'failed-precondition' || /index/i.test(message);
}

/**
 * Margin only needs the lots that were sold, not every batch on those medicines.
 * Falls back to a full batch read for those medicines if the batch-number index is missing.
 */
export const getMedicinesForSoldBatches = async (
  requests: SoldBatchRequest[]
): Promise<SoldBatchMedicine[]> => {
  const batchesByMedicine = new Map<string, Set<string>>();
  for (const request of requests) {
    const medicineId = request.medicineId?.trim();
    if (!medicineId) continue;
    const set = batchesByMedicine.get(medicineId) ?? new Set<string>();
    for (const batchNumber of request.batchNumbers) {
      const trimmed = batchNumber.trim();
      if (trimmed) set.add(trimmed);
    }
    if (set.size > 0) batchesByMedicine.set(medicineId, set);
  }
  const medicineIds = [...batchesByMedicine.keys()];
  if (medicineIds.length === 0) return [];

  const foundBatches = new Map<string, StockBatch[]>();
  const jobs: Array<{ medicineId: string; batchNumbers: string[] }> = [];
  for (const [medicineId, batchNumbers] of batchesByMedicine) {
    const list = [...batchNumbers];
    for (let i = 0; i < list.length; i += 30) {
      jobs.push({ medicineId, batchNumbers: list.slice(i, i + 30) });
    }
  }

  try {
    await mapPool(jobs, 12, async (job) => {
      const snap = await getDocs(
        query(
          collection(db, MEDICINE_BATCHES_COLLECTION),
          where('medicineId', '==', job.medicineId),
          where('batchNumber', 'in', job.batchNumbers)
        )
      );
      const list = foundBatches.get(job.medicineId) ?? [];
      for (const row of snap.docs) {
        const raw = row.data();
        const gstRate = parseGstRate(raw);
        list.push(
          parseStockBatchFromRaw(raw, {
            docId: row.id,
            medicineId: job.medicineId,
            gstRate,
          })
        );
      }
      foundBatches.set(job.medicineId, list);
    });
  } catch (error) {
    if (!isMissingIndexError(error)) throw error;
    console.warn('Sold-batch query unavailable, loading batches by medicine:', error);
    const full = await getMedicinesByIdsWithBatches(medicineIds);
    return full.map((medicine) => ({
      id: medicine.id,
      gstRate: medicine.gstRate ?? 5,
      stockBatches: medicine.stockBatches ?? [],
    }));
  }

  // Medicine master docs are large. Read one only when the sold lot is not in medicineBatches.
  const missingIds = medicineIds.filter((id) => !(foundBatches.get(id)?.length));
  const gstById = new Map<string, number>();
  const embeddedById = new Map<string, StockBatch[]>();
  const masterChunks: string[][] = [];
  for (let i = 0; i < missingIds.length; i += 30) {
    masterChunks.push(missingIds.slice(i, i + 30));
  }
  await mapPool(masterChunks, 6, async (chunk) => {
    const snap = await getDocs(
      query(collection(db, 'medicines'), where(documentId(), 'in', chunk))
    );
    for (const row of snap.docs) {
      const data = row.data();
      const gstRate = parseGstRate(data);
      gstById.set(row.id, gstRate);
      const wanted = batchesByMedicine.get(row.id);
      if (!wanted || !Array.isArray(data.stockBatches)) continue;
      const matched = data.stockBatches.filter((batch: { batchNumber?: string }) =>
        wanted.has(String(batch.batchNumber || '').trim())
      );
      if (matched.length === 0) continue;
      embeddedById.set(
        row.id,
        matched.map((batch: { id?: string }) =>
          parseStockBatchFromRaw(batch, { docId: batch.id, medicineId: row.id, gstRate })
        )
      );
    }
  });

  return medicineIds.map((id) => ({
    id,
    gstRate: gstById.get(id) ?? 5,
    stockBatches:
      (foundBatches.get(id)?.length ? foundBatches.get(id) : embeddedById.get(id)) ?? [],
  }));
};

export const updateMedicineStock = async (
  medicineId: string,
  updates: {
    stock?: number;
    currentStock?: number;
    expiryDate?: Date;
    batchNumber?: string;
    barcode?: string;
    mrp?: number;
  }
) => {
  const medicineRef = doc(db, 'medicines', medicineId);
  const updateData: any = { ...updates };

  if (updates.expiryDate) {
    updateData.expiryDate = Timestamp.fromDate(updates.expiryDate);
    updateData.nearestExpiry = Timestamp.fromDate(updates.expiryDate);
  }

  await updateDoc(medicineRef, updateData);
};

export const addStockBatch = async (medicineId: string, batch: Omit<StockBatch, 'id'>) => {
  console.log(
    `Adding/merging batch ${batch.batchNumber} qty=${batch.quantity} for medicine ${medicineId}`
  );
  await addStockBatchesToMedicine(medicineId, [batch]);
  console.log(`✓ Medicine ${medicineId} stock batch upserted`);
};

/** Add/merge multiple purchase batches on one medicine in a single read/write. */
export const addStockBatchesToMedicine = async (
  medicineId: string,
  batches: Array<Omit<StockBatch, 'id'>>,
  mode: 'addQty' | 'set' = 'addQty'
): Promise<StockBatch[]> => {
  const ops = batches
    .filter((b) => b?.batchNumber)
    .map((batch) => ({ batch, mode }));
  if (!ops.length) return [];
  return upsertMedicineBatchesDocs(medicineId, ops);
};

export const reduceStockFromBatch = async (
  medicineId: string,
  batchNumber: string,
  quantityToReduce: number
) => {
  await reduceStockBatchesFromMedicine(medicineId, [
    { batchNumber, quantity: quantityToReduce },
  ]);
};

/** Reduce multiple batch quantities on one medicine in a single read/write. */
export const reduceStockBatchesFromMedicine = async (
  medicineId: string,
  deductions: Array<{ batchNumber: string; quantity: number }>
): Promise<StockBatch[]> => {
  const valid = deductions.filter((d) => d.batchNumber && d.quantity > 0);
  if (!valid.length) return [];

  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) {
    throw new Error('Medicine not found');
  }

  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );

  for (const deduction of valid) {
    const key = batchKey(deduction.batchNumber);
    const batchIndex = batches.findIndex((b) => batchKey(b.batchNumber) === key);
    if (batchIndex < 0) {
      throw new Error(`Batch ${deduction.batchNumber} not found for medicine ${medicineId}`);
    }

    const currentQuantity = batches[batchIndex].quantity || 0;
    if (currentQuantity < deduction.quantity) {
      throw new Error(
        `Insufficient stock in batch ${deduction.batchNumber}. Available: ${currentQuantity}, Required: ${deduction.quantity}`
      );
    }

    batches[batchIndex] = {
      ...batches[batchIndex],
      quantity: currentQuantity - deduction.quantity,
    };
    console.log(
      `Reducing stock for medicine ${medicineId}, batch ${deduction.batchNumber}: ${currentQuantity} - ${deduction.quantity} = ${batches[batchIndex].quantity}`
    );
  }

  await replaceMedicineBatchesDocs(medicineId, batches);
  console.log(`✓ Stock reduced successfully for medicine ${medicineId}`);
  return batches;
};

/** Reduce up to `quantityToReduce` (or available). Returns how much was actually reduced. */
export const reduceStockFromBatchSoft = async (
  medicineId: string,
  batchNumber: string,
  quantityToReduce: number
): Promise<{ reduced: number; available: number; shortfall: number }> => {
  const results = await reduceStockBatchesFromMedicineSoft(medicineId, [
    { batchNumber, quantity: quantityToReduce },
  ]);
  return (
    results[0] || {
      batchNumber,
      reduced: 0,
      available: 0,
      shortfall: Math.max(0, quantityToReduce),
    }
  );
};

/** Soft-reduce multiple batches on one medicine in a single read/write. */
export const reduceStockBatchesFromMedicineSoft = async (
  medicineId: string,
  deductions: Array<{ batchNumber: string; quantity: number }>
): Promise<
  Array<{ batchNumber: string; reduced: number; available: number; shortfall: number }>
> => {
  const valid = deductions.filter((d) => d.batchNumber && d.quantity > 0);
  if (!valid.length) return [];

  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) {
    throw new Error('Medicine not found');
  }

  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );

  const results: Array<{
    batchNumber: string;
    reduced: number;
    available: number;
    shortfall: number;
  }> = [];
  let changed = false;

  for (const deduction of valid) {
    const key = batchKey(deduction.batchNumber);
    const batchIndex = batches.findIndex((b) => batchKey(b.batchNumber) === key);
    if (batchIndex < 0) {
      throw new Error(`Batch ${deduction.batchNumber} not found for medicine ${medicineId}`);
    }

    const available = Math.max(0, batches[batchIndex].quantity || 0);
    const reduced = Math.min(available, Math.max(0, deduction.quantity));
    if (reduced > 0) {
      batches[batchIndex] = {
        ...batches[batchIndex],
        quantity: available - reduced,
      };
      changed = true;
    }
    results.push({
      batchNumber: deduction.batchNumber,
      reduced,
      available,
      shortfall: Math.max(0, deduction.quantity - reduced),
    });
  }

  if (changed) {
    await replaceMedicineBatchesDocs(medicineId, batches);
  }
  return results;
};

export const restoreStockToBatch = async (
  medicineId: string,
  batchNumber: string,
  quantityToRestore: number
) => {
  await restoreStockBatchesToMedicine(medicineId, [{ batchNumber, quantity: quantityToRestore }]);
};

export type StockRestoreSpec = {
  batchNumber: string;
  quantity: number;
  expiryDate?: unknown;
  mrp?: number;
  purchasePrice?: number;
};

/** Restore multiple batch quantities on one medicine in a single read/write. */
export const restoreStockBatchesToMedicine = async (
  medicineId: string,
  restores: StockRestoreSpec[],
  options?: { topUpOnly?: boolean }
) => {
  if (!restores.length) return;

  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) {
    throw new Error(`Medicine ${medicineId} not found`);
  }

  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );

  let changed = false;
  for (const restore of restores) {
    if (!restore.batchNumber || restore.quantity <= 0) continue;
    const key = batchKey(restore.batchNumber);
    let batchIndex = batches.findIndex((b) => batchKey(b.batchNumber) === key);
    if (batchIndex === -1) {
      batches.push(
        parseStockBatchFromRaw(
          {
            batchNumber: String(restore.batchNumber).trim(),
            quantity: 0,
            expiryDate: restore.expiryDate,
            mrp: restore.mrp,
            purchasePrice: restore.purchasePrice,
          },
          { medicineId, gstRate }
        )
      );
      batchIndex = batches.length - 1;
    }
    const currentQuantity = batches[batchIndex].quantity || 0;
    const toAdd = options?.topUpOnly
      ? Math.max(0, restore.quantity - currentQuantity)
      : restore.quantity;
    if (toAdd <= 0) continue;
    batches[batchIndex] = {
      ...batches[batchIndex],
      quantity: currentQuantity + toAdd,
    };
    changed = true;
    console.log(
      `Restoring stock for medicine ${medicineId}, batch ${restore.batchNumber}: ${currentQuantity} + ${toAdd} = ${batches[batchIndex].quantity}`
    );
  }

  if (!changed) return;
  await replaceMedicineBatchesDocs(medicineId, batches);
  console.log(`✓ Stock restored successfully`);
};

export const findMedicineByBarcode = async (barcode: string): Promise<Medicine | null> => {
  const medicinesCol = collection(db, 'medicines');

  try {
    const q = query(medicinesCol, where('barcode', '==', barcode));
    const snapshot = await getDocs(q);
    if (!snapshot.empty) {
      return getMedicineById(snapshot.docs[0].id);
    }
  } catch (error) {
    console.warn('Barcode query failed:', error);
  }

  try {
    const codeQuery = query(medicinesCol, where('code', '==', barcode));
    const codeSnapshot = await getDocs(codeQuery);
    if (!codeSnapshot.empty) {
      return getMedicineById(codeSnapshot.docs[0].id);
    }
  } catch (error) {
    console.warn('Code query failed:', error);
  }

  return null;
};

/**
 * Pure filters that operate on an already-loaded medicines array. Prefer these
 * (fed from the cached `useMedicines()` result) over the async variants below to
 * avoid re-reading the whole medicines collection just to compute expiry counts.
 */
export const filterExpiringMedicines = (
  medicines: Medicine[],
  days: number = 30
): Medicine[] => {
  const today = new Date();
  const expiryThreshold = new Date();
  expiryThreshold.setDate(today.getDate() + days);

  return medicines.filter((medicine) => {
    // Prefer nearestExpiry (master aggregate) or soonest batch expiry
    let expiry: Date | undefined = normalizeFirestoreDate(medicine.nearestExpiry);
    if (!expiry && medicine.stockBatches?.length) {
      for (const b of medicine.stockBatches) {
        if (normalizeBatchQuantity(b) <= 0) continue;
        const e = normalizeFirestoreDate(b.expiryDate);
        if (e && (!expiry || e.getTime() < expiry.getTime())) expiry = e;
      }
    }
    if (!expiry) expiry = normalizeFirestoreDate(medicine.expiryDate);
    if (!expiry) return false;
    return expiry <= expiryThreshold && expiry >= today;
  });
};

export const filterExpiredMedicines = (medicines: Medicine[]): Medicine[] => {
  const today = new Date();

  return medicines.filter((medicine) => {
    let expiry: Date | undefined = normalizeFirestoreDate(medicine.nearestExpiry);
    if (!expiry && medicine.stockBatches?.length) {
      for (const b of medicine.stockBatches) {
        if (normalizeBatchQuantity(b) <= 0) continue;
        const e = normalizeFirestoreDate(b.expiryDate);
        if (e && (!expiry || e.getTime() < expiry.getTime())) expiry = e;
      }
    }
    if (!expiry) expiry = normalizeFirestoreDate(medicine.expiryDate);
    if (!expiry) return false;
    return expiry < today;
  });
};

export const getExpiringMedicines = async (_days: number = 30): Promise<Medicine[]> => {
  // Uses Typesense browse + expiryFilter (30-day window on the search API). No full catalog download.
  const { searchMedicinesCatalog } = await import('./medicineSearch');
  const res = await searchMedicinesCatalog('', {
    browse: true,
    hydrate: false,
    limit: 120,
    page: 1,
    expiryFilter: 'expiring',
  });
  return res.medicines;
};

export const getExpiredMedicines = async (): Promise<Medicine[]> => {
  const { searchMedicinesCatalog } = await import('./medicineSearch');
  const res = await searchMedicinesCatalog('', {
    browse: true,
    hydrate: false,
    limit: 120,
    page: 1,
    expiryFilter: 'expired',
  });
  return res.medicines;
};

export const updateMedicine = async (
  medicineId: string,
  updates: Partial<Medicine>
): Promise<void> => {
  const medicineRef = doc(db, 'medicines', medicineId);
  const cleanUpdates: any = {};

  if (updates.name !== undefined) cleanUpdates.name = updates.name;
  if (updates.code !== undefined) cleanUpdates.code = updates.code;
  if (updates.productId !== undefined) cleanUpdates.productId = updates.productId;
  if (updates.category !== undefined) cleanUpdates.category = updates.category;
  if (updates.unit !== undefined) cleanUpdates.unit = updates.unit;
  if (updates.manufacturer !== undefined) cleanUpdates.manufacturer = updates.manufacturer;
  if (updates.gstRate !== undefined) cleanUpdates.gstRate = updates.gstRate;
  if (updates.description !== undefined) cleanUpdates.description = updates.description;
  if (updates.composition !== undefined) cleanUpdates.composition = updates.composition;
  if (updates.dosage !== undefined) cleanUpdates.dosage = updates.dosage;
  if (updates.sideEffects !== undefined) cleanUpdates.sideEffects = updates.sideEffects;

  await updateDoc(medicineRef, cleanUpdates);
};

/** Toggle non-returnable on an existing inventory batch (used when editing PI lines). */
export const setStockBatchNonReturnable = async (
  medicineId: string,
  batchNumber: string,
  nonReturnable: boolean
): Promise<void> => {
  if (!medicineId || !batchNumber) return;

  const medicineDoc = await getDoc(doc(db, 'medicines', medicineId));
  if (!medicineDoc.exists()) return;

  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );

  const key = batchKey(batchNumber);
  const batchIndex = batches.findIndex((b) => batchKey(b.batchNumber) === key);
  if (batchIndex < 0) return;

  if (nonReturnable) {
    batches[batchIndex] = { ...batches[batchIndex], nonReturnable: true };
  } else {
    const { nonReturnable: _n, ...rest } = batches[batchIndex] as StockBatch & {
      nonReturnable?: boolean;
    };
    batches[batchIndex] = rest as StockBatch;
  }

  await replaceMedicineBatchesDocs(medicineId, batches);
};

/** Write the product-level non-returnable choice. False is stored, so the rule does not run again. */
export const setMedicineNonReturnable = async (
  medicineId: string,
  nonReturnable: boolean
): Promise<void> => {
  if (!medicineId) return;
  await updateDoc(doc(db, 'medicines', medicineId), { nonReturnable });
};

/**
 * Return the saved master flag. If it has never been saved, apply the default rule once and store it.
 */
export const ensureMedicineNonReturnable = async (medicine: Medicine): Promise<boolean> => {
  if (typeof medicine.nonReturnable === 'boolean') return medicine.nonReturnable;
  const value = defaultNonReturnableForMedicine(medicine);
  if (medicine.id) {
    await updateDoc(doc(db, 'medicines', medicine.id), { nonReturnable: value });
  }
  return value;
};

/** Toggle NRX flag on an existing inventory batch (used when editing PI lines). */
export const setStockBatchNrxDrug = async (
  medicineId: string,
  batchNumber: string,
  nrxDrug: boolean
): Promise<void> => {
  if (!medicineId || !batchNumber) return;

  const medicineDoc = await getDoc(doc(db, 'medicines', medicineId));
  if (!medicineDoc.exists()) return;

  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );

  const key = batchKey(batchNumber);
  const batchIndex = batches.findIndex((b) => batchKey(b.batchNumber) === key);
  if (batchIndex < 0) return;

  if (nrxDrug) {
    batches[batchIndex] = { ...batches[batchIndex], nrxDrug: true };
  } else {
    const { nrxDrug: _n, ...rest } = batches[batchIndex] as StockBatch & {
      nrxDrug?: boolean;
    };
    batches[batchIndex] = rest as StockBatch;
  }

  await replaceMedicineBatchesDocs(medicineId, batches);
};

export const createMedicine = async (medicineData: Omit<Medicine, 'id'>): Promise<string> => {
  const medicineRef = doc(collection(db, 'medicines'));
  const productId =
    medicineData.productId && String(medicineData.productId).trim()
      ? String(medicineData.productId).trim()
      : await allocateSpsProductId();

  const newMedicine: any = {
    name: medicineData.name,
    category: medicineData.category,
    manufacturer: medicineData.manufacturer,
    productId,
    stock: medicineData.stock || 0,
    currentStock: medicineData.currentStock || medicineData.stock || 0,
    activeBatchCount: 0,
    nearestExpiry: null,
    gstRate:
      medicineData.gstRate !== undefined && medicineData.gstRate !== null
        ? medicineData.gstRate
        : 5,
    price: 0,
    migrationVersion: MEDICINE_MIGRATION_VERSION,
    nonReturnable:
      typeof medicineData.nonReturnable === 'boolean'
        ? medicineData.nonReturnable
        : matchesDefaultNonReturnable({
            name: medicineData.name,
            category: medicineData.category,
            mrp: typeof medicineData.mrp === 'number' ? medicineData.mrp : undefined,
          }),
  };

  if (medicineData.code) newMedicine.code = medicineData.code;
  if (medicineData.unit) newMedicine.unit = medicineData.unit;
  if (medicineData.description) newMedicine.description = medicineData.description;
  if (medicineData.imageUrl) newMedicine.imageUrl = medicineData.imageUrl;

  await setDoc(medicineRef, newMedicine);
  return medicineRef.id;
};

export type StockBatchEdit = {
  batchNumber: string;
  quantity: number;
  expiryDate: Date;
  mrp?: number;
};

/**
 * Replace quantity, expiry, MRP, and batch number on one existing lot.
 * Keeps the same medicineBatches document when the batch number changes.
 * Does not add quantity and does not rewrite past orders.
 */
export const updateStockBatch = async (
  medicineId: string,
  currentBatchNumber: string,
  edit: StockBatchEdit
): Promise<void> => {
  const nextNumber = edit.batchNumber.trim();
  if (!nextNumber) throw new Error('Batch number is required');
  const qty = Math.floor(Number(edit.quantity));
  if (!Number.isFinite(qty) || qty < 0) throw new Error('Enter a quantity of 0 or more');
  if (!(edit.expiryDate instanceof Date) || Number.isNaN(edit.expiryDate.getTime())) {
    throw new Error('Expiry date is required');
  }

  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) throw new Error('Medicine not found');
  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );
  const idx = batches.findIndex((b) => batchKey(b.batchNumber) === batchKey(currentBatchNumber));
  if (idx < 0) throw new Error(`Batch ${currentBatchNumber} not found`);
  const clash = batches.some(
    (b, i) => i !== idx && batchKey(b.batchNumber) === batchKey(nextNumber)
  );
  if (clash) throw new Error(`Batch ${nextNumber} already exists on this medicine`);

  const existing = batches[idx];
  const next: StockBatch = {
    ...existing,
    batchNumber: nextNumber,
    quantity: qty,
    expiryDate: edit.expiryDate,
  };
  if (edit.mrp != null && Number.isFinite(edit.mrp)) next.mrp = edit.mrp;
  else delete next.mrp;
  batches[idx] = next;
  await replaceMedicineBatchesDocs(medicineId, batches);
};

/** Replace quantity on an existing batch. Does not create or delete the batch. */
export const setStockBatchQuantity = async (
  medicineId: string,
  batchNumber: string,
  quantity: number
): Promise<void> => {
  const qty = Math.max(0, Math.floor(Number(quantity) || 0));
  const medicineRef = doc(db, 'medicines', medicineId);
  const medicineDoc = await getDoc(medicineRef);
  if (!medicineDoc.exists()) throw new Error('Medicine not found');
  const gstRate = parseGstRate(medicineDoc.data());
  const batches = await loadBatchesForMedicine(
    medicineId,
    medicineDoc.data()?.stockBatches,
    gstRate
  );
  const existing = batches.find((b) => batchKey(b.batchNumber) === batchKey(batchNumber));
  if (!existing) throw new Error(`Batch ${batchNumber} not found`);
  await upsertMedicineBatchesDocs(medicineId, [
    { batch: { ...existing, quantity: qty }, mode: 'set' },
  ]);
};

export type ZeroAllStockChunk = {
  done: boolean;
  phase: 'batches' | 'medicines';
  nextStartAfterId?: string | null;
  scanned?: number;
  batchesZeroed?: number;
  medicinesUpdated?: number;
};

export const zeroAllStockChunk = async (input?: {
  phase?: 'batches' | 'medicines';
  startAfterId?: string | null;
}): Promise<ZeroAllStockChunk> => {
  const fn = httpsCallable(functions, 'adminZeroAllStock', { timeout: 180000 });
  const res = await fn({
    phase: input?.phase || 'batches',
    startAfterId: input?.startAfterId || '',
  });
  return res.data as ZeroAllStockChunk;
};

/**
 * Delete a medicineBatches doc by id (admin/maintenance). Prefer quantity=0 over delete
 * for normal stock flows.
 */
export const deleteMedicineBatchDoc = async (batchDocId: string): Promise<void> => {
  await deleteDoc(doc(db, MEDICINE_BATCHES_COLLECTION, batchDocId));
};
