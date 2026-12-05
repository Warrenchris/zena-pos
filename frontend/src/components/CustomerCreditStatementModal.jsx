import React, { useEffect, useMemo, useState } from 'react';
import { XMarkIcon, ArrowPathIcon, ArrowDownTrayIcon, PrinterIcon, DocumentTextIcon, TableCellsIcon } from '@heroicons/react/24/outline';
import { customersAPI } from '../services/api';
import { generatePDF } from '../utils/documentGenerator';
import { generateExcel } from '../utils/excelGenerator';
import { downloadCSV } from '../utils/csv';
import { PrintableDocumentContainer } from './documents/PrintableDocumentContainer';

const toDateInputValue = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const formatStatementDate = (value) => {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  }).format(new Date(value));
};

const money = (value) => Number(value || 0);

export default function CustomerCreditStatementModal({
  isOpen,
  customer,
  identity = {},
  formatCurrency = (value) => `KSh ${money(value).toFixed(2)}`,
  onClose
}) {
  const [from, setFrom] = useState(() => {
    const date = new Date();
    date.setDate(1);
    return toDateInputValue(date);
  });
  const [to, setTo] = useState(() => toDateInputValue(new Date()));
  const [statement, setStatement] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState('');

  useEffect(() => {
    if (!isOpen || !customer?.id) return undefined;
    let active = true;
    setLoading(true);
    setError('');
    setExportError('');
    setStatement(null);
    customersAPI.getCreditStatement(customer.id, { from, to })
      .then((response) => {
        if (active) setStatement(response.data?.statement || null);
      })
      .catch((err) => {
        if (active) setError(err.response?.data?.error || 'Unable to load the customer statement.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [isOpen, customer?.id, from, to]);

  const formatSignedBalance = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    const num = Number(value);
    if (!Number.isFinite(num)) return '—';
    if (num < 0) return `${formatCurrency(Math.abs(num))} (Prepaid credit)`;
    return formatCurrency(num);
  };

  const isOrgWide = statement?.scope?.isOrgWide === true;
  const rows = useMemo(() => (statement?.transactions || []).map((entry) => ({
    date: formatStatementDate(entry.date),
    type: String(entry.type || '').replace(/_/g, ' '),
    reference: entry.reference || entry.invoiceNumber || '—',
    dueDate: formatStatementDate(entry.dueDate),
    description: entry.description || 'Account transaction',
    branch: entry.shop?.name || '—',
    debit: money(entry.debitAmount),
    credit: money(entry.creditAmount),
    balance: isOrgWide ? money(entry.runningBalance) : '',
    balanceLabel: isOrgWide && money(entry.runningBalance) < 0 ? 'Prepaid credit' : ''
  })), [statement, isOrgWide]);

  if (!isOpen) return null;

  const periodLabel = `${from || 'Beginning'} to ${to || 'Today'}`;
  const columns = [
    { key: 'date', header: 'Date' },
    { key: 'type', header: 'Type' },
    { key: 'reference', header: 'Reference' },
    { key: 'dueDate', header: 'Due date' },
    { key: 'description', header: 'Description' },
    { key: 'branch', header: 'Branch' },
    { key: 'debit', header: 'Debit', type: 'currency' },
    { key: 'credit', header: 'Credit', type: 'currency' },
    ...(isOrgWide ? [{ key: 'balance', header: 'Running balance', type: 'currency' }] : [])
  ];

  const exportRows = rows.map((row) => ({ ...row }));
  const fileBase = `customer-${customer?.id || 'account'}-statement`;

  const handlePdf = async () => {
    if (!statement) return;
    setExporting('pdf');
    setExportError('');
    try {
      const summaryCards = isOrgWide
        ? [
          { label: 'Opening balance', value: formatCurrency(statement.summary.openingBalance) },
          { label: 'Total debits', value: formatCurrency(statement.summary.totalDebits) },
          { label: 'Total credits', value: formatCurrency(statement.summary.totalCredits) },
          { label: 'Closing balance', value: formatCurrency(statement.summary.closingBalance) }
        ]
        : [
          { label: 'Branch debits', value: formatCurrency(statement.summary.totalDebits) },
          { label: 'Branch credits', value: formatCurrency(statement.summary.totalCredits) },
          { label: 'Net movement', value: formatCurrency(statement.summary.netMovement) },
          { label: 'Transactions', value: statement.summary.transactionCount }
        ];
      await generatePDF({
        title: 'Customer Account Statement',
        subtitle: `${statement.customer.name} · ${periodLabel}`,
        documentNumber: `CREDIT-${statement.customer.id}`,
        identity,
        meta: [{ label: 'Statement scope', value: isOrgWide ? 'Organization-wide' : 'Authorized branch activity' }],
        summaryCards,
        columns: columns.map((column) => ({ header: column.header, dataKey: column.key })),
        rows: exportRows,
        orientation: 'landscape',
        fileName: `${fileBase}.pdf`
      });
    } catch (err) {
      setExportError(err.message || 'PDF export failed.');
    } finally {
      setExporting('');
    }
  };

  const handleExcel = async () => {
    if (!statement) return;
    setExporting('excel');
    setExportError('');
    try {
      await generateExcel({
        fileName: `${fileBase}.xlsx`,
        sheetName: 'Statement',
        title: 'Customer Account Statement',
        subtitle: `${statement.customer.name} · ${periodLabel}`,
        identity,
        meta: [
          { label: 'Statement scope', value: isOrgWide ? 'Organization-wide' : 'Authorized branch activity' },
          ...(isOrgWide ? [
            { label: 'Opening balance', value: statement.summary.openingBalance },
            { label: 'Closing balance', value: statement.summary.closingBalance }
          ] : [
            { label: 'Branch debits', value: statement.summary.totalDebits },
            { label: 'Branch credits', value: statement.summary.totalCredits }
          ])
        ],
        columns,
        rows: exportRows,
        summaryRow: [
          'TOTAL', '', '', '', '', '',
          money(statement.summary.totalDebits),
          money(statement.summary.totalCredits),
          ...(isOrgWide ? [money(statement.summary.closingBalance)] : [])
        ]
      });
    } catch (err) {
      setExportError(err.message || 'Excel export failed.');
    } finally {
      setExporting('');
    }
  };

  const handleCsv = () => {
    if (!statement) return;
    const csvRows = [
      ['Customer Account Statement'],
      ['Customer', statement.customer.name],
      ['Statement period', periodLabel],
      ['Statement scope', isOrgWide ? 'Organization-wide' : 'Authorized branch activity'],
      ...(isOrgWide ? [
        ['Opening balance', statement.summary.openingBalance],
        ['Closing balance', statement.summary.closingBalance]
      ] : [
        ['Branch debits', statement.summary.totalDebits],
        ['Branch credits', statement.summary.totalCredits],
        ['Net movement', statement.summary.netMovement]
      ]),
      [],
      columns.map((column) => column.header),
      ...exportRows.map((row) => columns.map((column) => row[column.key]))
    ];
    const result = downloadCSV(`${fileBase}.csv`, csvRows);
    if (!result.success) setExportError('CSV export could not be started.');
  };

  const handlePrint = () => {
    if (statement) window.print();
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-2 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="credit-statement-title">
      <div className="flex max-h-[96dvh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-border-default bg-surface shadow-2xl">
        <div className="no-print flex shrink-0 items-center justify-between gap-3 border-b border-border-default px-4 py-3 sm:px-6">
          <div>
            <h2 id="credit-statement-title" className="text-lg font-semibold text-text-primary">Customer statement</h2>
            <p className="text-xs text-text-secondary">{customer?.name || 'Customer account'} · Ledger-based financial history</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-text-secondary hover:bg-surface-2" aria-label="Close statement">
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        <div className="no-print flex shrink-0 flex-wrap items-end gap-3 border-b border-border-default bg-surface-2 px-4 py-3 sm:px-6">
          <label className="flex flex-col gap-1 text-xs font-medium text-text-secondary">From
            <input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} className="min-h-10 rounded-lg border border-border-default bg-surface px-3 text-sm text-text-primary" />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-text-secondary">To
            <input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} className="min-h-10 rounded-lg border border-border-default bg-surface px-3 text-sm text-text-primary" />
          </label>
          <div className="ml-auto flex flex-wrap gap-2">
            <button type="button" onClick={handlePdf} disabled={!statement || loading || !!exporting} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {exporting === 'pdf' ? <ArrowPathIcon className="h-4 w-4 animate-spin" /> : <DocumentTextIcon className="h-4 w-4" />} PDF
            </button>
            <button type="button" onClick={handleExcel} disabled={!statement || loading || !!exporting} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-border-default bg-surface px-3 py-2 text-sm font-semibold text-text-primary disabled:opacity-50">
              {exporting === 'excel' ? <ArrowPathIcon className="h-4 w-4 animate-spin" /> : <TableCellsIcon className="h-4 w-4" />} Excel
            </button>
            <button type="button" onClick={handleCsv} disabled={!statement || loading} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-border-default bg-surface px-3 py-2 text-sm font-semibold text-text-primary disabled:opacity-50">
              <ArrowDownTrayIcon className="h-4 w-4" /> CSV
            </button>
            <button type="button" onClick={handlePrint} disabled={!statement || loading} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-border-default bg-surface px-3 py-2 text-sm font-semibold text-text-primary disabled:opacity-50">
              <PrinterIcon className="h-4 w-4" /> Print
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto bg-surface-2 p-3 sm:p-5">
          {exportError && <div className="no-print mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700" role="alert">{exportError}</div>}
          {loading ? (
            <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-text-secondary"><ArrowPathIcon className="h-5 w-5 animate-spin" /> Loading statement…</div>
          ) : error ? (
            <div className="rounded-xl border border-red-300 bg-red-50 p-5 text-sm text-red-700" role="alert">{error}</div>
          ) : statement ? (
            <PrintableDocumentContainer
              title="Customer Account Statement"
              subtitle={periodLabel}
              documentNumber={`CREDIT-${statement.customer.id}`}
              identity={identity}
              meta={[{ label: 'Customer', value: statement.customer.name }, { label: 'Scope', value: isOrgWide ? 'Organization-wide' : 'Branch-scoped' }]}
              className="max-w-none p-4 sm:p-8"
            >
              <div className="mb-5 flex flex-wrap items-start justify-between gap-3 text-sm">
                <div>
                  <div className="font-semibold text-slate-900">{statement.customer.name}</div>
                  {statement.customer.phone && <div className="text-slate-600">{statement.customer.phone}</div>}
                  {statement.customer.email && <div className="text-slate-600">{statement.customer.email}</div>}
                </div>
                <div className="text-right text-xs text-slate-500">
                  <div>Statement period: {periodLabel}</div>
                  <div>{statement.scope.shops.map((shop) => shop.name).join(', ')}</div>
                </div>
              </div>

              {isOrgWide ? (
                <>
                  <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
                    {[
                      ['Opening balance', formatSignedBalance(statement.summary.openingBalance)],
                      ['Total debits', formatCurrency(statement.summary.totalDebits)],
                      ['Total credits', formatCurrency(statement.summary.totalCredits)],
                      [
                        Number(statement.summary.closingBalance) < 0 ? 'Closing (Prepaid credit)' : 'Closing balance',
                        formatSignedBalance(statement.summary.closingBalance)
                      ]
                    ].map(([label, formattedValue]) => (
                      <div key={label} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
                        <div className="mt-1 text-sm font-bold text-slate-900">{formattedValue}</div>
                      </div>
                    ))}
                  </div>
                  {Number(statement.summary.totalWrittenOff) > 0 && (
                    <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      Bad-debt write-offs in period: <strong>{formatCurrency(statement.summary.totalWrittenOff)}</strong> (excluded from repayments collected)
                    </div>
                  )}
                </>
              ) : (
                <div className="mb-5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                  Branch-scoped activity only. Organization-wide opening, running and closing balances are intentionally not shown because this statement excludes other branches.
                  <div className="mt-2 font-semibold">
                    Debits: {formatCurrency(statement.summary.totalDebits)} · Credits: {formatCurrency(statement.summary.totalCredits)} · Net movement: {formatCurrency(statement.summary.netMovement)}
                    {Number(statement.summary.totalWrittenOff) > 0 ? ` · Written off: ${formatCurrency(statement.summary.totalWrittenOff)}` : ''}
                  </div>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-left text-xs text-slate-800">
                  <thead className="bg-slate-100">
                    <tr>{['Date', 'Type', 'Reference', 'Due date', 'Description', 'Branch', 'Debit', 'Credit', ...(isOrgWide ? ['Balance'] : [])].map((heading) => <th key={heading} className="border-b border-slate-300 px-2 py-2 font-semibold">{heading}</th>)}</tr>
                  </thead>
                  <tbody>
                    {rows.length ? rows.map((row, index) => (
                      <tr key={`${statement.transactions[index].id}`}>
                        <td className="border-b border-slate-200 px-2 py-2 whitespace-nowrap">{row.date}</td>
                        <td className="border-b border-slate-200 px-2 py-2 whitespace-nowrap">{row.type}</td>
                        <td className="border-b border-slate-200 px-2 py-2 font-mono">{row.reference}</td>
                        <td className="border-b border-slate-200 px-2 py-2 whitespace-nowrap">{row.dueDate}</td>
                        <td className="border-b border-slate-200 px-2 py-2">{row.description}</td>
                        <td className="border-b border-slate-200 px-2 py-2">{row.branch}</td>
                        <td className="border-b border-slate-200 px-2 py-2 text-right">{formatCurrency(row.debit)}</td>
                        <td className="border-b border-slate-200 px-2 py-2 text-right">{formatCurrency(row.credit)}</td>
                        {isOrgWide && (
                          <td className={`border-b border-slate-200 px-2 py-2 text-right ${row.balance < 0 ? 'font-semibold text-emerald-700' : ''}`}>
                            {formatSignedBalance(row.balance)}
                          </td>
                        )}
                      </tr>
                    )) : (
                      <tr><td colSpan={isOrgWide ? 9 : 8} className="border-b border-slate-200 px-3 py-8 text-center text-slate-500">No credit ledger transactions were recorded in this period.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="mt-5 border-t border-slate-200 pt-3 text-[10px] text-slate-500">
                This statement is generated from Zabi One's customer credit ledger. Payment allocations are not repeated as separate receipts. This is a commercial account statement, not a KRA eTIMS fiscal receipt.
              </div>
            </PrintableDocumentContainer>
          ) : null}
        </div>
      </div>
    </div>
  );
}
