import type { GstDocumentSnapshot } from './gst';

export type { GstDocumentSnapshot, CompanyGstSettings, GstException } from './gst';

// Reuse existing types and extend them
export interface Medicine {
  id: string;
  /**
   * Canonical business product key:
   * - DRS… from master extract migration
   * - Legacy_NNNNNN for pre-cutover in-use rows
   * - SPSNNNNNN auto-assigned on admin create / bulk import when no id is provided
   * Firestore document id remains the operational medicineId for orders/batches.
   */
  productId?: string;
  /** Often the GST HSN item code — the same HSN may apply to many different products/SKUs. */
  code?: string;
  name: string;
  category: string;
  unit?: string;
  stock: number;
  currentStock?: number;
  /** Min expiry among batches with quantity > 0 (denormalized on master). */
  nearestExpiry?: Date | any;
  /** Count of batches with quantity > 0 (denormalized on master). */
  activeBatchCount?: number;
  price: number;
  costPrice?: number;
  mrp?: number;
  purchasePrice?: number;
  /**
   * Ex-GST unit rate from the newest purchase invoice for this product.
   * This is the rate shown to the retailer as Last Purchase Price.
   */
  lastPurchasePrice?: number;
  /** Invoice date of the purchase that set `lastPurchasePrice`. */
  lastPurchasePriceAt?: Date | any;
  /** `purchaseInvoices` document id that set `lastPurchasePrice`. */
  lastPurchaseInvoiceId?: string;
  salesPrice?: number;
  salesSchemeDeal?: number;
  salesSchemeFree?: number;
  purchaseSchemeDeal?: number;
  purchaseSchemeFree?: number;
  value?: number;
  manufacturer: string;
  company?: string;
  description?: string;
  imageUrl?: string;
  dosage?: string;
  sideEffects?: string;
  composition?: string;
  /** @deprecated Prefer nearestExpiry / medicineBatches. Kept for legacy docs. */
  expiryDate?: Date | any;
  mfgDate?: Date | any;
  batchNumber?: string;
  barcode?: string;
  /**
   * Hydrated at read time from `medicineBatches` (preferred) or legacy embedded array.
   * Not written as the source of truth going forward — see medicineBatches collection.
   */
  stockBatches?: StockBatch[];
  gstRate?: number; // GST rate percentage (default: 5)
  /**
   * Product-level non-returnable flag.
   * Absent until the first default is saved. After that, only a manual change updates it.
   */
  nonReturnable?: boolean;
  /** Set by migration when embedded stockBatches were copied to medicineBatches. */
  batchesMigratedAt?: Date | any;
  migrationVersion?: number;
}

/** On-hand lot. Persisted in `medicineBatches` (field medicineId links to medicines/{id}). */
export interface StockBatch {
  id: string;
  /** Parent medicine id when loaded from medicineBatches. */
  medicineId?: string;
  batchNumber: string;
  /**
   * Vendor-bill batch when physical packs used a different number
   * (PI `batchNumber` vs `receivedBatchNumber`).
   */
  invoiceBatchNumber?: string;
  quantity: number;
  expiryDate: Date | any;
  mfgDate?: Date | any;
  purchaseDate?: Date | any;
  purchasePrice?: number;
  /** Set from purchase invoice; stock bought as non-returnable cannot be expiry/order returned. */
  nonReturnable?: boolean;
  /** Schedule H / NRX — restricted sale (from purchase invoice). */
  nrxDrug?: boolean;
  /** Ex-GST landed cost per strip from PI: (paid cost − line disc) ÷ physical qty */
  landedUnitCostExGst?: number;
  mrp?: number;
  discountPercentage?: number;
  /** Retail margin % off MRP (from PI standard discount); used for sell pricing. */
  standardDiscount?: number;
  /** Retailer-facing purchase offer: pay for this many units, get schemeFreeQty free (e.g. 10 + 1). */
  schemePaidQty?: number;
  schemeFreeQty?: number;
}

export type OrderStatus =
  | 'Pending'
  | 'Picked up'
  | 'Order Fulfillment'
  | 'In Transit'
  | 'Delivered'
  | 'Cancelled'
  | 'Cancelled-Merged';

export interface OrderMedicine {
  medicineId: string;
  name: string;
  price: number;
  quantity: number;
  lineType?: 'medicine' | 'product_demand';
  productDemandId?: string;
  manufacturerName?: string;
  requestedUnit?: string;
  notes?: string;
  /** Product-request photo copied on order line when present. */
  imageUrl?: string;
  freeQuantity?: number;
  originalQuantity?: number; // Original ordered quantity (for partial fulfillment tracking)
  batchNumber?: string; // Keep for backward compatibility
  expiryDate?: Date | any;
  discountPercentage?: number; // Discount percentage for the item
  /** When true, user overrode discount % manually in fulfillment UI. */
  discountManuallySet?: boolean;
  /** When false, batch scheme is not applied on this order line (bill full physical qty). */
  orderSchemeApplied?: boolean;
  /** Per-order scheme pay-for qty when `orderSchemeManuallySet` or for display while applied. */
  orderSchemePaidQty?: number;
  /** Per-order scheme get-free qty when `orderSchemeManuallySet` or for display while applied. */
  orderSchemeFreeQty?: number;
  /** User edited scheme on this order (override batch default). */
  orderSchemeManuallySet?: boolean;
  appliedOfferId?: string;
  appliedOfferTitle?: string;
  gstRate?: number; // GST rate for the item
  /** HSN copied from medicine master at fulfill — not backfilled on old invoices. */
  hsn?: string;
  /** Purchase coverage shown to the retailer: found, partial, or not_found. */
  purchaseAvailability?: 'pending' | 'found' | 'partial' | 'not_found';
  purchaseFoundQty?: number | null;
  purchaseAvailabilityUpdatedAt?: string;
  mrp?: number; // MRP for the item
  /** When true, this line was fulfilled from non-returnable stock and must not be returned. */
  nonReturnable?: boolean;
  /** Schedule H / NRX — copied from stock batch at fulfilment. */
  nrxDrug?: boolean;
  /**
   * When admin replaces the ordered SKU with another catalog medicine (Pending fulfillment).
   * Keeps audit trail of what the retailer originally ordered.
   */
  originalMedicineId?: string;
  originalMedicineName?: string;
  // NEW: Support multiple batch allocations
  batchAllocations?: Array<{
    batchNumber: string;
    quantity: number; // Quantity from this specific batch
    expiryDate?: Date | any;
    mrp?: number;
    purchasePrice?: number;
    gstRate?: number;
    discountPercentage?: number;
    schemePaidQty?: number;
    schemeFreeQty?: number;
    /** Scheme free units for this allocation; stock deduct = quantity + allocationFreeQty */
    allocationFreeQty?: number;
    /** Copied from stock batch at fulfilment — drives mobile return eligibility. */
    nonReturnable?: boolean;
    /** Copied from stock batch at fulfilment — NRX / Schedule H. */
    nrxDrug?: boolean;
  }>;
}

export interface OrderTimelineEvent {
  status: OrderStatus;
  timestamp: Date | any;
  note?: string;
  updatedBy?: string;
}

export interface Order {
  id: string;
  retailerId: string;
  retailerEmail?: string;
  retailerName?: string;
  medicines: OrderMedicine[];
  appliedOffers?: Array<{ id: string; title: string; type: string }>;
  subTotal: number;
  /** Sum of line trade discounts (Rate×Qty × Disc%). */
  totalDiscount?: number;
  taxAmount: number;
  taxPercentage?: number;
  totalAmount: number;
  status: OrderStatus;
  orderDate: Date | any;
  invoiceNumber?: string; // Auto-generated invoice number (SPS + YYYY + MM + 001)
  /** Set only when the bill is issued under the second firm. Blank means Sumukh. */
  sellingFirmId?: string;
  /** Written on new fulfills only. Missing on historical invoices — PDFs use the legacy split. */
  gst?: GstDocumentSnapshot;
  trayNumber?: string; // Tray number for order fulfillment
  processedBy?: string; // Name of person processing the order
  deliveryAddress?: string;
  trackingLocation?: {
    latitude: number;
    longitude: number;
  };
  estimatedDelivery?: string;
  cancelReason?: string;
  cancelledAt?: Date | any;
  /** Set when cancel successfully put deducted stock back on inventory batches. */
  stockRestoredOnCancel?: boolean;
  /** Set when un-fulfill (or retry restore) put deducted stock back on inventory batches. */
  stockRestoredOnUnfulfill?: boolean;
  /** Snapshot of batch qty deducted at last fulfill — used to restore on un-fulfill. */
  inventoryDeductions?: Array<{
    medicineId: string;
    medicineName?: string;
    batchNumber: string;
    quantity: number;
    expiryDate?: Date | any;
    mrp?: number;
    purchasePrice?: number;
  }>;
  /**
   * When true, retailer apps must not list or open this order (e.g. Pending merge source).
   * Admin still sees Cancelled + cancelReason for audit.
   */
  hiddenFromRetailer?: boolean;
  /** Target order id after Pending merge (set on cancelled source orders). */
  mergedIntoOrderId?: string;
  /** Source order ids merged into this order (set on the surviving target). */
  mergedFromOrderIds?: string[];
  paymentStatus?: PaymentStatus;
  paymentReviewStatus?: PaymentReviewStatus;
  paidAmount?: number;
  dueAmount?: number;
  lastPaymentRequestId?: string;
  lastPaymentRequestedAt?: Date | any;
  paymentRejectedReason?: string;
  paymentMethod?: PaymentMethod; // Cash or Online when payment collected
  transactionId?: string; // For online/bank payments
  payments?: Payment[];
  creditApplied?: number;
  /** When wallet credit was applied on this order. */
  creditAppliedAt?: 'checkout' | 'dispatch' | 'payment';
  creditAppliedDate?: Date | any;
  /** Credit notes consumed when wallet was applied at fulfill. */
  walletCreditApplications?: PaymentRequestCreditApplication[];
  timeline: OrderTimelineEvent[];
  // NEW: Dispatch fields
  dispatchDate?: Date | any;
  dispatchNotes?: string;
  trackingNumber?: string;
  courierName?: string;
  dispatchedBy?: string;
  estimatedDeliveryDate?: Date | any;
  deliveryConfirmation?: {
    deliveredAt: Date | any;
    deliveredBy: string;
    signature?: string;
  };
  /** In-progress fulfillment (batch assignments) while status is Pending. */
  fulfillmentDraft?: {
    medicines: OrderMedicine[];
    taxPercentage?: number;
    updatedAt?: Date | any;
  };
}

export type PaymentStatus = 'Paid' | 'Unpaid' | 'Partial';
export type PaymentMethod = 'Cash' | 'Online' | 'Card' | 'UPI' | 'Bank Transfer' | 'Cheque' | 'Wallet';
export type PaymentReviewStatus = 'none' | 'pending_admin_review' | 'approved' | 'rejected';
export type CashRemittanceStatus = 'unremitted' | 'remitted' | 'n_a';

export interface Payment {
  id: string;
  orderId: string;
  amount: number;
  paymentDate: Date | any;
  paymentMethod: PaymentMethod;
  notes?: string;
  collectedBy?: string;
  /** SO who collected cash in the field (when applicable). */
  salesOfficerId?: string;
  paymentRequestId?: string;
  settlementKind?: 'cash' | 'wallet';
  /** For SO-collected cash: unremitted until handed to office. */
  remittanceStatus?: CashRemittanceStatus;
  remittanceId?: string;
  transactionId?: string; // For online payments
  creditApplications?: PaymentRequestCreditApplication[];
}

/** Payment recorded against a purchase invoice (vendor payable). */
export interface VendorInvoicePayment {
  id: string;
  amount: number;
  paymentDate: Date | any;
  paymentMethod?: PaymentMethod;
  transactionId?: string;
  notes?: string;
}

export type PaymentRequestStatus =
  | 'pending_admin_review'
  | 'approved'
  | 'rejected'
  | 'cancelled';

export type PaymentRequestMethod = 'cash' | 'online' | 'wallet';

export interface PaymentRequestCreditApplication {
  creditNoteId: string;
  creditNoteNumber?: string;
  source?: 'order_return' | 'expiry_return' | 'credit_note';
  requestedApplyAmount: number;
}

export interface PaymentRequest {
  id: string;
  orderId: string;
  invoiceNumber?: string;
  retailerId: string;
  retailerName?: string;
  retailerEmail?: string;
  requestedAmount: number;
  currency: 'INR';
  method: PaymentRequestMethod;
  provider?: 'upi_intent' | 'razorpay' | 'phonepe' | 'payu' | 'other';
  transactionId?: string;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  screenshotUrl?: string;
  cashReference?: string;
  notes?: string;
  creditApplications?: PaymentRequestCreditApplication[];
  status: PaymentRequestStatus;
  /** Who submitted the request (retailer or SO uid). */
  submittedBy?: string;
  submittedByRole?: 'retailer' | 'salesOfficer';
  submittedByName?: string;
  /** Territory SO on the order (may differ from submitter for retailer-submitted). */
  salesOfficerId?: string;
  /** Groups this invoice into one SO cash submission. */
  soCashRequestId?: string;
  /** Set on approve for SO-collected cash. */
  collectedBySoId?: string;
  collectedBySoName?: string;
  remittanceStatus?: CashRemittanceStatus;
  remittanceId?: string;
  remittedAt?: Date | any;
  reviewedBy?: string;
  reviewedAt?: Date | any;
  reviewNote?: string;
  rejectionReason?: string;
  approvedAmount?: number;
  approvedCreditAmount?: number;
  revertedBy?: string;
  revertedAt?: Date | any;
  revertReason?: string;
  orderTotalSnapshot: number;
  dueBeforeRequestSnapshot: number;
  creditAvailableSnapshot?: number;
  netPayableSnapshot?: number;
  createdAt: Date | any;
  updatedAt: Date | any;
}

export interface SoCashRemittance {
  id: string;
  salesOfficerId: string;
  salesOfficerName?: string;
  amount: number;
  paymentRequestIds: string[];
  remittedBy: string;
  notes?: string;
  remittedAt: Date | any;
  createdAt: Date | any;
}

export interface User {
  id: string;
  uid: string;
  email: string;
  role?: 'retailer' | 'admin' | 'salesOfficer' | 'areaManager' | 'operations' | 'purchaseOfficer' | 'office';
  /** Extra roles on the same login (email is unique per role, not globally). */
  roles?: Array<'retailer' | 'admin' | 'salesOfficer' | 'areaManager' | 'operations' | 'purchaseOfficer' | 'office'>;
  /** Custom sidebar paths for office/operations panel users. */
  menuPaths?: string[];
  /** Per-module write flags (office default: stores/receivables/orders false). */
  writeAccess?: {
    stores?: boolean;
    receivables?: boolean;
    orders?: boolean;
    purchases?: boolean;
    inventory?: boolean;
    gst?: boolean;
    accounts?: boolean;
  };
  /** After login; office defaults to /stores. */
  homePath?: string;
  firstName?: string;
  lastName?: string;
  salesOfficerId?: string; // For retailers: which Sales Officer manages them
  /**
   * Sales Officer who also operates a medical store under the same login/email.
   * Primary `role` stays `salesOfficer`; store fields (shopName, storeCode, …) apply when true.
   */
  alsoRetailer?: boolean;
  /** For sales officers: which Area Manager they report to. */
  areaManagerId?: string;
  displayName?: string;
  phoneNumber?: string;
  /** Sales Officer: IMEI / device identifier used by the mobile app. */
  deviceId?: string;
  /** Sales Officer: photo of the work device (optional). */
  devicePhoto?: string;
  /** Sales Officer: profile / person photo (optional). */
  officerPhoto?: string;
  address?: string;
  /** Town / city (free text). */
  town?: string;
  /** District — typically from Madhya Pradesh district list. */
  district?: string;
  /** Area Manager: districts they cover (assignment / coverage). */
  managedDistricts?: string[];
  /** Area Manager: optional towns within managed districts. */
  managedTowns?: string[];
  shopName?: string;
  isActive?: boolean;
  createdAt?: Date | any;
  // Store details
  licenceNumber?: string;
  aadharNumber?: string;
  ownerName?: string;
  licenceHolderName?: string;
  pan?: string;
  gst?: string;
  /** Derived from GSTIN digits 1–2 when the GSTIN is valid. */
  gstinStateCode?: string;
  shopImage?: string;
  shopImageUrl?: string;
  licenceImageUrl?: string;
  aadharImageUrl?: string;
  /** Sales Officer: PAN card image URL. */
  panImageUrl?: string;
  storeCode?: string; // Unique code for medical store (e.g., MS001, MS002)
  location?: {
    latitude: number;
    longitude: number;
    address?: string;
  };
  mustResetPassword?: boolean;
  /** Admin temporary unlock: retailer may place orders until this time despite overdue payment. */
  orderBlockOverrideUntil?: Date | any;
  orderBlockOverrideAt?: Date | any;
  orderBlockOverrideBy?: string;
}

export interface Vendor {
  id: string;
  vendorName: string;
  contactPerson?: string;
  email: string;
  phoneNumber?: string;
  address?: string;
  gstNumber: string; // Unique
  gstinStateCode?: string;
  drugLicenseNumber?: string; // Unique
  pan?: string;
  bankDetails?: {
    accountNumber?: string;
    ifscCode?: string;
    bankName?: string;
  };
  isActive: boolean;
  /**
   * Purchase preference among live-stock vendors. 1 is chosen first whenever
   * that vendor's current stock file lists the product.
   */
  liveStockPreference?: number;
  createdAt: Date | any;
}

export interface PurchaseInvoiceItem {
  medicineId: string;
  medicineName: string;
  /** Batch number printed on the vendor purchase invoice / bill. */
  batchNumber: string;
  /**
   * Batch number on physical packs when it differs from the invoice.
   * Stock is keyed by this when set; otherwise by `batchNumber`.
   */
  receivedBatchNumber?: string;
  mfgDate?: Date | any;
  expiryDate: Date | any;
  quantity: number;
  freeQuantity?: number;
  /** Shown to retailers: buy schemePaidQty, get schemeFreeQty free (same batch). */
  schemePaidQty?: number;
  schemeFreeQty?: number;
  unitPrice: number;
  purchasePrice: number;
  mrp?: number;
  gstRate?: number;
  standardDiscount?: number;
  discountPercentage?: number;
  totalAmount: number;
  qrCode?: string; // Base64 encoded QR code image
  /** When true, receipts for this PI line carry non-returnable stock (see StockBatch.nonReturnable). */
  nonReturnable?: boolean;
  /** Schedule H / NRX drug — restricted sale flag on this PI line / stock batch. */
  nrxDrug?: boolean;
}

export interface PurchaseInvoice {
  id: string;
  invoiceNumber: string; // Unique
  vendorId: string;
  vendorName: string;
  /** Vendor GSTIN copied at create time for GSTR-2B matching. */
  vendorGstin?: string;
  /** Same as the vendor tax-invoice number when the user entered the supplier bill no. */
  vendorInvoiceNumber?: string;
  invoiceDate: Date | any;
  /** Written on new purchase invoices only. */
  gst?: GstDocumentSnapshot;
  /** Set only when the purchase is booked under the second firm. */
  sellingFirmId?: string;
  items: PurchaseInvoiceItem[];
  subTotal: number;
  taxAmount: number;
  taxPercentage?: number;
  /** Sum of line trade-discount amounts (from item discount %). */
  discount?: number;
  /**
   * Extra rupee discount on the whole bill (cash / special / additional).
   * Reduces payable `totalAmount`; does not change line GST taxable.
   */
  additionalDiscount?: number;
  totalAmount: number;
  paymentStatus: PaymentStatus;
  paymentMethod?: PaymentMethod;
  paidAmount?: number;
  transactionId?: string;
  /** Last / latest payment date (when marked paid or partial). */
  paidAt?: Date | any;
  /** Individual payment vouchers for vendor ledger credits. */
  payments?: VendorInvoicePayment[];
  notes?: string;
  createdAt: Date | any;
  createdBy: string;
}

/** Line on a purchase return (stock returned to vendor). */
export interface PurchaseReturnItem {
  medicineId: string;
  medicineName: string;
  batchNumber: string;
  quantity: number;
  unitPrice: number;
  purchasePrice: number;
  mrp?: number;
  gstRate?: number;
  expiryDate?: Date | any;
  totalAmount: number;
  /**
   * Whether the vendor actually took this line back.
   * Missing on older docs = already returned (stock was deducted on create).
   */
  returnOutcome?: 'pending' | 'returned' | 'not_returned';
  /** True after inventory was reduced for this line. */
  stockDeducted?: boolean;
  returnedAt?: Date | any;
}

export type PurchaseReturnFulfillmentStatus = 'pending' | 'partial' | 'completed';

/** Goods returned from warehouse stock to a vendor. */
export interface PurchaseReturn {
  id: string;
  returnNumber: string;
  vendorId: string;
  vendorName: string;
  vendorGstin?: string;
  returnDate: Date | any;
  gst?: GstDocumentSnapshot;
  /** Set only when the return is booked under the second firm. */
  sellingFirmId?: string;
  items: PurchaseReturnItem[];
  subTotal: number;
  taxAmount: number;
  totalAmount: number;
  notes?: string;
  reason?: string;
  createdAt: Date | any;
  createdBy: string;
  /** Missing on older docs = already completed (stock deducted on create). */
  fulfillmentStatus?: PurchaseReturnFulfillmentStatus;
}

export type ProductDemandStatus = 'pending' | 'fulfilled' | 'rejected';

export interface ProductDemand {
  id: string;
  retailerId: string;
  retailerEmail?: string;
  retailerName?: string;
  productName: string;
  manufacturerName: string;
  /** How many units the retailer needs supplied (mandatory on new requests). */
  requestedQuantity: number;
  /** Unit of measure (e.g. strips, bottles, pcs). */
  requestedUnit: string;
  notes?: string;
  /** Optional photo from retailer app (JPEG data URL on Firestore). */
  imageUrl?: string;
  status: ProductDemandStatus;
  /** Set when the retailer checked out with this request on an order */
  orderId?: string;
  createdAt: Date | any;
  updatedAt?: Date | any;
  fulfilledMedicineId?: string;
  fulfilledMedicineName?: string;
  fulfilledBy?: string;
  fulfilledAt?: Date | any;
  fulfillmentNote?: string;
  /** Quantity queued for retailer cart when ops fulfilled the demand. */
  fulfilledCartQuantity?: number;
  purchaseInvoiceId?: string;
  rejectionReason?: string;
  rejectedAt?: Date | any;
  rejectedBy?: string;
}

export interface CreditNoteLine {
  medicineId: string;
  medicineName: string;
  batchNumber: string;
  mrp?: number;
  quantity: number;
  expiryDate?: Date | any;
  hsn?: string;
  gstRate: number;
  unitRefundPrice: number;
  refundAmount: number;
}

/** Shared line shape for credit/debit tax notes. */
export type TaxNoteLine = CreditNoteLine;

export type CreditNoteType = 'order_return' | 'ledger_adjustment';

export type DebitNoteSourceType =
  | 'manual'
  | 'ledger_adjustment'
  | 'order_adjustment'
  | 'billing_correction'
  | 'other';

export interface CreditNote {
  id: string;
  creditNoteNumber: string;
  /** Set only when the note follows an invoice from the second firm. */
  sellingFirmId?: string;
  creditNoteDate: Date | any;
  type: CreditNoteType;
  /** When false/omitted, note is included in retailer wallet. */
  ledgerOnly?: boolean;
  orderReturnRequestId?: string;
  orderId?: string;
  reason?: string;
  originalInvoiceNumber?: string;
  retailerId: string;
  retailerName?: string;
  retailerEmail?: string;
  retailerGstin?: string;
  retailerAddress?: string;
  retailerPhone?: string;
  retailerDl?: string;
  items: CreditNoteLine[];
  subTotal: number;
  taxAmount: number;
  totalAmount: number;
  taxPercentage: number;
  /** Written on newly issued credit notes only. */
  gst?: GstDocumentSnapshot;
  /** Wallet balance (mobile app); mirrors totalAmount when issued. */
  amount?: number;
  amountUsed?: number;
  status: 'issued' | 'cancelled';
  cancelledAt?: Date | any;
  cancelledBy?: string;
  createdBy?: string;
  createdAt: Date | any;
}

export interface DebitNote {
  /** Set only when the note follows an invoice from the second firm. */
  sellingFirmId?: string;
  id: string;
  debitNoteNumber: string;
  debitNoteDate: Date | any;
  sourceType?: DebitNoteSourceType;
  /** When false/omitted, note is included in retailer wallet. */
  ledgerOnly?: boolean;
  retailerId: string;
  retailerName?: string;
  retailerEmail?: string;
  retailerGstin?: string;
  retailerAddress?: string;
  retailerPhone?: string;
  retailerDl?: string;
  originalInvoiceNumber?: string;
  orderId?: string;
  reason?: string;
  items: TaxNoteLine[];
  subTotal: number;
  taxAmount: number;
  totalAmount: number;
  taxPercentage: number;
  gst?: GstDocumentSnapshot;
  status: 'issued' | 'cancelled';
  cancelledAt?: Date | any;
  cancelledBy?: string;
  createdBy?: string;
  createdAt: Date | any;
}

/** Phase 1 — purchase invoice ingest drafts (PDF / photo → review → commit). */
export type PurchaseInvoiceDraftStatus =
  | 'uploaded'
  | 'extracting'
  | 'resolving'
  | 'needs_review'
  | 'ready'
  | 'committing'
  | 'committed'
  | 'failed'
  | 'discarded';

export type PurchaseInvoiceDraftMatchStatus =
  | 'matched'
  | 'ambiguous'
  | 'unmatched'
  | 'demand_only';

export type PurchaseInvoiceDraftMatchReason =
  | 'pending_order'
  | 'inventory'
  | 'demand_name'
  | 'batch'
  | 'none';

export interface PurchaseInvoiceDraftCandidate {
  medicineId: string;
  medicineName: string;
  productId?: string;
  score: number;
  reason: PurchaseInvoiceDraftMatchReason;
}

export interface PurchaseInvoiceDraftExtractedLine {
  lineId: string;
  raw?: string;
  productName: string;
  /** Pack size from invoice when present (e.g. 10 TAB, 15 ML). */
  packaging?: string;
  batchNumber?: string;
  /** Physical pack batch when invoice distinguishes from bill batch. */
  receivedBatchNumber?: string;
  expiryMmYyyy?: string;
  quantity?: number;
  freeQuantity?: number;
  /** Retailer scheme: pay for N units. */
  schemePaidQty?: number;
  /** Retailer scheme: get M free. */
  schemeFreeQty?: number;
  mrp?: number;
  purchasePrice?: number;
  /** Trade/cash discount % on this bill line. */
  discountPercentage?: number;
  /** Standard (MRP-based) discount % used with purchase pricing. */
  standardDiscount?: number;
  gstRate?: number;
  nonReturnable?: boolean;
  nrxDrug?: boolean;
  confidence?: number;
}

export interface PurchaseInvoiceDraftResolvedLine extends PurchaseInvoiceDraftExtractedLine {
  matchStatus: PurchaseInvoiceDraftMatchStatus;
  matchReason?: PurchaseInvoiceDraftMatchReason;
  medicineId?: string;
  medicineName?: string;
  productId?: string;
  candidates?: PurchaseInvoiceDraftCandidate[];
  /** Human override in review UI. */
  selectedMedicineId?: string;
  selectedMedicineName?: string;
}

export interface PurchaseInvoiceDraft {
  id: string;
  status: PurchaseInvoiceDraftStatus;
  createdBy: string;
  createdAt?: Date | any;
  updatedAt?: Date | any;
  sourceFile: {
    storagePath: string;
    fileName: string;
    contentType: string;
    size: number;
  };
  extractionMeta?: {
    engine: 'gemini' | 'pdf_text' | 'image_ocr' | 'none';
    message?: string;
    model?: string;
  };
  vendorHint?: { name?: string; gstin?: string };
  vendorId?: string;
  vendorName?: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  /** Whole-invoice extra discount in rupees (extracted or entered on review). */
  additionalDiscount?: number;
  /** Operator / extracted notes (aligned with Add Invoice). */
  notes?: string;
  extractedLines?: PurchaseInvoiceDraftExtractedLine[];
  resolvedLines?: PurchaseInvoiceDraftResolvedLine[];
  errors?: string[];
  purchaseInvoiceId?: string;
  rawTextPreview?: string;
}

/** Chart-of-accounts row for the in-app Cash / Bank module. */
export type AccountLedgerType = 'cash' | 'bank' | 'expense' | 'income';

export interface AccountLedger {
  id: string;
  code: string;
  name: string;
  type: AccountLedgerType;
  openingBalance?: number;
  isSystem?: boolean;
  isActive?: boolean;
  createdAt?: Date | any;
  createdBy?: string;
}

export type AccountVoucherType = 'receipt' | 'payment' | 'contra' | 'expense';

export type AccountPartyType = 'vendor' | 'retailer' | 'other';

/** Day-book voucher: money in/out of Cash or Bank (Tally-style). */
export interface AccountVoucher {
  id: string;
  voucherNo: string;
  voucherType: AccountVoucherType;
  date: Date | any;
  amount: number;
  /** Cash or Bank ledger the money hits (source for payment/expense/contra-out). */
  cashBankLedgerId: string;
  cashBankLedgerName: string;
  /** Destination cash/bank for contra. */
  contraLedgerId?: string;
  contraLedgerName?: string;
  /** Expense or income ledger. */
  categoryLedgerId?: string;
  categoryLedgerName?: string;
  partyType?: AccountPartyType;
  partyId?: string;
  partyName?: string;
  paymentMethod?: PaymentMethod;
  transactionId?: string;
  narration?: string;
  linkedPurchaseInvoiceId?: string;
  linkedPurchaseInvoiceNumber?: string;
  linkedOrderId?: string;
  linkedOrderNumber?: string;
  createdAt?: Date | any;
  createdBy?: string;
}
