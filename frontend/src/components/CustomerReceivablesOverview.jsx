import { useCallback, useEffect, useState } from 'react';
import { ArrowPathIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import { customersAPI } from '../services/api';
import useCurrency from '../hooks/useCurrency';
import Card from './ui/Card';

const EMPTY_BUCKETS = [
  { key: 'current', label: 'Current' },
  { key: 'days1To30', label: '1–30 days overdue' },
  { key: 'days31To60', label: '31–60 days overdue' },
  { key: 'days61To90', label: '61–90 days overdue' },
  { key: 'days90Plus', label: '90+ days overdue' }
];

function Metric({ label, value, detail, emphasis = false }) {
  return (
    <Card className="p-4">
      <p className="text-caption text-text-secondary">{label}</p>
      <p className={`mt-2 text-h3 font-bold tabular-nums ${emphasis ? 'text-danger' : 'text-text-primary'}`}>
        {value}
      </p>
      {detail && <p className="mt-1 text-caption text-text-muted">{detail}</p>}
    </Card>
  );
}

export default function CustomerReceivablesOverview({ onSelectCustomer }) {
  const { format: formatCurrency } = useCurrency();
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const loadReport = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const response = await customersAPI.getReceivablesOverview();
      setReport(response.data?.report || null);
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Receivables report could not be loaded.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  if (loading) {
    return (
      <Card className="p-5">
        <div className="flex items-center justify-between">
          <div>
            <div className="h-4 w-40 animate-pulse rounded bg-surface-2" />
            <div className="mt-2 h-3 w-56 animate-pulse rounded bg-surface-2" />
          </div>
          <div className="h-8 w-8 animate-pulse rounded-lg bg-surface-2" />
        </div>
        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[0, 1, 2].map((item) => (
            <div key={item} className="h-24 animate-pulse rounded-xl bg-surface-2" />
          ))}
        </div>
      </Card>
    );
  }

  if (error && !report) {
    return (
      <Card className="p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-h4 font-semibold text-text-primary">Receivables</h2>
            <p className="mt-1 text-small text-danger">{error}</p>
          </div>
          <button type="button" onClick={() => loadReport(true)} className="rounded-lg border border-border px-3 py-2 text-small font-semibold text-text-primary hover:bg-surface-2">
            Try again
          </button>
        </div>
      </Card>
    );
  }

  const summary = report?.summary || {};
  const ageing = report?.ageing || [];
  const maxBucket = Math.max(1, ...ageing.map((bucket) => Number(bucket.amount) || 0));
  const exceptions = report?.exceptions || {};
  const reconciliation = report?.reconciliation || {};
  const exceptionCount = (exceptions.missingCanonicalDueDateCount || 0)
    + (exceptions.duplicateCanonicalEntryCount || 0)
    + (exceptions.dueDateMismatchCount || 0);

  return (
    <section aria-labelledby="receivables-heading" className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="receivables-heading" className="text-h3 font-bold text-text-primary">Receivables</h2>
          <p className="mt-1 text-small text-text-secondary">
            Outstanding customer credit as of {report?.asOfDate || 'today'} · {report?.scope?.type === 'organization' ? 'All active branches' : 'Authorized branches only'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadReport(true)}
          disabled={refreshing}
          className="inline-flex items-center justify-center gap-2 self-start rounded-lg border border-border px-3 py-2 text-small font-semibold text-text-primary transition-colors hover:bg-surface-2 disabled:opacity-60 sm:self-auto"
        >
          <ArrowPathIcon className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {error && <p role="status" className="text-small text-danger">{error}</p>}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="Outstanding invoices" value={formatCurrency(summary.outstanding || 0)} detail={`${summary.openInvoiceCount || 0} open invoices`} />
        <Metric label="Overdue receivables" value={formatCurrency(summary.overdue || 0)} detail={`${summary.overdueInvoiceCount || 0} overdue invoices`} emphasis />
        <Metric label="Current" value={formatCurrency(summary.current || 0)} detail="Not yet overdue" />
        <Metric label="Unclassified due dates" value={formatCurrency(exceptions.missingDueDateAmount || 0)} detail={`${exceptions.missingCanonicalDueDateCount || 0} invoices need review`} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.4fr)_minmax(300px,1fr)]">
        <Card className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-h4 font-semibold text-text-primary">Ageing breakdown</h3>
              <p className="mt-1 text-caption text-text-secondary">Days overdue are calculated using the Nairobi calendar.</p>
            </div>
          </div>
          <div className="mt-5 space-y-4">
            {EMPTY_BUCKETS.map((definition) => {
              const bucket = ageing.find((item) => item.key === definition.key) || {};
              const amount = Number(bucket.amount) || 0;
              const width = Math.min(100, (amount / maxBucket) * 100);
              return (
                <div key={definition.key}>
                  <div className="mb-1.5 flex items-center justify-between gap-3 text-small">
                    <span className="font-medium text-text-primary">{definition.label}</span>
                    <span className="tabular-nums text-text-secondary">{formatCurrency(amount)} <span className="text-text-muted">· {bucket.invoiceCount || 0}</span></span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-surface-2">
                    <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${width}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <Card className="p-5">
          <h3 className="text-h4 font-semibold text-text-primary">Balance reconciliation</h3>
          {reconciliation.comparisonAvailable ? (
            <>
              <div className="mt-4 space-y-3">
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Credit account balance</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.accountBalance || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Latest ledger balances</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.ledgerBalance || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Account-to-ledger variance</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.accountLedgerVariance || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Open invoice balances</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.outstandingInvoices || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Unallocated repayments</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.unallocatedRepayments || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3 text-small">
                  <span className="text-text-secondary">Bad-debt write-offs</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.writtenOffTotal ?? summary.writtenOffTotal ?? 0)}</strong>
                </div>
                <div className="border-t border-border pt-3">
                  <div className="flex justify-between gap-3 text-small">
                    <span className="font-semibold text-text-primary">Residual variance</span>
                    <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.residualVariance || 0)}</strong>
                  </div>
                </div>
              </div>
              <p className="mt-4 text-caption text-text-muted">{reconciliation.note}</p>
            </>
          ) : (
            <>
              <div className="mt-4 space-y-2 text-small">
                <div className="flex justify-between gap-3">
                  <span className="text-text-secondary">Unallocated repayments in scope</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.unallocatedRepayments || 0)}</strong>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-text-secondary">Bad-debt write-offs in scope</span>
                  <strong className="tabular-nums text-text-primary">{formatCurrency(reconciliation.writtenOffTotal ?? summary.writtenOffTotal ?? 0)}</strong>
                </div>
              </div>
              <p className="mt-4 text-caption text-text-muted">{reconciliation.note || 'Organization-wide balances are not shown for branch-scoped access.'}</p>
            </>
          )}
        </Card>
      </div>

      {exceptionCount > 0 && (
        <div role="status" className="flex gap-3 rounded-xl border border-warning/30 bg-warning/5 p-4">
          <ExclamationTriangleIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
          <div>
            <p className="text-small font-semibold text-text-primary">Ageing exceptions need review</p>
            <p className="mt-1 text-caption text-text-secondary">
              Missing ledger due dates: {exceptions.missingCanonicalDueDateCount || 0} · Duplicate credit entries: {exceptions.duplicateCanonicalEntryCount || 0} · Sale/ledger date mismatches: {exceptions.dueDateMismatchCount || 0}
            </p>
          </div>
        </div>
      )}

      <Card className="overflow-hidden">
        <div className="border-b border-border px-5 py-4">
          <h3 className="text-h4 font-semibold text-text-primary">Customers with outstanding credit</h3>
          <p className="mt-1 text-caption text-text-secondary">Top customers ranked by overdue amount, then total outstanding.</p>
        </div>
        {report?.topCustomers?.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-small">
              <thead className="bg-surface-2 text-caption text-text-secondary">
                <tr>
                  <th className="px-5 py-3 font-semibold">Customer</th>
                  <th className="px-5 py-3 text-right font-semibold">Invoices</th>
                  <th className="px-5 py-3 text-right font-semibold">Outstanding</th>
                  <th className="px-5 py-3 text-right font-semibold">Overdue</th>
                  <th className="px-5 py-3 text-right font-semibold">Oldest overdue</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {report.topCustomers.map((customer) => (
                  <tr key={customer.customerId} className="hover:bg-surface-2/60">
                    <td className="px-5 py-3">
                      <button type="button" onClick={() => onSelectCustomer?.({ id: customer.customerId, name: customer.name, phone: customer.phone })} className="text-left font-semibold text-text-primary hover:text-primary focus:outline-none focus:underline">
                        {customer.name}
                      </button>
                      {customer.phone && <p className="mt-0.5 text-caption text-text-muted">{customer.phone}</p>}
                    </td>
                    <td className="px-5 py-3 text-right tabular-nums text-text-secondary">{customer.invoiceCount}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-text-primary">{formatCurrency(customer.outstanding)}</td>
                    <td className="px-5 py-3 text-right tabular-nums font-semibold text-danger">{formatCurrency(customer.overdue)}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-text-secondary">{customer.oldestDaysOverdue ? `${customer.oldestDaysOverdue} days` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-5 py-8 text-center text-small text-text-secondary">No invoices with a verified due date are available in this scope.</p>
        )}
      </Card>
    </section>
  );
}
