import * as XLSX from 'xlsx';

export type ProductSummaryExcelRow = {
  productId: string;
  medicineName: string;
  vendorNames: string[];
};

function cellText(value: unknown): string {
  if (value == null) return '';
  return String(value).trim();
}

function headerKey(value: unknown): string {
  return cellText(value).toLowerCase().replace(/[_./]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const PRODUCT_HEADERS = new Set(['product id', 'productid', 'product code', 'item code']);
const NAME_HEADERS = new Set(['medicine name', 'medicine', 'item name', 'product name', 'name']);
const PRIORITY_HEADERS: Record<string, number> = {
  'p1 vendor': 0,
  p1: 0,
  'priority 1': 0,
  'p2 vendor': 1,
  p2: 1,
  'priority 2': 1,
  'p3 vendor': 2,
  p3: 2,
  'priority 3': 2,
  'p4 vendor': 3,
  p4: 3,
  'priority 4': 3,
  'p5 vendor': 4,
  p5: 4,
  'priority 5': 4,
};

/** Read an edited product-summary sheet. P1–P5 vendor names are the columns that matter. */
export function parseProductSummaryExcel(data: ArrayBuffer): ProductSummaryExcelRow[] {
  const book = XLSX.read(data, { type: 'array' });
  const sheet = book.Sheets[book.SheetNames[0]];
  if (!sheet) return [];
  const rows = XLSX.utils.sheet_to_json<(string | number | null)[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
  });

  let headerIndex = -1;
  let productCol = -1;
  let nameCol = -1;
  const priorityCols = [-1, -1, -1, -1, -1];
  const scan = Math.min(rows.length, 20);
  for (let i = 0; i < scan; i += 1) {
    const row = rows[i] || [];
    let p = -1;
    let n = -1;
    const nextPriority = [-1, -1, -1, -1, -1];
    row.forEach((cell, col) => {
      const key = headerKey(cell);
      if (PRODUCT_HEADERS.has(key)) p = col;
      else if (NAME_HEADERS.has(key)) n = col;
      else if (key in PRIORITY_HEADERS) nextPriority[PRIORITY_HEADERS[key]] = col;
    });
    if ((p >= 0 || n >= 0) && nextPriority.some((col) => col >= 0)) {
      headerIndex = i;
      productCol = p;
      nameCol = n;
      nextPriority.forEach((col, index) => {
        priorityCols[index] = col;
      });
      break;
    }
  }

  if (headerIndex < 0) {
    throw new Error('The Excel file needs Product ID or Medicine Name, plus P1–P5 Vendor columns.');
  }

  const parsed: ProductSummaryExcelRow[] = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const productId = productCol >= 0 ? cellText(row[productCol]) : '';
    const medicineName = nameCol >= 0 ? cellText(row[nameCol]) : '';
    if (!productId && !medicineName) continue;
    parsed.push({
      productId,
      medicineName,
      vendorNames: priorityCols.map((col) => (col >= 0 ? cellText(row[col]) : '')),
    });
  }
  return parsed;
}
