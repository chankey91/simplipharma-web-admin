import {
  addDoc,
  collection,
  db,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
  doc,
  writeBatch,
} from './firebase';
import type { PaymentRequest, SoCashRemittance } from '../types';
import {
  approvePaymentRequest,
  getPendingPaymentRequests,
  isSoCollectedCashRequest,
  rejectPaymentRequest,
  resolveSoCashCollector,
} from './paymentRequests';

function toDate(value: unknown): Date | unknown {
  if (!value) return value;
  if (value instanceof Date) return value;
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate();
  }
  const parsed = new Date(value as string);
  return isNaN(parsed.getTime()) ? value : parsed;
}

function parsePaymentRequestDoc(id: string, data: Record<string, unknown>): PaymentRequest {
  return {
    id,
    ...(data as Omit<PaymentRequest, 'id'>),
    createdAt: toDate(data.createdAt),
    updatedAt: toDate(data.updatedAt),
    reviewedAt: toDate(data.reviewedAt),
    remittedAt: toDate(data.remittedAt),
  } as PaymentRequest;
}

function roundMoney2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type SoCashBagRow = {
  salesOfficerId: string;
  salesOfficerName: string;
  unremittedAmount: number;
  remittedAmount: number;
  requestCount: number;
  requests: PaymentRequest[];
};

export type SoCashStatusFilter = 'unremitted' | 'remitted' | 'all';

export type SoCashInvoiceLine = {
  orderId: string;
  invoiceNumber?: string;
  retailerId?: string;
  retailerName?: string;
  amount: number;
  dueAmount?: number;
  paymentRequestId?: string;
};

/** One cash submission from a sales officer, with the invoices they marked. */
export type SoCashSubmission = {
  id: string;
  salesOfficerId: string;
  salesOfficerName: string;
  lines: SoCashInvoiceLine[];
  totalAmount: number;
  cashReference?: string;
  notes?: string;
  paymentRequestIds: string[];
  createdAt?: Date | null;
  /** Built from an older payment request that has no parent submission. */
  synthetic?: boolean;
};

export function isSoCashRemitted(r: PaymentRequest): boolean {
  return r.remittanceStatus === 'remitted';
}

function requestDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    const d = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Date used for range filters: remittedAt for remitted, else approved/created. */
export function soCashRecordDate(r: PaymentRequest): Date | null {
  if (isSoCashRemitted(r)) {
    return requestDate(r.remittedAt) || requestDate(r.reviewedAt) || requestDate(r.createdAt);
  }
  return requestDate(r.reviewedAt) || requestDate(r.createdAt);
}

export function inSoCashDateRange(
  r: PaymentRequest,
  fromMs?: number,
  toMs?: number
): boolean {
  if (fromMs == null && toMs == null) return true;
  const d = soCashRecordDate(r);
  if (!d) return false;
  const t = d.getTime();
  if (fromMs != null && t < fromMs) return false;
  if (toMs != null && t > toMs) return false;
  return true;
}

async function loadApprovedSoCashRequests(): Promise<PaymentRequest[]> {
  const snap = await getDocs(
    query(
      collection(db, 'payment_requests'),
      where('status', '==', 'approved'),
      orderBy('createdAt', 'desc')
    )
  );
  return snap.docs
    .map((d) => parsePaymentRequestDoc(d.id, d.data() as Record<string, unknown>))
    .filter((r) => {
      if (!isSoCollectedCashRequest(r)) return false;
      if (r.remittanceStatus === 'n_a') return false;
      return Number(r.approvedAmount ?? r.requestedAmount ?? 0) > 0.01;
    });
}

/** Approved SO-collected cash not yet remitted to office. */
export async function getUnremittedSoCashRequests(): Promise<PaymentRequest[]> {
  const all = await loadApprovedSoCashRequests();
  return all.filter((r) => !isSoCashRemitted(r));
}

export async function getSoCashRequests(opts?: {
  status?: SoCashStatusFilter;
  fromMs?: number;
  toMs?: number;
}): Promise<PaymentRequest[]> {
  const status = opts?.status ?? 'unremitted';
  const all = await loadApprovedSoCashRequests();
  return all.filter((r) => {
    if (status === 'unremitted' && isSoCashRemitted(r)) return false;
    if (status === 'remitted' && !isSoCashRemitted(r)) return false;
    return inSoCashDateRange(r, opts?.fromMs, opts?.toMs);
  });
}

export function groupUnremittedBySo(requests: PaymentRequest[]): SoCashBagRow[] {
  const map = new Map<string, SoCashBagRow>();
  for (const r of requests) {
    const collector = resolveSoCashCollector(r);
    if (!collector) continue;
    const amount = roundMoney2(Number(r.approvedAmount ?? r.requestedAmount ?? 0));
    const remitted = isSoCashRemitted(r);
    const existing = map.get(collector.id);
    if (existing) {
      if (remitted) existing.remittedAmount = roundMoney2(existing.remittedAmount + amount);
      else existing.unremittedAmount = roundMoney2(existing.unremittedAmount + amount);
      existing.requestCount += 1;
      existing.requests.push(r);
      if (!existing.salesOfficerName && collector.name) {
        existing.salesOfficerName = collector.name;
      }
    } else {
      map.set(collector.id, {
        salesOfficerId: collector.id,
        salesOfficerName: collector.name,
        unremittedAmount: remitted ? 0 : amount,
        remittedAmount: remitted ? amount : 0,
        requestCount: 1,
        requests: [r],
      });
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      b.unremittedAmount + b.remittedAmount - (a.unremittedAmount + a.remittedAmount)
  );
}

/**
 * Stamp collectedBy / remittanceStatus on approved SO cash requests that lack them,
 * and mirror onto order payment rows when found.
 */
export async function backfillSoCashCollectionFields(): Promise<{
  requestsUpdated: number;
  paymentsUpdated: number;
}> {
  const snap = await getDocs(
    query(collection(db, 'payment_requests'), where('status', '==', 'approved'))
  );
  const candidates = snap.docs
    .map((d) => parsePaymentRequestDoc(d.id, d.data() as Record<string, unknown>))
    .filter(isSoCollectedCashRequest);

  let requestsUpdated = 0;
  let paymentsUpdated = 0;

  for (const r of candidates) {
    const collector = resolveSoCashCollector(r);
    if (!collector) continue;

    const needsRequestStamp =
      !r.collectedBySoId ||
      r.remittanceStatus == null ||
      (r.remittanceStatus !== 'remitted' && r.remittanceStatus !== 'unremitted');

    if (needsRequestStamp) {
      await updateDoc(doc(db, 'payment_requests', r.id), {
        collectedBySoId: collector.id,
        collectedBySoName: collector.name,
        remittanceStatus: r.remittanceStatus === 'remitted' ? 'remitted' : 'unremitted',
        updatedAt: serverTimestamp(),
      });
      requestsUpdated += 1;
    }

    try {
      const paySnap = await getDocs(collection(db, 'orders', r.orderId, 'payments'));
      for (const p of paySnap.docs) {
        const data = p.data() as Record<string, unknown>;
        if (data.paymentRequestId !== r.id) continue;
        if (data.settlementKind && data.settlementKind !== 'cash') continue;
        if (data.salesOfficerId && data.remittanceStatus) continue;
        await updateDoc(doc(db, 'orders', r.orderId, 'payments', p.id), {
          collectedBy: collector.name,
          salesOfficerId: collector.id,
          remittanceStatus:
            data.remittanceStatus === 'remitted'
              ? 'remitted'
              : r.remittanceStatus === 'remitted'
                ? 'remitted'
                : 'unremitted',
        });
        paymentsUpdated += 1;
      }
    } catch {
      // Order payments may be missing; request stamp is enough for the SO Cash page.
    }
  }

  return { requestsUpdated, paymentsUpdated };
}

/** Mark all current unremitted SO cash for one officer as remitted. */
export async function remittanceSoCash(payload: {
  salesOfficerId: string;
  salesOfficerName?: string;
  remittedBy: string;
  notes?: string;
  requestIds?: string[];
}): Promise<SoCashRemittance> {
  const all = await getUnremittedSoCashRequests();
  const forSo = all.filter((r) => {
    const c = resolveSoCashCollector(r);
    return c?.id === payload.salesOfficerId;
  });
  const selected = payload.requestIds?.length
    ? forSo.filter((r) => payload.requestIds!.includes(r.id))
    : forSo;

  if (selected.length === 0) {
    throw new Error('No unremitted cash found for this sales officer.');
  }

  const amount = roundMoney2(
    selected.reduce(
      (sum, r) => sum + Number(r.approvedAmount ?? r.requestedAmount ?? 0),
      0
    )
  );
  const paymentRequestIds = selected.map((r) => r.id);
  const remittanceRef = await addDoc(collection(db, 'so_cash_remittances'), {
    salesOfficerId: payload.salesOfficerId,
    salesOfficerName: payload.salesOfficerName || selected[0]?.collectedBySoName || null,
    amount,
    paymentRequestIds,
    remittedBy: payload.remittedBy,
    notes: payload.notes || null,
    remittedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
  });

  // Firestore batches max 500 ops; chunk if needed.
  const chunkSize = 400;
  for (let i = 0; i < selected.length; i += chunkSize) {
    const chunk = selected.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const r of chunk) {
      batch.update(doc(db, 'payment_requests', r.id), {
        remittanceStatus: 'remitted',
        remittanceId: remittanceRef.id,
        remittedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  for (const r of selected) {
    try {
      const paySnap = await getDocs(collection(db, 'orders', r.orderId, 'payments'));
      for (const p of paySnap.docs) {
        const data = p.data() as Record<string, unknown>;
        if (data.paymentRequestId !== r.id) continue;
        if (data.settlementKind && data.settlementKind !== 'cash') continue;
        await updateDoc(doc(db, 'orders', r.orderId, 'payments', p.id), {
          remittanceStatus: 'remitted',
          remittanceId: remittanceRef.id,
        });
      }
    } catch {
      // best-effort mirror
    }
  }

  return {
    id: remittanceRef.id,
    salesOfficerId: payload.salesOfficerId,
    salesOfficerName: payload.salesOfficerName,
    amount,
    paymentRequestIds,
    remittedBy: payload.remittedBy,
    notes: payload.notes,
    remittedAt: new Date(),
    createdAt: new Date(),
  };
}

function parseInvoiceLines(value: unknown): SoCashInvoiceLine[] {
  if (!Array.isArray(value)) return [];
  const lines: SoCashInvoiceLine[] = [];
  for (const line of value) {
    const row = line as Record<string, unknown>;
    const orderId = String(row.orderId || '').trim();
    const amount = roundMoney2(Number(row.amount || 0));
    if (!orderId || amount <= 0) continue;
    const parsed: SoCashInvoiceLine = { orderId, amount };
    if (row.invoiceNumber) parsed.invoiceNumber = String(row.invoiceNumber);
    if (row.retailerId) parsed.retailerId = String(row.retailerId);
    if (row.retailerName) parsed.retailerName = String(row.retailerName);
    if (row.dueAmount != null) parsed.dueAmount = roundMoney2(Number(row.dueAmount));
    if (row.paymentRequestId) parsed.paymentRequestId = String(row.paymentRequestId);
    lines.push(parsed);
  }
  return lines;
}

function submissionFromPayment(request: PaymentRequest): SoCashSubmission {
  const collector = resolveSoCashCollector(request);
  const amount = roundMoney2(Number(request.requestedAmount || 0));
  return {
    id: `payment:${request.id}`,
    salesOfficerId: collector?.id || request.submittedBy || '',
    salesOfficerName: collector?.name || request.submittedByName || 'Sales officer',
    lines: [
      {
        orderId: request.orderId,
        invoiceNumber: request.invoiceNumber,
        retailerId: request.retailerId,
        retailerName: request.retailerName,
        amount,
        dueAmount: Number(request.dueBeforeRequestSnapshot || 0),
        paymentRequestId: request.id,
      },
    ],
    totalAmount: amount,
    cashReference: request.cashReference,
    notes: request.notes,
    paymentRequestIds: [request.id],
    createdAt: requestDate(request.createdAt),
    synthetic: true,
  };
}

/** Cash submissions waiting for admin confirmation, including older one-invoice requests. */
export async function getSoCashSubmissionsToConfirm(): Promise<SoCashSubmission[]> {
  const [parentResult, pending] = await Promise.all([
    getDocs(
      query(collection(db, 'so_cash_requests'), where('status', '==', 'pending_admin_review'))
    ).catch((error) => {
      console.warn('Could not load so_cash_requests', error);
      return null;
    }),
    getPendingPaymentRequests(),
  ]);
  const parentDocs = parentResult?.docs ?? [];
  const soPending = pending.filter(isSoCollectedCashRequest);
  const submissions: SoCashSubmission[] = parentDocs.map((d) => {
    const data = d.data() as Record<string, unknown>;
    const linked = soPending.filter((r) => r.soCashRequestId === d.id);
    const storedIds = Array.isArray(data.paymentRequestIds)
      ? data.paymentRequestIds.map((id) => String(id))
      : [];
    const paymentRequestIds = [...new Set([...storedIds, ...linked.map((r) => r.id)])];
    const lines = parseInvoiceLines(data.lines);
    return {
      id: d.id,
      salesOfficerId: String(data.salesOfficerId || ''),
      salesOfficerName: String(data.salesOfficerName || 'Sales officer'),
      lines:
        lines.length > 0
          ? lines
          : linked.map((r) => ({
              orderId: r.orderId,
              invoiceNumber: r.invoiceNumber,
              retailerId: r.retailerId,
              retailerName: r.retailerName,
              amount: roundMoney2(Number(r.requestedAmount || 0)),
              dueAmount: Number(r.dueBeforeRequestSnapshot || 0),
              paymentRequestId: r.id,
            })),
      totalAmount: roundMoney2(Number(data.totalAmount || 0)),
      cashReference: data.cashReference ? String(data.cashReference) : undefined,
      notes: data.notes ? String(data.notes) : undefined,
      paymentRequestIds,
      createdAt: requestDate(data.createdAt),
    };
  });

  const covered = new Set(submissions.flatMap((s) => s.paymentRequestIds));
  const coveredParents = new Set(submissions.map((s) => s.id));
  for (const request of soPending) {
    if (covered.has(request.id)) continue;
    if (request.soCashRequestId && coveredParents.has(request.soCashRequestId)) continue;
    submissions.push(submissionFromPayment(request));
  }

  return submissions.sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0));
}

export async function approveSoCashSubmission(
  submission: SoCashSubmission,
  reviewedBy: string
): Promise<void> {
  if (submission.paymentRequestIds.length === 0) {
    throw new Error('This request has no invoices to confirm.');
  }
  const failed: string[] = [];
  for (const requestId of submission.paymentRequestIds) {
    try {
      await approvePaymentRequest(requestId, { reviewedBy });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed';
      if (/only pending/i.test(message)) continue;
      failed.push(message);
    }
  }
  if (failed.length > 0) {
    throw new Error(
      failed.length === submission.paymentRequestIds.length
        ? failed[0]
        : `Confirmed some invoices. ${failed.length} could not be posted: ${failed[0]}`
    );
  }
  if (!submission.synthetic) {
    await updateDoc(doc(db, 'so_cash_requests', submission.id), {
      status: 'approved',
      reviewedBy,
      reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
}

export async function rejectSoCashSubmission(
  submission: SoCashSubmission,
  payload: { reviewedBy: string; rejectionReason: string }
): Promise<void> {
  if (submission.paymentRequestIds.length === 0) {
    throw new Error('This request has no invoices to reject.');
  }
  for (const requestId of submission.paymentRequestIds) {
    await rejectPaymentRequest(requestId, payload);
  }
  if (!submission.synthetic) {
    await updateDoc(doc(db, 'so_cash_requests', submission.id), {
      status: 'rejected',
      rejectionReason: payload.rejectionReason,
      reviewedBy: payload.reviewedBy,
      reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
}
