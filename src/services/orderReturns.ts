import {
  collection,
  getDocs,
  getDoc,
  doc,
  updateDoc,
  query,
  where,
  orderBy,
  Timestamp,
  serverTimestamp,
  db,
  auth,
} from './firebase';

export interface OrderReturnItem {
  medicineId: string;
  medicineName: string;
  batchNumber: string;
  quantity: number;
  paidQuantity?: number;
  freeQuantity?: number;
  /** Original physical qty claimed by the retailer / SO. */
  claimedQuantity?: number;
  claimedPaidQuantity?: number;
  claimedFreeQuantity?: number;
  /** Physical qty admin counted when the SO handed the medicines over. */
  receivedQuantity?: number;
  expiryDate: Date | any;
  unitRefundPrice: number;
  refundAmount: number;
  orderId?: string;
}

export type OrderReturnStatus = 'pending_so' | 'pending_admin' | 'approved' | 'rejected' | 'paid';

export interface OrderReturnRequest {
  id: string;
  retailerId: string;
  retailerName?: string;
  retailerEmail?: string;
  salesOfficerId: string;
  orderId: string;
  invoiceNumber?: string;
  items: OrderReturnItem[];
  totalRefundAmount: number;
  status: OrderReturnStatus;
  createdAt: Date | any;
  updatedAt?: Date | any;
  submittedBy?: string;
  soNotes?: string;
  soEvidenceUrls?: string[];
  soEvidenceUploadedAt?: Date | any;
  soEvidenceUploadedBy?: string;
  receivedBySO?: string;
  receivedAt?: Date | any;
  soForwardedAt?: Date | any;
  adminReceivedAt?: Date | any;
  adminReceivedBy?: string;
  approvedBy?: string;
  approvedAt?: Date | any;
  rejectedBy?: string;
  rejectedAt?: Date | any;
  rejectionReason?: string;
  paymentReferenceNumber?: string;
  paymentDate?: Date | any;
  paymentMethod?: string;
  paidBy?: string;
  paidAt?: Date | any;
  creditNoteId?: string;
  creditNoteNumber?: string;
}

const parseDoc = (d: any): OrderReturnRequest => {
  const data = d.data();
  const items = (data.items || []).map((i: any) => ({
    ...i,
    expiryDate: i.expiryDate?.toDate?.() || i.expiryDate,
  }));
  return {
    id: d.id,
    ...data,
    items,
    totalRefundAmount: data.totalRefundAmount ?? 0,
    createdAt: data.createdAt?.toDate?.() || data.createdAt,
    updatedAt: data.updatedAt?.toDate?.() || data.updatedAt,
    receivedAt: data.receivedAt?.toDate?.() || data.receivedAt,
    soForwardedAt: data.soForwardedAt?.toDate?.() || data.soForwardedAt,
    soEvidenceUploadedAt: data.soEvidenceUploadedAt?.toDate?.() || data.soEvidenceUploadedAt,
    adminReceivedAt: data.adminReceivedAt?.toDate?.() || data.adminReceivedAt,
    approvedAt: data.approvedAt?.toDate?.() || data.approvedAt,
    rejectedAt: data.rejectedAt?.toDate?.() || data.rejectedAt,
    paymentDate: data.paymentDate?.toDate?.() || data.paymentDate,
    paidAt: data.paidAt?.toDate?.() || data.paidAt,
  } as OrderReturnRequest;
};

export const getOrderReturnRequestsInRange = async (
  startMs: number,
  endMs?: number
): Promise<OrderReturnRequest[]> => {
  const col = collection(db, 'order_return_requests');
  const start = Timestamp.fromMillis(startMs);
  try {
    const q =
      endMs != null
        ? query(
            col,
            where('createdAt', '>=', start),
            where('createdAt', '<', Timestamp.fromMillis(endMs)),
            orderBy('createdAt', 'desc')
          )
        : query(col, where('createdAt', '>=', start), orderBy('createdAt', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((d) => parseDoc(d));
  } catch (error) {
    console.warn('getOrderReturnRequestsInRange fallback:', error);
    const all = await getOrderReturnRequests('all');
    return all.filter((request) => {
      const created = request.createdAt instanceof Date ? request.createdAt : new Date(request.createdAt);
      const t = created.getTime();
      if (Number.isNaN(t)) return false;
      if (endMs != null) return t >= startMs && t < endMs;
      return t >= startMs;
    });
  }
};

export const getOrderReturnRequests = async (
  status?: OrderReturnStatus | 'all'
): Promise<OrderReturnRequest[]> => {
  const col = collection(db, 'order_return_requests');
  let q;
  if (status && status !== 'all') {
    q = query(col, where('status', '==', status), orderBy('createdAt', 'desc'));
  } else {
    q = query(col, orderBy('createdAt', 'desc'));
  }
  const snapshot = await getDocs(q);
  return snapshot.docs.map((d) => parseDoc(d));
};

/** Approved returns, including ones later marked paid. Pending and rejected are excluded. */
export const getApprovedOrderReturns = async (): Promise<OrderReturnRequest[]> => {
  const col = collection(db, 'order_return_requests');
  try {
    const snapshot = await getDocs(query(col, where('status', 'in', ['approved', 'paid'])));
    return snapshot.docs.map((d) => parseDoc(d));
  } catch (error) {
    console.warn('getApprovedOrderReturns fallback:', error);
    const all = await getOrderReturnRequests('all');
    return all.filter((request) => request.status === 'approved' || request.status === 'paid');
  }
};

export { approveOrderReturnRequest } from './creditNotes';

function toInt(value: unknown): number {
  const n = Math.floor(Number(value) || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function claimedReturnQty(item: OrderReturnItem): number {
  const claimed = toInt(item.claimedQuantity);
  return claimed > 0 ? claimed : toInt(item.quantity);
}

export function hasAdminReceipt(request: Pick<OrderReturnRequest, 'adminReceivedAt' | 'items'>): boolean {
  if (!request.adminReceivedAt) return false;
  return (request.items || []).every((item) => item.receivedQuantity != null && Number.isFinite(Number(item.receivedQuantity)));
}

/** Save the physical count admin received from the sales officer. Required before approve. */
export const saveOrderReturnAdminReceipt = async (
  requestId: string,
  receivedQuantities: number[]
): Promise<OrderReturnRequest> => {
  const reqRef = doc(db, 'order_return_requests', requestId);
  const snap = await getDoc(reqRef);
  if (!snap.exists()) throw new Error('Return request not found');
  const data = snap.data() as Record<string, unknown>;
  if (data.status !== 'pending_admin') {
    throw new Error('Receipt can be saved only while the return is waiting for admin.');
  }
  const items = Array.isArray(data.items) ? (data.items as OrderReturnItem[]) : [];
  if (receivedQuantities.length !== items.length) {
    throw new Error('Enter a received quantity for every return line.');
  }

  const nextItems = items.map((item, index) => {
    const claimed = claimedReturnQty(item);
    const received = Math.floor(Number(receivedQuantities[index]));
    if (!Number.isFinite(received) || received < 0 || received > claimed) {
      throw new Error(
        `Received quantity for ${item.medicineName || 'item'} must be between 0 and ${claimed}.`
      );
    }
    return {
      ...item,
      claimedQuantity: claimed,
      claimedPaidQuantity:
        item.claimedPaidQuantity != null ? toInt(item.claimedPaidQuantity) : item.paidQuantity,
      claimedFreeQuantity:
        item.claimedFreeQuantity != null ? toInt(item.claimedFreeQuantity) : item.freeQuantity,
      receivedQuantity: received,
    };
  });

  await updateDoc(reqRef, {
    items: nextItems,
    adminReceivedAt: serverTimestamp(),
    adminReceivedBy: auth.currentUser?.uid || '',
    updatedAt: serverTimestamp(),
  });

  const updated = await getDoc(reqRef);
  return parseDoc(updated);
};

export const rejectOrderReturnRequest = async (requestId: string, reason?: string): Promise<void> => {
  const reqRef = doc(db, 'order_return_requests', requestId);
  await updateDoc(reqRef, {
    status: 'rejected',
    rejectionReason: reason || '',
    rejectedBy: auth.currentUser?.uid,
    rejectedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
};

export const recordOrderReturnPayment = async (
  requestId: string,
  data: {
    paymentReferenceNumber: string;
    paymentDate: Date;
    paymentMethod: string;
  }
): Promise<void> => {
  const reqRef = doc(db, 'order_return_requests', requestId);
  await updateDoc(reqRef, {
    status: 'paid',
    paymentReferenceNumber: data.paymentReferenceNumber.trim(),
    paymentDate: Timestamp.fromDate(data.paymentDate),
    paymentMethod: data.paymentMethod || 'Offline',
    paidBy: auth.currentUser?.uid,
    paidAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
};
