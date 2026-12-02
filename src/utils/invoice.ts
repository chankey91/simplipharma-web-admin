import { Order, PurchaseInvoice, ProductDemand, Medicine } from '../types';
import { format } from 'date-fns';
import { getVendorById } from '../services/vendors';
import { getUserProfile } from '../services/firebase';
import { getMedicineById, getMedicinesByIdsWithBatches } from '../services/inventory';
import { getProductDemandsByIds } from '../services/productDemands';
import { invoiceStateHtml, resolveInvoiceState, COMPANY_INVOICE_DETAILS } from './invoicePartyDefaults';
import { getAllPurchaseInvoices, collectPurchaseInvoicesForDemands } from '../services/purchaseInvoices';
import { tryPromoteFulfilledDemandLine } from './productDemandOrderLine';
import { formatOrderInvoiceLabel } from './orderDisplay';
import { sendOrderInvoicePdfToRetailer } from '../services/orderInvoiceEmail';
import { appAlert } from './appDialog';
import { buildPurchaseBatchDiscountLookup } from './orderFulfillmentDiscount';
import { orderLineInvoiceEconomics } from './orderLineInvoiceEconomics';
import { PAYMENT_QR_DATA_URI } from '../assets/paymentQr';
import QRCode from 'qrcode';
import { isAlternateSellingFirm, printedCompanyFromFirm, resolveSellingFirm } from '../constants/sellingFirms';
import { calculateOrderTotalsFromLines, hasBatchAssignment } from './orderTotals';
import { printBuyerStateFromDocument, printTaxFromDocument } from './gstInvoicePrint';
import { normalizeAdditionalDiscount } from './purchaseInvoiceTotals';
import { hasGstSnapshot } from './gstSnapshot';
import { markOrderInvoicePrinted } from './sessionPrintedInvoices';
import { formatTownDistrict } from './export';
import type { PaymentRequestCreditApplication } from '../types';
import { defaultCompanyGstSettings, getCompanyGstSettings } from '../services/gstSettings';
import {
  buildGstInvoiceTitleCell,
  formatInvoiceProductName,
  formatInvoiceLineGst,
  buildGstInvoiceFooter,
  buildGstInvoiceItemTableHtml,
  buildGstInvoiceTotalsSection,
  buildGstInvoiceHalfPageFooter,
  formatInvoiceAccountDetailsHtml,
  invoiceAccountLines,
  type GstInvoiceLineItem,
  type GstInvoiceSummary,
  type InvoiceAccountDetails,
} from './gstInvoiceTemplate';
import {
  buildContinuationHeaderHtml,
  buildPaginatedInvoicePdf,
  formatInvoicePageLabel,
} from './invoicePdfPages';

// Function to convert number to words
const numberToWords = (num: number): string => {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
    'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  
  if (num === 0) return 'Zero';
  
  const convertHundreds = (n: number): string => {
    let result = '';
    if (n >= 100) {
      result += ones[Math.floor(n / 100)] + ' Hundred ';
      n %= 100;
    }
    if (n >= 20) {
      result += tens[Math.floor(n / 10)] + ' ';
      n %= 10;
    }
    if (n > 0) {
      result += ones[n] + ' ';
    }
    return result.trim();
  };
  
  let words = '';
  const crore = Math.floor(num / 10000000);
  if (crore > 0) {
    words += convertHundreds(crore) + 'Crore ';
    num %= 10000000;
  }
  
  const lakh = Math.floor(num / 100000);
  if (lakh > 0) {
    words += convertHundreds(lakh) + 'Lakh ';
    num %= 100000;
  }
  
  const thousand = Math.floor(num / 1000);
  if (thousand > 0) {
    words += convertHundreds(thousand) + 'Thousand ';
    num %= 1000;
  }
  
  if (num > 0) {
    words += convertHundreds(num);
  }
  
  return words.trim() + ' Rupees Only';
};

// HTML Template for Order Invoice

type OrderInvoiceLineItem = GstInvoiceLineItem;
export type OrderInvoicePrepared = {
  items: OrderInvoiceLineItem[];
  summary: GstInvoiceSummary;
  tax: { taxable: string; cgst: string; sgst: string; rate: string; summaryAmt?: string };
  invoiceData: {
    no: string;
    date: string;
    dueDate: string;
    user: string;
    tray: string;
    processedBy: string;
  };
  company: {
    name: string;
    address: string;
    phone: string;
    email: string;
    dl: string;
    gstin: string;
  };
  party: {
    name: string;
    address: string;
    town?: string;
    district?: string;
    state: string;
    stateCode: string;
    phone: string;
    dl: string;
    gstin: string;
  };
  /** Order GST % used on tax summary (same as invoice template) */
  gstRatePercent: number;
  paymentQrDataUri?: string;
  paymentUpiId?: string;
  accountDetails?: InvoiceAccountDetails;
};

function formatWalletCreditRefs(
  apps: PaymentRequestCreditApplication[] | undefined,
  walletApplied: number
): string {
  if (walletApplied <= 0.01) return '';
  const lines = (apps || [])
    .map((a) => {
      const cn = String(a.creditNoteNumber || '').trim();
      const amt = Number(a.requestedApplyAmount) || 0;
      if (amt <= 0.01) return '';
      return cn
        ? `Credit note ${cn}: ₹${amt.toFixed(2)}`
        : `Credit note: ₹${amt.toFixed(2)}`;
    })
    .filter(Boolean);
  if (lines.length === 0) {
    return `₹${walletApplied.toFixed(2)} from wallet / credit note`;
  }
  return `${lines.join('<br>')}`;
}

/** True when the line has a real batch assignment and should appear on the tax invoice. */
function isAllocatedInvoiceMedicineLine(item: Order['medicines'][number]): boolean {
  if ((item as { lineType?: string }).lineType === 'product_demand') return false;
  // Shared rule with calculateOrderTotalsFromLines({ invoiceLinesOnly }) — keep in sync
  // so page/stored totals never bill lines the printed invoice omits.
  return hasBatchAssignment(item);
}

async function prepareOrderInvoiceData(
  order: Order,
  options?: { purchaseInvoices?: PurchaseInvoice[] }
): Promise<OrderInvoicePrepared> {
  const invoiceDate = order.orderDate instanceof Date ? order.orderDate : new Date(order.orderDate);

  const toNumber = (value: unknown): number => {
    if (value === undefined || value === null || value === '') return 0;
    const parsed = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const cachedPurchaseInvoices =
    options?.purchaseInvoices && options.purchaseInvoices.length > 0
      ? options.purchaseInvoices
      : null;

  const loadPurchaseInvoices = async (): Promise<PurchaseInvoice[]> => {
    if (cachedPurchaseInvoices) return cachedPurchaseInvoices;
    return getAllPurchaseInvoices();
  };

  const productDemandIds = [
    ...new Set(
      order.medicines.map((m) => m.productDemandId).filter((id): id is string => Boolean(id))
    ),
  ];
  const demandById = await getProductDemandsByIds(productDemandIds);

  const relevantDemands: ProductDemand[] = productDemandIds
    .map((id) => demandById.get(id))
    .filter((d): d is ProductDemand => d != null);

  let mergedInvoices: PurchaseInvoice[] = [];
  let medicineList: Medicine[] = [];

  if (relevantDemands.some((d) => d.status === 'fulfilled')) {
    const demandMedicineIds = [
      ...new Set(
        relevantDemands
          .map((d) => d.fulfilledMedicineId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      ),
    ];
    const [baseInvoices, meds] = await Promise.all([
      loadPurchaseInvoices(),
      getMedicinesByIdsWithBatches(demandMedicineIds),
    ]);
    mergedInvoices = await collectPurchaseInvoicesForDemands(baseInvoices, relevantDemands);
    medicineList = meds;
  }

  /**
   * Legacy rows still marked product_demand: rebuild with the same PI + inventory rules as
   * fulfillProductDemand / prepareFulfilledDemandOrderMedicines (no separate "pick any batch" path).
   * Then drop anything still unallocated (no batch) so it never appears on the tax invoice.
   */
  const invoiceMedicines: Order['medicines'] = order.medicines
    .map((item) => {
      if (item.lineType !== 'product_demand') return item;
      const demand = item.productDemandId ? demandById.get(item.productDemandId) : undefined;
      if (!demand || demand.status !== 'fulfilled' || medicineList.length === 0) return item;
      return tryPromoteFulfilledDemandLine(item, relevantDemands, medicineList, mergedInvoices, order.id);
    })
    .filter((item) => item.lineType !== 'product_demand')
    .filter(isAllocatedInvoiceMedicineLine);

  // Fetch medicines once per unique id (packaging + economics catalog).
  const medicineMap = new Map<string, string>();
  const medicineDetailsMap = new Map<string, any>();
  const uniqueMedicineIds = [
    ...new Set(
      invoiceMedicines
        .map((item) => item.medicineId)
        .filter((id): id is string => Boolean(id && String(id).trim()))
    ),
  ];
  if (uniqueMedicineIds.length > 0) {
    try {
      const meds = await getMedicinesByIdsWithBatches(uniqueMedicineIds);
      for (const medicine of meds) {
        if (!medicine?.id) continue;
        medicineDetailsMap.set(medicine.id, medicine);
        let packaging = medicine.unit;
        if (!packaging && medicine.description) {
          const packagingMatch = medicine.description.match(/Packaging:\s*(.+)/i);
          if (packagingMatch && packagingMatch[1]) {
            packaging = packagingMatch[1].trim();
          }
        }
        medicineMap.set(medicine.id, packaging || '-');
      }
      for (const id of uniqueMedicineIds) {
        if (!medicineDetailsMap.has(id)) medicineMap.set(id, '-');
      }
    } catch (error) {
      console.warn('Failed to batch-fetch medicines for invoice:', error);
      await Promise.all(
        uniqueMedicineIds.map(async (medicineId) => {
          try {
            const medicine = await getMedicineById(medicineId);
            if (medicine) {
              medicineDetailsMap.set(medicineId, medicine);
              let packaging = medicine.unit;
              if (!packaging && medicine.description) {
                const packagingMatch = medicine.description.match(/Packaging:\s*(.+)/i);
                if (packagingMatch && packagingMatch[1]) {
                  packaging = packagingMatch[1].trim();
                }
              }
              medicineMap.set(medicineId, packaging || '-');
            } else {
              medicineMap.set(medicineId, '-');
            }
          } catch (err) {
            console.warn(`Failed to fetch medicine ${medicineId}:`, err);
            medicineMap.set(medicineId, '-');
          }
        })
      );
    }
  }

  let purchaseDiscountLookup = buildPurchaseBatchDiscountLookup([]);
  try {
    const invoicesForDiscount =
      mergedInvoices.length > 0 ? mergedInvoices : await loadPurchaseInvoices();
    purchaseDiscountLookup = buildPurchaseBatchDiscountLookup(invoicesForDiscount);
  } catch (error) {
    console.warn('Failed to load purchase invoices for invoice discount resolution:', error);
  }
  
  // Same pipeline as Order Details / fulfill / ledger — never reimplement rate/disc/GST here.
  const fallbackTaxPct = order.taxPercentage || 5;
  const medicinesCatalog: Medicine[] = [];
  for (const [medicineId, med] of medicineDetailsMap.entries()) {
    if (!med) continue;
    medicinesCatalog.push({ ...(med as Medicine), id: (med as Medicine).id || medicineId });
  }
  const totals = calculateOrderTotalsFromLines(
    invoiceMedicines,
    medicinesCatalog,
    fallbackTaxPct,
    purchaseDiscountLookup,
    { lockPersistedDiscount: true, invoiceLinesOnly: true }
  );

  const taxableByGstRate = new Map<number, number>();
  const invoiceMedicinesByName = [...invoiceMedicines].sort((a, b) =>
    formatInvoiceProductName(a.name || 'Unknown').localeCompare(
      formatInvoiceProductName(b.name || 'Unknown'),
      undefined,
      { sensitivity: 'base' }
    )
  );
  const items = invoiceMedicinesByName.map((item, index) => {
    const medicineDetails = item.medicineId ? medicineDetailsMap.get(item.medicineId) : undefined;
    const allocs = item.batchAllocations;
    const e = orderLineInvoiceEconomics(
      item,
      medicineDetails,
      fallbackTaxPct,
      purchaseDiscountLookup,
      { lockPersistedDiscount: true }
    );

    const quantity = e.paidQty;
    const freeQuantity = e.freeQty;
    const totalQty = e.totalO > 0 ? e.totalO : quantity + freeQuantity;
    const price = e.unitPrice;
    const gstRate = e.gstRate > 0 ? e.gstRate : fallbackTaxPct;
    const discountPercentage = e.discountPct;
    const totalAmount = price * quantity;
    const discountAmount = discountPercentage > 0 && totalAmount > 0
      ? (totalAmount * discountPercentage) / 100
      : 0;
    const lineTaxable = Math.max(0, totalAmount - discountAmount);
    taxableByGstRate.set(gstRate, (taxableByGstRate.get(gstRate) || 0) + lineTaxable);

    const primaryBatchNumber =
      item.batchNumber || (allocs && allocs.length > 0 ? allocs[0].batchNumber : undefined);
    const primaryBatch = primaryBatchNumber
      ? medicineDetails?.stockBatches?.find((b: any) => b.batchNumber === primaryBatchNumber)
      : undefined;

    const firstPositiveFromAllocs = (key: 'mrp') => {
      if (!allocs || allocs.length === 0) return 0;
      for (const allocation of allocs) {
        const n = toNumber(allocation?.[key]);
        if (n > 0) return n;
      }
      return 0;
    };

    let mrp = toNumber((item as any).mrp);
    if (mrp <= 0) mrp = firstPositiveFromAllocs('mrp');
    if (mrp <= 0) mrp = toNumber(primaryBatch?.mrp);
    if (mrp <= 0) mrp = toNumber(medicineDetails?.mrp);

    const resolvedExpiry =
      item.expiryDate ||
      allocs?.[0]?.expiryDate ||
      primaryBatch?.expiryDate;
    let expDate = '-';
    if (resolvedExpiry) {
      let exp: Date;
      if (resolvedExpiry instanceof Date) {
        exp = resolvedExpiry;
      } else if (resolvedExpiry && typeof resolvedExpiry.toDate === 'function') {
        exp = resolvedExpiry.toDate();
      } else if (typeof resolvedExpiry === 'string' || typeof resolvedExpiry === 'number') {
        exp = new Date(resolvedExpiry);
      } else {
        exp = new Date();
      }
      expDate = format(exp, 'MM/yy');
    }

    const packaging = item.medicineId ? (medicineMap.get(item.medicineId) || '-') : '-';

    return {
      sn: index + 1,
      name: formatInvoiceProductName(item.name || 'Unknown'),
      pack: packaging,
      hsn: (item as any).hsn || '300490',
      batch:
        item.batchNumber ||
        (allocs && allocs.length > 0
          ? allocs
              .map((a: any) => a.batchNumber)
              .filter((b: unknown): b is string => Boolean(b))
              .join(', ') || '-'
          : '-'),
      exp: expDate,
      qty: quantity.toFixed(2),
      free: freeQuantity > 0 ? freeQuantity.toFixed(2) : '0.00',
      totalQty: totalQty.toFixed(2),
      mrp: mrp > 0 ? mrp.toFixed(2) : '-',
      rate: price.toFixed(2),
      disc: discountPercentage > 0 ? discountPercentage.toFixed(2) : '0.00',
      gst: formatInvoiceLineGst(gstRate),
      amount: totalAmount.toFixed(2),
      rowClass: '',
    };
  });

  const amountAfterDiscount = totals.subTotal - totals.totalDiscount;
  const uniqueGstRates = [...taxableByGstRate.keys()].sort((a, b) => a - b);
  const taxPercentage =
    totals.uniformTaxPercentage != null
      ? totals.uniformTaxPercentage
      : uniqueGstRates.length === 1
        ? uniqueGstRates[0]!
        : fallbackTaxPct;
  const printedTax = printTaxFromDocument({ gst: order.gst, taxAmount: totals.taxAmount });
  const totalSGST = printedTax.sgst;
  const totalCGST = printedTax.cgst;
  const totalIGST = printedTax.igst;
  const roundoff = totals.roundoff;
  const grandTotal = totals.grandTotal;
  const totalSubTotal = totals.subTotal;
  const totalProductDiscount = totals.totalDiscount;

  // Company details — settings only when this invoice has a GST snapshot (legacy PDFs stay hardcoded).
  // The second firm freezes its own block. Sumukh still uses the live settings or the hardcoded block.
  const alternateCompany = printedCompanyFromFirm(order.sellingFirmId);
  const companySettings =
    !alternateCompany && hasGstSnapshot(order)
      ? await getCompanyGstSettings().catch(() => defaultCompanyGstSettings())
      : null;
  const company = alternateCompany
    ? alternateCompany
    : companySettings
      ? {
          name: companySettings.legalName,
          address: companySettings.address,
          phone: companySettings.phone || '',
          email: companySettings.email || '',
          dl: companySettings.dl || '',
          gstin: companySettings.gstin,
        }
      : { ...COMPANY_INVOICE_DETAILS };
  const sellingFirm = resolveSellingFirm(order.sellingFirmId);
  const payment = isAlternateSellingFirm(order.sellingFirmId)
    ? {
        paymentQrDataUri: await QRCode.toDataURL(
          `upi://pay?pa=${encodeURIComponent(sellingFirm.upiId || '')}`,
          { margin: 1, width: 280 }
        ),
        paymentUpiId: sellingFirm.upiId,
      }
    : { paymentQrDataUri: PAYMENT_QR_DATA_URI };
  const bankSettings = isAlternateSellingFirm(order.sellingFirmId)
    ? null
    : companySettings || (await getCompanyGstSettings().catch(() => null));
  const accountDetails: InvoiceAccountDetails = isAlternateSellingFirm(order.sellingFirmId)
    ? {
        accountName: sellingFirm.accountName || sellingFirm.legalName,
        bankName: sellingFirm.bankName,
        accountNumber: sellingFirm.accountNumber,
        ifsc: sellingFirm.ifsc,
        upiId: sellingFirm.upiId,
      }
    : {
        accountName: bankSettings?.accountName || bankSettings?.legalName,
        bankName: bankSettings?.bankName,
        accountNumber: bankSettings?.accountNumber,
        ifsc: bankSettings?.ifsc,
        upiId: bankSettings?.upiId,
      };
  
  // Party/Retailer details - fetch from user if retailerId is available
  let party = {
    name: order.retailerName || order.retailerEmail || 'N/A',
    address: order.deliveryAddress || '',
    town: '',
    district: '',
    ...resolveInvoiceState(),
    phone: '',
    dl: '',
    gstin: '',
  };

  // Try to fetch retailer details if retailerId is available
  if (order.retailerId) {
    try {
      const retailer = await getUserProfile(order.retailerId);
      if (retailer) {
        const buyerPrint = printBuyerStateFromDocument(order, retailer.gst);
        const loc = (retailer.location || {}) as { town?: string; district?: string; address?: string };
        party = {
          name: retailer.shopName || retailer.displayName || retailer.email || party.name,
          address: retailer.address || loc.address || order.deliveryAddress || party.address,
          town: String(retailer.town || loc.town || '').trim(),
          district: String(retailer.district || loc.district || '').trim(),
          ...buyerPrint,
          phone: retailer.phoneNumber || party.phone,
          dl: retailer.licenceNumber || retailer.licenceHolderName || party.dl,
          gstin: buyerPrint.gstin,
        };
      }
    } catch (error) {
      console.warn('Failed to fetch retailer details:', error);
      // Continue with order data
    }
  }
  const buyerFromSnapshot = printBuyerStateFromDocument(order, party.gstin);
  party = { ...party, ...buyerFromSnapshot, gstin: buyerFromSnapshot.gstin || party.gstin };

  // Invoice details
  const invoiceData = {
    no: formatOrderInvoiceLabel(order),
    date: format(invoiceDate, 'yyyy-MM-dd'),
    dueDate: format(invoiceDate, 'yyyy-MM-dd'),
    user: 'Admin',
    tray: order.trayNumber || '-',
    processedBy: order.processedBy || '-'
  };
  
  // Tax summary — one Amt line per GST slab when mixed rates are present
  const taxSummaryAmt =
    uniqueGstRates.length <= 1
      ? `Amt ${taxPercentage.toFixed(0)}%: ${amountAfterDiscount.toFixed(2)}`
      : uniqueGstRates
          .map((rate) => `Amt ${rate.toFixed(0)}%: ${(taxableByGstRate.get(rate) || 0).toFixed(2)}`)
          .join(' | ');
  const tax = {
    taxable: amountAfterDiscount.toFixed(2),
    cgst: totalCGST.toFixed(2),
    sgst: totalSGST.toFixed(2),
    igst: totalIGST.toFixed(2),
    rate: uniqueGstRates.length === 1 ? taxPercentage.toFixed(0) : 'mixed',
    summaryAmt: taxSummaryAmt,
  };

  const walletAppliedNum = Number(order.creditApplied) || 0;
  const walletRefs = formatWalletCreditRefs(order.walletCreditApplications, walletAppliedNum);
  const paidNum = Number(order.paidAmount) || 0;
  const dueNum =
    order.dueAmount != null
      ? Math.max(0, Number(order.dueAmount) || 0)
      : Math.max(0, grandTotal - paidNum);

  // Summary (GST grand total is unchanged; wallet is a payment, not a tax deduction)
  const summary: GstInvoiceSummary = {
    subTotal: totalSubTotal.toFixed(2),
    discount: totalProductDiscount.toFixed(2),
    sgst: totalSGST.toFixed(2),
    cgst: totalCGST.toFixed(2),
    roundOff: roundoff.toFixed(2),
    grandTotal: grandTotal.toFixed(2),
    amountInWords: numberToWords(grandTotal),
    ...(walletAppliedNum > 0.01
      ? {
          walletApplied: walletAppliedNum.toFixed(2),
          ...(walletRefs ? { walletRefs } : {}),
          amountDue: dueNum.toFixed(2),
        }
      : {}),
  };

  return {
    items,
    summary,
    tax,
    invoiceData,
    company,
    party,
    gstRatePercent: taxPercentage,
    ...payment,
    accountDetails,
  };
};

const buildOrderInvoiceFirstHeaderHtml = (
  data: OrderInvoicePrepared,
  paging?: { pageIndex: number; pageCount: number }
): string => {
  const { company, party, invoiceData } = data;
  const companyState = resolveInvoiceState();
  const pageLabel = formatInvoicePageLabel(paging?.pageIndex ?? 0, paging?.pageCount ?? 1);
  return `
<table>
  <tr>
    <td width="50%">
      <b>${company.name}</b><br>
      ${company.address}<br>
      ${invoiceStateHtml(companyState.state, companyState.stateCode)}
      Phone: ${company.phone}<br>
      Email: ${company.email}
    </td>
    <td width="50%">
      <b>${party.name}</b><br>
      Party Address: ${party.address}<br>
      Town / District: ${formatTownDistrict(party.town, party.district) || '—'}<br>
      ${invoiceStateHtml(party.state, party.stateCode)}
      Ph.No: ${party.phone}<br>
      Party D.L No: ${party.dl}<br>
      GST No: ${party.gstin}
    </td>
  </tr>
</table>
<table>
  <tr>
    ${buildGstInvoiceTitleCell('SALES GST INVOICE', company.dl, company.gstin)}
    <td>
      Invoice No: ${invoiceData.no}<br>
      Due Date: ${invoiceData.dueDate}<br>
      User: ${invoiceData.user}
    </td>
    <td>
      Date: ${invoiceData.date}<br>
      Tray No: ${invoiceData.tray}<br>
      Processed By: ${invoiceData.processedBy}<br>
      ${pageLabel}
    </td>
  </tr>
</table>`;
};

const buildOrderInvoiceFooterBlocksHtml = (
  data: OrderInvoicePrepared,
  remarks: string
): string => {
  return `
${buildGstInvoiceTotalsSection(data.tax, data.summary, data.gstRatePercent / 2)}
${buildGstInvoiceFooter(
  remarks,
  data.summary.amountInWords,
  data.company.name,
  undefined,
  data.paymentQrDataUri,
  data.paymentUpiId,
  formatInvoiceAccountDetailsHtml(data.accountDetails)
)}`;
};

function escapeCsvField(value: string | number): string {
  const s = String(value ?? '');
  if (/[",\r\n\u2028\u2029]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Excel-friendly comma-separated invoice (matches PDF line-item columns plus header metadata). UTF-8 BOM. */
export function formatOrderInvoiceAsCsv(data: OrderInvoicePrepared): string {
  const { items, summary, tax, invoiceData, company, party, gstRatePercent } = data;

  const rows: string[][] = [
    ['Company Name', company.name],
    ['Company Address', company.address],
    ['Company GSTIN', company.gstin],
    ...invoiceAccountLines(data.accountDetails).map((line) => [line.label, line.value]),
    ['Party Name', party.name],
    ['Party Address', party.address],
    ['Town / District', formatTownDistrict(party.town, party.district)],
    ['Party GSTIN', party.gstin],
    ['Invoice No', invoiceData.no],
    ['Invoice Date', invoiceData.date],
    [],
    [
      'SN',
      'PRODUCT NAME',
      'PACK',
      'HSN',
      'BATCH',
      'EXP',
      'QTY',
      'FREE',
      'TQT',
      'MRP',
      'RATE',
      'DISC',
      'GST',
      'AMOUNT',
    ],
    ...items.map((it) => [
      String(it.sn),
      it.name,
      it.pack,
      it.hsn,
      it.batch,
      it.exp,
      it.qty,
      it.free,
      it.totalQty,
      it.mrp,
      it.rate,
      it.disc,
      it.gst,
      it.amount,
    ]),
    [],
    (() => {
      const taxLine =
        typeof tax.summaryAmt === 'string' && tax.summaryAmt.length > 0
          ? `${tax.summaryAmt}; CGST: ${tax.cgst}; SGST: ${tax.sgst}`
          : `Amt ${tax.rate}%: ${tax.taxable}; CGST ${(gstRatePercent / 2).toFixed(1)}%: ${tax.cgst}; SGST ${(
              gstRatePercent / 2
            ).toFixed(1)}%: ${tax.sgst}`;
      return ['Tax summary', taxLine];
    })(),
    ['SUB TOTAL', summary.subTotal],
    ['PRODUCT DISCOUNT', summary.discount],
    ['GST', (parseFloat(summary.sgst) + parseFloat(summary.cgst)).toFixed(2)],
    ...(summary.additionalDiscount && parseFloat(summary.additionalDiscount) > 0.001
      ? [['ADDITIONAL DISCOUNT', `-${summary.additionalDiscount}`] as string[]]
      : []),
    ['ROUND OFF', summary.roundOff],
    ['GRAND TOTAL', summary.grandTotal],
    ...(summary.walletApplied && parseFloat(summary.walletApplied) > 0.01
      ? [['WALLET', `-${summary.walletApplied}`] as string[]]
      : []),
    ...(summary.walletRefs
      ? [['Wallet credit notes', summary.walletRefs.replace(/<br>/g, '; ')]]
      : []),
    ...(summary.amountDue != null && summary.amountDue !== ''
      ? [['AMOUNT DUE', summary.amountDue] as string[]]
      : []),
  ];

  const body = rows.map((r) => r.map((c) => escapeCsvField(c)).join(',')).join('\r\n');
  return `\uFEFF${body}`;
}

export async function buildOrderInvoiceCsv(
  order: Order,
  options?: { purchaseInvoices?: PurchaseInvoice[] }
): Promise<string> {
  const data = await prepareOrderInvoiceData(order, options);
  return formatOrderInvoiceAsCsv(data);
}

export function csvUtf8ToDataUriBase64(csv: string): string {
  const utf8Bytes = new TextEncoder().encode(csv);
  let binary = '';
  utf8Bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return `data:text/csv;charset=utf-8;base64,${btoa(binary)}`;
}

function sanitizedOrderInvoicePdfFileName(order: Order): string {
  const raw = formatOrderInvoiceLabel(order)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = raw.length > 0 ? raw.slice(0, 80) : `order_${String(order.id).slice(0, 16)}`;
  return `${base}.pdf`;
}

function sanitizedOrderInvoiceCsvFileName(order: Order): string {
  const raw = formatOrderInvoiceLabel(order)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = raw.length > 0 ? raw.slice(0, 80) : `order_${String(order.id).slice(0, 16)}`;
  return `${base}.csv`;
}

export type GenerateOrderInvoiceOptions = {
  /**
   * Email PDF + CSV to `order.retailerEmail` via Cloud Function SMTP.
   * By default send runs in the background after PDF generation (unless `awaitEmail` is true).
   */
  emailPdfToRetailer?: boolean;
  /** Reuse cached purchase invoices (avoids a full collection download). */
  purchaseInvoices?: PurchaseInvoice[];
  /** When false, generate the PDF for email without a local file download. Default true. */
  downloadPdf?: boolean;
  /** Wait for the SMTP email attempt before resolving. Useful for Mark Delivered. */
  awaitEmail?: boolean;
  /** Skip per-invoice success/failure alerts (caller summarizes, e.g. bulk deliver). */
  suppressEmailAlerts?: boolean;
};

export type GenerateOrderInvoiceResult = {
  emailed?: boolean;
  emailedTo?: string;
  emailError?: string;
};

export const generateOrderInvoice = async (
  order: Order,
  options?: GenerateOrderInvoiceOptions
): Promise<GenerateOrderInvoiceResult> => {
  const prepareOpts = options?.purchaseInvoices?.length
    ? { purchaseInvoices: options.purchaseInvoices }
    : undefined;
  const downloadPdf = options?.downloadPdf !== false;
  const suppressEmailAlerts = options?.suppressEmailAlerts === true;

  try {
    const data = await prepareOrderInvoiceData(order, prepareOpts);
    const pdf = await buildPaginatedInvoicePdf({
      title: 'Sales GST Invoice',
      items: data.items,
      firstHeaderHtml: (page) => buildOrderInvoiceFirstHeaderHtml(data, page),
      buildContHeaderHtml: (page) =>
        buildContinuationHeaderHtml({
          title: 'SALES GST INVOICE',
          invoiceNo: data.invoiceData.no,
          date: data.invoiceData.date,
          pageIndex: page.pageIndex,
          pageCount: page.pageCount,
          partyName: data.party.name,
        }),
      buildItemsHtml: (pageItems) => buildGstInvoiceItemTableHtml(pageItems),
      footerHtml: buildOrderInvoiceFooterBlocksHtml(data, order.dispatchNotes || ''),
      buildFooterHtml: (page, ctx) =>
        buildGstInvoiceHalfPageFooter({
          pageItems: page.items,
          carriedForward: ctx.carriedForward,
          isLast: ctx.isLast,
          pageCount: page.pageCount,
          remarks: order.dispatchNotes || '',
          signatoryFor: data.company.name,
          amountInWords: ctx.isLast
            ? data.summary.amountInWords
            : `Total C/F Rs. ${ctx.carriedForward.toFixed(2)}`,
          paymentQrDataUri: data.paymentQrDataUri,
          paymentUpiId: data.paymentUpiId,
          accountDetailsHtml: ctx.isLast
            ? formatInvoiceAccountDetailsHtml(data.accountDetails)
            : '',
          lastSummary: ctx.isLast ? data.summary : undefined,
          lastTax: ctx.isLast ? data.tax : undefined,
          gstRateHalf: data.gstRatePercent / 2,
        }),
      fileName: `order-invoice-${order.id}.pdf`,
      download: downloadPdf,
      scale: 1.5,
    });

    if (downloadPdf && order.id) {
      markOrderInvoicePrinted(order.id);
    }

    if (!options?.emailPdfToRetailer) {
      return {};
    }

    const em = order.retailerEmail?.trim();
    if (!em || !em.includes('@')) {
      const emailError = 'This order has no retailer email — the PDF could not be emailed.';
      if (!suppressEmailAlerts) {
        await appAlert(
          downloadPdf
            ? 'Invoice downloaded, but this order has no retailer email — the PDF could not be emailed.'
            : emailError
        );
      }
      return { emailed: false, emailError };
    }

    const dataUri = pdf.output('datauristring');
    const fileName = sanitizedOrderInvoicePdfFileName(order);
    const csvFileName = sanitizedOrderInvoiceCsvFileName(order);

    const sendEmail = async (): Promise<GenerateOrderInvoiceResult> => {
      try {
        const csvText = await buildOrderInvoiceCsv(order, prepareOpts);
        const csvDataUri = csvUtf8ToDataUriBase64(csvText);
        const res = await sendOrderInvoicePdfToRetailer(order.id, dataUri, fileName, {
          csvBase64Uri: csvDataUri,
          csvFileName,
        });
        if (res.ok && res.emailedTo) {
          if (!suppressEmailAlerts) {
            await appAlert(`Invoice emailed to ${res.emailedTo} (PDF and CSV).`);
          }
          return { emailed: true, emailedTo: res.emailedTo };
        }
        const emailError = 'Email delivery could not be confirmed — check Firebase logs.';
        if (!suppressEmailAlerts) {
          await appAlert(
            downloadPdf
              ? 'Invoice was downloaded but email delivery could not be confirmed — check Firebase logs.'
              : emailError
          );
        }
        return { emailed: false, emailError };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('Email invoice failed:', err);
        if (!suppressEmailAlerts) {
          await appAlert(
            downloadPdf
              ? `Invoice downloaded, but emailing the retailer failed: ${message}`
              : `Emailing the retailer failed: ${message}`
          );
        }
        return { emailed: false, emailError: message };
      }
    };

    if (options.awaitEmail) {
      return await sendEmail();
    }
    void sendEmail();
    return {};
  } catch (error) {
    console.error('Error generating PDF:', error);
    if (!suppressEmailAlerts) {
      await appAlert('Failed to generate invoice. Please try again.');
    }
    return { emailed: false, emailError: 'Failed to generate invoice PDF.' };
  }
};

// HTML Template for Purchase Invoice
const getInvoiceHTML = async (invoice: PurchaseInvoice) => {
  const invoiceDate = invoice.invoiceDate instanceof Date ? invoice.invoiceDate : new Date(invoice.invoiceDate);
  
  // Calculate totals
  let totalSubTotal = 0;
  let totalProductDiscount = 0;
  // Note: totalGST will be calculated once at the end based on (Subtotal - Discount)
  
  // Fetch all medicines to get packaging info
  const medicineMap = new Map<string, string>();
  await Promise.all(
    invoice.items.map(async (item) => {
      if (item.medicineId) {
        try {
          const medicine = await getMedicineById(item.medicineId);
          if (medicine) {
            // Check unit field first
            let packaging = medicine.unit;
            
            // If unit is not available, check description for "Packaging: " pattern
            if (!packaging && medicine.description) {
              const packagingMatch = medicine.description.match(/Packaging:\s*(.+)/i);
              if (packagingMatch && packagingMatch[1]) {
                packaging = packagingMatch[1].trim();
              }
            }
            
            // Debug logging
            if (!packaging) {
              console.log(`No packaging found for medicine ${item.medicineId} (${item.medicineName}):`, {
                unit: medicine.unit,
                description: medicine.description,
                medicineData: medicine
              });
            }
            
            if (packaging) {
              medicineMap.set(item.medicineId, packaging);
            } else {
              // Set empty string so we know we tried
              medicineMap.set(item.medicineId, '-');
            }
          } else {
            console.warn(`Medicine not found for ID: ${item.medicineId}`);
            medicineMap.set(item.medicineId, '-');
          }
        } catch (error) {
          console.warn(`Failed to fetch medicine ${item.medicineId}:`, error);
          medicineMap.set(item.medicineId, '-');
        }
      } else {
        medicineMap.set('', '-');
      }
    })
  );
  
  const items = invoice.items.map((item, index) => {
    const quantity = item.quantity || 0;
    const freeQuantity = item.freeQuantity || 0;
    const totalQty = quantity + freeQuantity;
    const mrp = item.mrp || 0;
    const discountPercentage = item.discountPercentage || 0;
    const gstRate = item.gstRate || 5;
    const price = item.purchasePrice || 0;
    const totalAmount = price * quantity;
    
    // Discount = Total Amount * discountPercentage / 100
    const discountAmount = discountPercentage > 0 && totalAmount > 0
      ? (totalAmount * discountPercentage) / 100
      : 0;
    
    // Item amount in table = Price * Quantity (simple calculation - matches "Total" column)
    const itemAmount = totalAmount;
    
    // Subtotal = Sum of all "Total" column values (Price * Quantity)
    totalSubTotal += totalAmount;
    totalProductDiscount += discountAmount;
    
    // Format expiry date
    let expDate = '-';
    if (item.expiryDate) {
      let exp: Date;
      if (item.expiryDate instanceof Date) {
        exp = item.expiryDate;
      } else if (item.expiryDate && typeof item.expiryDate.toDate === 'function') {
        exp = item.expiryDate.toDate();
      } else if (typeof item.expiryDate === 'string' || typeof item.expiryDate === 'number') {
        exp = new Date(item.expiryDate);
      } else {
        exp = new Date();
      }
      expDate = format(exp, 'MM/yy');
    }
    
    // Get packaging from medicine master data
    const packaging = item.medicineId ? (medicineMap.get(item.medicineId) || '-') : '-';
    
    return {
      sn: index + 1,
      name: formatInvoiceProductName(item.medicineName || 'Unknown'),
      pack: packaging,
      hsn: (item as any).hsn || '300490',
      batch: item.batchNumber || '-',
      exp: expDate,
      qty: quantity.toFixed(2),
      free: freeQuantity > 0 ? freeQuantity.toFixed(2) : '0.00',
      totalQty: totalQty.toFixed(2),
      mrp: mrp > 0 ? mrp.toFixed(2) : '-',
      rate: price.toFixed(2),
      disc: discountPercentage > 0 ? discountPercentage.toFixed(2) : '0.00',
      gst: formatInvoiceLineGst(gstRate),
      amount: itemAmount.toFixed(2)
    };
  });
  
  // Subtotal is sum of all "Total" column values (Price * Quantity)
  // Calculate tax on (Subtotal - Product Discount) using average GST rate
  // Note: Bill discount has been removed from calculations
  const amountAfterDiscount = totalSubTotal - totalProductDiscount;
  const avgGstRate = invoice.items.length > 0
    ? invoice.items.reduce((sum, item) => sum + (item.gstRate || 5), 0) / invoice.items.length
    : 5;
  const totalGST = invoice.gst
    ? invoice.gst.cgst + invoice.gst.sgst + invoice.gst.igst
    : (amountAfterDiscount * avgGstRate) / 100;
  const printedPurchaseTax = printTaxFromDocument({
    gst: invoice.gst,
    taxAmount: invoice.taxAmount || totalGST,
  });
  const totalSGST = printedPurchaseTax.sgst;
  const totalCGST = printedPurchaseTax.cgst;
  const calculatedTotal = amountAfterDiscount + totalGST - normalizeAdditionalDiscount(invoice.additionalDiscount);
  const roundoff = Math.round(calculatedTotal) - calculatedTotal;
  const grandTotal = Math.round(Math.max(0, calculatedTotal));
  
  // Tax summary
  const taxableAmount = amountAfterDiscount;
  const tax = {
    taxable: taxableAmount.toFixed(2),
    cgst: totalCGST.toFixed(2),
    sgst: totalSGST.toFixed(2),
    igst: printedPurchaseTax.igst.toFixed(2),
    rate: avgGstRate.toFixed(0)
  };

  const additionalDiscountAmt = normalizeAdditionalDiscount(invoice.additionalDiscount);
  
  // Summary (calculated after tax calculations)
  const summary = {
    subTotal: totalSubTotal.toFixed(2),
    discount: totalProductDiscount.toFixed(2),
    sgst: totalSGST.toFixed(2),
    cgst: totalCGST.toFixed(2),
    roundOff: roundoff.toFixed(2),
    grandTotal: grandTotal.toFixed(2),
    amountInWords: numberToWords(grandTotal),
    ...(additionalDiscountAmt > 0 ? { additionalDiscount: additionalDiscountAmt.toFixed(2) } : {}),
  };
  
  // Party details - buyer (SimpliPharma / Sanchet on purchase invoices)
  const alternateBuyer = printedCompanyFromFirm(invoice.sellingFirmId);
  const party = alternateBuyer
    ? { ...alternateBuyer, ...resolveInvoiceState() }
    : { ...COMPANY_INVOICE_DETAILS, ...resolveInvoiceState() };

  // Company/Vendor details - fetch from vendor if vendorId is available (on top left)
  let company = {
    name: invoice.vendorName || 'N/A',
    address: (invoice as any).vendorAddress || '',
    phone: (invoice as any).vendorPhone || (invoice as any).phoneNumber || '',
    email: (invoice as any).vendorEmail || '',
    dl: (invoice as any).vendorDL || (invoice as any).drugLicenseNumber || '',
    gstin: (invoice as any).vendorGST || (invoice as any).gstNumber || '',
    ...resolveInvoiceState(),
  };
  
  // Try to fetch vendor details if vendorId is available
  if (invoice.vendorId) {
    try {
      const vendor = await getVendorById(invoice.vendorId);
      if (vendor) {
        company = {
          name: vendor.vendorName || company.name,
          address: vendor.address || company.address,
          phone: vendor.phoneNumber || company.phone,
          email: vendor.email || company.email,
          dl: vendor.drugLicenseNumber || company.dl,
          gstin: vendor.gstNumber || company.gstin,
          ...resolveInvoiceState(),
        };
      }
    } catch (error) {
      console.warn('Failed to fetch vendor details:', error);
      // Continue with invoice data
    }
  }
  
  // Invoice details
  const invoiceData = {
    no: invoice.invoiceNumber,
    date: format(invoiceDate, 'yyyy-MM-dd'),
    dueDate: format(invoiceDate, 'yyyy-MM-dd'),
    user: invoice.createdBy || 'Admin',
    tray: '-'
  };
  
  const buildFirstHeaderHtml = (paging?: { pageIndex: number; pageCount: number }) => {
    const pageLabel = formatInvoicePageLabel(paging?.pageIndex ?? 0, paging?.pageCount ?? 1);
    return `
<table>
  <tr>
    <td width="50%">
      <b>${company.name}</b><br>
      ${company.address}<br>
      ${invoiceStateHtml(company.state, company.stateCode)}
      Phone: ${company.phone}<br>
      Email: ${company.email}
    </td>
    <td width="50%">
      <b>${party.name}</b><br>
      Party Address: ${party.address}<br>
      ${invoiceStateHtml(party.state, party.stateCode)}
      Ph.No: ${party.phone}<br>
      Party D.L No: ${party.dl}<br>
      GST No: ${party.gstin}
    </td>
  </tr>
</table>
<table>
  <tr>
    ${buildGstInvoiceTitleCell('PURCHASE GST INVOICE', company.dl, company.gstin)}
    <td>
      Invoice No: ${invoiceData.no}<br>
      Due Date: ${invoiceData.dueDate}<br>
      User: ${invoiceData.user}
    </td>
    <td>
      Date: ${invoiceData.date}<br>
      ${pageLabel}
    </td>
  </tr>
</table>`;
  };

  const footerHtml = `
${buildGstInvoiceTotalsSection(tax, summary, avgGstRate / 2)}
${buildGstInvoiceFooter(invoice.notes || '', summary.amountInWords, party.name)}`;

  return {
    items: items as GstInvoiceLineItem[],
    firstHeaderHtml: buildFirstHeaderHtml(),
    buildFirstHeaderHtml,
    footerHtml,
    invoiceData,
    partyName: party.name,
    summary,
    tax,
    gstRateHalf: avgGstRate / 2,
    remarks: invoice.notes || '',
    signatoryFor: party.name,
  };
};

export const generatePurchaseInvoice = async (invoice: PurchaseInvoice) => {
  try {
    const parts = await getInvoiceHTML(invoice);
    await buildPaginatedInvoicePdf({
      title: 'Purchase GST Invoice',
      items: parts.items,
      firstHeaderHtml: (page) => parts.buildFirstHeaderHtml(page),
      buildContHeaderHtml: (page) =>
        buildContinuationHeaderHtml({
          title: 'PURCHASE GST INVOICE',
          invoiceNo: parts.invoiceData.no,
          date: parts.invoiceData.date,
          pageIndex: page.pageIndex,
          pageCount: page.pageCount,
          partyName: parts.partyName,
        }),
      buildItemsHtml: (pageItems) => buildGstInvoiceItemTableHtml(pageItems),
      footerHtml: parts.footerHtml,
      buildFooterHtml: (page, ctx) =>
        buildGstInvoiceHalfPageFooter({
          pageItems: page.items,
          carriedForward: ctx.carriedForward,
          isLast: ctx.isLast,
          pageCount: page.pageCount,
          remarks: parts.remarks,
          signatoryFor: parts.signatoryFor,
          amountInWords: ctx.isLast
            ? parts.summary.amountInWords
            : `Total C/F Rs. ${ctx.carriedForward.toFixed(2)}`,
          lastSummary: ctx.isLast ? parts.summary : undefined,
          lastTax: ctx.isLast ? parts.tax : undefined,
          gstRateHalf: parts.gstRateHalf,
        }),
      fileName: `purchase-invoice-${invoice.invoiceNumber}.pdf`,
      download: true,
      scale: 1.5,
    });
  } catch (error) {
    console.error('Error generating PDF:', error);
    await appAlert('Failed to generate invoice. Please try again.');
  }
};
