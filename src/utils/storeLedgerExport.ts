import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import { format } from 'date-fns';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { auth, storage } from '../services/firebase';
import { COMPANY_INVOICE_DETAILS } from './invoicePartyDefaults';
import { formatLedgerAmount, type StoreLedgerResult } from './storeLedger';
import { istDateStampCompact } from './dateTime';
import { buildWhatsAppUrl, normalizeWhatsAppPhone } from './orderWhatsAppItems';
import { formatWhatsAppPdfText, registerSharedPdfLink } from './sharePdfWhatsApp';

const ledgerDateFmt = (d: Date) => format(d, 'd-MMM-yy');
const periodFmt = (d: Date) => format(d, 'd-MMM-yy');

function ledgerFileBase(ledger: StoreLedgerResult): string {
  const safeName = ledger.storeName.replace(/[^\w\-]+/g, '_').slice(0, 40);
  return `store-ledger-${safeName}-${istDateStampCompact()}`;
}

/** Compact text PDF (KB-scale, not MB image raster). */
export function buildStoreLedgerPdfBlob(ledger: StoreLedgerResult): {
  blob: Blob;
  fileName: string;
} {
  const pdf = new jsPDF('p', 'mm', 'a4');
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 10;
  const usableWidth = pageWidth - margin * 2;
  let y = margin;

  const ensureSpace = (need: number) => {
    if (y + need <= pageHeight - margin) return;
    pdf.addPage();
    y = margin;
    drawTableHeader();
  };

  const centerText = (text: string, size: number, bold = false) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    pdf.text(text, pageWidth / 2, y, { align: 'center' });
    y += size * 0.45 + 1.5;
  };

  const rightEdge = pageWidth - margin;
  const measure = (text: string, size: number, bold: boolean) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    return pdf.getTextWidth(text || '');
  };
  const colWidth = (header: string, values: string[]) => {
    const headerWidth = measure(header, 8, true);
    const bodyWidth = values.reduce((max, value) => Math.max(max, measure(value, 7.5, true)), 0);
    return Math.max(headerWidth, bodyWidth) + 3;
  };

  const debitValues = ledger.entries.map((e) => (e.debit ? formatLedgerAmount(e.debit) : ''));
  const creditValues = ledger.entries.map((e) => (e.credit ? formatLedgerAmount(e.credit) : ''));
  if (ledger.closingBalance > 0) debitValues.push(formatLedgerAmount(ledger.closingBalance));
  if (ledger.closingBalance < 0) creditValues.push(formatLedgerAmount(Math.abs(ledger.closingBalance)));

  const gap = 3;
  const dateW = colWidth('Date', ['11-Nov-26']);
  const typeW = colWidth(
    'Vch Type',
    ledger.entries.map((e) => (e.vchType === 'Opening' ? '' : e.vchType))
  );
  const vchW = colWidth(
    'Vch No.',
    ledger.entries.map((e) => e.vchNo || '')
  );
  const debitW = colWidth('Debit', debitValues);
  const creditW = colWidth('Credit', creditValues);
  const balanceW = colWidth('Balance', [
    ...ledger.entries.map((e) => formatLedgerAmount(e.balance)),
    formatLedgerAmount(ledger.closingBalance),
  ]);

  // Amounts sit on the right. Voucher number ends before the debit column starts.
  const cols = {
    date: margin,
    particulars: margin + dateW + gap,
    balance: rightEdge,
    credit: rightEdge - balanceW - gap,
    debit: rightEdge - balanceW - gap - creditW - gap,
    vchNo: rightEdge - balanceW - gap - creditW - gap - debitW - gap - vchW,
    vchType: 0,
  };
  cols.vchType = cols.vchNo - gap - typeW;

  const drawTableHeader = () => {
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8);
    pdf.setDrawColor(40);
    pdf.setLineWidth(0.3);
    pdf.line(margin, y - 3, rightEdge, y - 3);
    pdf.text('Date', cols.date, y);
    pdf.text('Particulars', cols.particulars, y);
    pdf.text('Vch Type', cols.vchType, y);
    pdf.text('Vch No.', cols.vchNo, y);
    pdf.text('Debit', cols.debit, y, { align: 'right' });
    pdf.text('Credit', cols.credit, y, { align: 'right' });
    pdf.text('Balance', rightEdge, y, { align: 'right' });
    y += 2;
    pdf.line(margin, y, rightEdge, y);
    y += 4;
    pdf.setFont('helvetica', 'normal');
  };

  centerText(COMPANY_INVOICE_DETAILS.name, 11, true);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8);
  const addrLines = pdf.splitTextToSize(COMPANY_INVOICE_DETAILS.address, usableWidth);
  for (const line of addrLines) {
    pdf.text(line, pageWidth / 2, y, { align: 'center' });
    y += 3.5;
  }
  y += 2;
  pdf.setDrawColor(80);
  pdf.line(margin, y, rightEdge, y);
  y += 5;

  centerText(ledger.storeName, 10, true);
  centerText('Ledger Account', 9, false);
  if (ledger.storeCode !== '—') centerText(`Store code: ${ledger.storeCode}`, 8);
  if (ledger.storeAddress && ledger.storeAddress !== '—') {
    const storeAddr = pdf.splitTextToSize(ledger.storeAddress, usableWidth);
    for (const line of storeAddr) {
      pdf.setFontSize(8);
      pdf.text(line, pageWidth / 2, y, { align: 'center' });
      y += 3.5;
    }
  }
  if (ledger.storeGstNumber !== '—') centerText(`GSTIN: ${ledger.storeGstNumber}`, 8);
  centerText(`${periodFmt(ledger.fromDate)} to ${periodFmt(ledger.toDate)}`, 8);
  y += 3;

  const formatPdfCurrency = (n: number) =>
    `Rs. ${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const summary = [
    ['Opening', formatPdfCurrency(ledger.openingBalance)],
    ['Total debit', formatPdfCurrency(ledger.totalDebit)],
    ['Total credit', formatPdfCurrency(ledger.totalCredit)],
    ['Closing', formatPdfCurrency(ledger.closingBalance)],
  ] as const;
  const summaryColW = usableWidth / summary.length;
  pdf.setFontSize(8);
  summary.forEach(([label, value], index) => {
    const x = margin + index * summaryColW;
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(90);
    pdf.text(label, x, y);
    pdf.setFont('helvetica', 'bold');
    pdf.setTextColor(0);
    pdf.text(value, x, y + 4);
  });
  pdf.setTextColor(0);
  y += 10;

  drawTableHeader();

  const maxParticularsWidth = cols.vchType - cols.particulars - 2;

  const drawRow = (
    date: string,
    particulars: string,
    vchType: string,
    vchNo: string,
    debit: string,
    credit: string,
    balance: string,
    bold = false
  ) => {
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(7.5);
    const partLines = pdf.splitTextToSize(particulars || '—', maxParticularsWidth);
    const rowHeight = Math.max(4, partLines.length * 3.2);
    ensureSpace(rowHeight + 1);
    const rowTop = y;
    pdf.text(date, cols.date, rowTop);
    pdf.text(partLines, cols.particulars, rowTop);
    pdf.text(vchType, cols.vchType, rowTop);
    pdf.text(vchNo, cols.vchNo, rowTop);
    if (debit) pdf.text(debit, cols.debit, rowTop, { align: 'right' });
    if (credit) pdf.text(credit, cols.credit, rowTop, { align: 'right' });
    pdf.text(balance, rightEdge, rowTop, { align: 'right' });
    y = rowTop + rowHeight;
  };

  for (const e of ledger.entries) {
    const particulars =
      e.particularsBold != null ? `${e.particulars}${e.particularsBold}` : e.particulars;
    drawRow(
      ledgerDateFmt(e.date),
      particulars,
      e.vchType === 'Opening' ? '' : e.vchType,
      e.vchNo,
      e.debit ? formatLedgerAmount(e.debit) : '',
      e.credit ? formatLedgerAmount(e.credit) : '',
      formatLedgerAmount(e.balance),
      e.isSummary === true
    );
  }

  drawRow(
    '',
    'Closing Balance',
    '',
    '',
    ledger.closingBalance > 0 ? formatLedgerAmount(ledger.closingBalance) : '',
    ledger.closingBalance < 0 ? formatLedgerAmount(Math.abs(ledger.closingBalance)) : '',
    formatLedgerAmount(ledger.closingBalance),
    true
  );

  const fileName = `${ledgerFileBase(ledger)}.pdf`;
  const blob = pdf.output('blob');
  return { blob, fileName };
}

export async function downloadStoreLedgerPdf(ledger: StoreLedgerResult): Promise<void> {
  const { blob, fileName } = buildStoreLedgerPdfBlob(ledger);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Upload compact PDF and open WhatsApp Web with a shareable link. */
export async function shareStoreLedgerPdfOnWhatsApp(
  ledger: StoreLedgerResult,
  phoneRaw?: string | null
): Promise<{ opened: boolean; downloadUrl: string; fileName: string }> {
  const { blob, fileName } = buildStoreLedgerPdfBlob(ledger);
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Sign in required to share ledger PDF');

  const path = `store_ledgers/${uid}/${Date.now()}_${fileName}`;
  const fileRef = ref(storage, path);
  await uploadBytes(fileRef, blob, { contentType: 'application/pdf' });
  const downloadUrl = await getDownloadURL(fileRef);
  let shareUrl = downloadUrl;
  try {
    shareUrl = await registerSharedPdfLink({
      fileName,
      downloadUrl,
      storagePath: path,
      uid,
    });
  } catch (err) {
    console.warn('Could not register short ledger PDF link; using storage URL', err);
  }

  const period = `${periodFmt(ledger.fromDate)} to ${periodFmt(ledger.toDate)}`;
  const closing =
    ledger.closingBalance >= 0
      ? `Dr ${formatLedgerAmount(ledger.closingBalance)}`
      : `Cr ${formatLedgerAmount(Math.abs(ledger.closingBalance))}`;
  const text = formatWhatsAppPdfText(
    [
      `SimpliPharma — Store ledger`,
      `Store: ${ledger.storeName}${ledger.storeCode !== '—' ? ` (${ledger.storeCode})` : ''}`,
      `Period: ${period}`,
      `Closing: *${closing}*`,
    ].join('\n'),
    fileName,
    shareUrl
  );

  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* ignore */
  }

  const phone = normalizeWhatsAppPhone(phoneRaw);
  if (phone) {
    window.open(buildWhatsAppUrl(phone, text), '_blank', 'noopener,noreferrer');
    return { opened: true, downloadUrl, fileName };
  }
  return { opened: false, downloadUrl, fileName };
}

export function downloadStoreLedgerExcel(ledger: StoreLedgerResult): void {
  const headerRows: (string | number)[][] = [
    [COMPANY_INVOICE_DETAILS.name],
    [COMPANY_INVOICE_DETAILS.address],
    [],
    [ledger.storeName],
    ['Ledger Account'],
    ...(ledger.storeCode !== '—' ? [[`Store code: ${ledger.storeCode}`]] : []),
    [ledger.storeAddress],
    ...(ledger.storeGstNumber !== '—' ? [[`GSTIN: ${ledger.storeGstNumber}`]] : []),
    [`${periodFmt(ledger.fromDate)} to ${periodFmt(ledger.toDate)}`],
    [],
    ['Date', 'Particulars', 'Vch Type', 'Vch No.', 'Debit', 'Credit', 'Balance'],
  ];

  const dataRows = ledger.entries.map((e) => [
    ledgerDateFmt(e.date),
    e.particularsBold ? `${e.particulars}${e.particularsBold}` : e.particulars,
    e.vchType === 'Opening' ? '' : e.vchType,
    e.vchNo,
    e.debit || '',
    e.credit || '',
    e.balance,
  ]);

  dataRows.push([
    '',
    'Closing Balance',
    '',
    '',
    ledger.closingBalance > 0 ? ledger.closingBalance : '',
    ledger.closingBalance < 0 ? Math.abs(ledger.closingBalance) : '',
    ledger.closingBalance,
  ]);

  const ws = XLSX.utils.aoa_to_sheet([...headerRows, ...dataRows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Ledger');
  XLSX.writeFile(wb, `${ledgerFileBase(ledger)}.xlsx`);
}
