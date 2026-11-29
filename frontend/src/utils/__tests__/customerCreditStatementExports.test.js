import { generatePDF } from '../documentGenerator';
import { generateExcel } from '../excelGenerator';
import { generateCSVText } from '../csv';

const columns = [
  { key: 'date', header: 'Date' },
  { key: 'type', header: 'Type' },
  { key: 'reference', header: 'Reference' },
  { key: 'dueDate', header: 'Due date' },
  { key: 'description', header: 'Description' },
  { key: 'branch', header: 'Branch' },
  { key: 'debit', header: 'Debit', type: 'currency' },
  { key: 'credit', header: 'Credit', type: 'currency' },
  { key: 'balance', header: 'Running balance', type: 'currency' }
];

const rows = Array.from({ length: 85 }, (_, index) => ({
  date: `0${(index % 9) + 1} Nov 2026`,
  type: index % 2 ? 'REPAYMENT' : 'CREDIT SALE',
  reference: `CR-${String(index + 1).padStart(4, '0')}`,
  dueDate: index % 2 ? '—' : '30 Nov 2026',
  description: `Customer account transaction ${index + 1}`,
  branch: index % 2 ? 'Westlands' : 'CBD',
  debit: index % 2 ? 0 : 1250.5,
  credit: index % 2 ? 500 : 0,
  balance: 10000 + index * 750.5
}));

describe('Customer credit statement export artifacts', () => {
  it('generates a multi-page PDF with all statement rows', async () => {
    const result = await generatePDF({
      title: 'Customer Account Statement',
      subtitle: '01 Nov 2026 to 25 Nov 2026',
      documentNumber: 'CREDIT-42',
      identity: { displayName: 'Example Organization — Westlands', currency: 'KES', showPoweredBy: true },
      meta: [{ label: 'Scope', value: 'Organization-wide' }],
      summaryCards: [
        { label: 'Opening balance', value: 'KSh 10,000.00' },
        { label: 'Closing balance', value: 'KSh 73,792.50' }
      ],
      columns: columns.map((column) => ({ header: column.header, dataKey: column.key })),
      rows,
      orientation: 'landscape',
      fileName: 'customer-42-statement.pdf',
      save: false
    });

    expect(result.success).toBe(true);
    expect(result.buffer.byteLength).toBeGreaterThan(1000);
    expect(result.doc.internal.getNumberOfPages()).toBeGreaterThan(1);
  });

  it('generates a valid Excel workbook with statement rows, currency totals and frozen headers', async () => {
    const result = await generateExcel({
      fileName: 'customer-42-statement.xlsx',
      sheetName: 'Statement',
      title: 'Customer Account Statement',
      subtitle: '01 Nov 2026 to 25 Nov 2026',
      identity: { displayName: 'Example Organization — Westlands' },
      columns,
      rows,
      summaryRow: ['TOTAL', '', '', '', '', '', 53146.25, 21250, 73792.5],
      save: false
    });

    expect(result.success).toBe(true);
    expect(result.buffer.byteLength).toBeGreaterThan(1000);
    expect(result.workbook.SheetNames).toContain('Statement');
    expect(result.workbook.Sheets.Statement['!ref']).toBeTruthy();
    expect(result.workbook.Sheets.Statement['!views'][0].state).toBe('frozen');
  });

  it('produces UTF-8 BOM CSV with RFC 4180 quoting for commas, quotes and line breaks', () => {
    const csv = generateCSVText([
      ['Date', 'Description', 'Amount'],
      ['25 Nov 2026', 'Cash, "M-Pesa"\r\nreceived', 250.5]
    ]);

    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    expect(csv).toContain('"Cash, ""M-Pesa""\r\nreceived"');
    expect(csv).toContain('250.5');
  });
});
