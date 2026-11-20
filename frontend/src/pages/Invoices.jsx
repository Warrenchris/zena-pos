import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MagnifyingGlassIcon,
  ArrowDownTrayIcon,
  PrinterIcon,
  ArrowPathIcon,
  XMarkIcon,
  DocumentTextIcon,
  EyeIcon
} from '@heroicons/react/24/outline';
import { formatDateLong, formatDateShort, formatDateTime } from '../utils/formatters';
import Spinner from '../components/ui/Spinner';
import { useCurrency } from '../hooks/useCurrency';
import { useToast } from '../components/Toast';
import api, { salesAPI } from '../services/api';
import { invoicesAPI } from '../services/api/invoices';
import {
  fetchInvoices,
  fetchInvoiceById,
  setPage,
  setFilters,
  selectInvoices,
  selectInvoicesLoading,
  selectInvoicesError,
  selectInvoicesTotal,
  selectInvoicesPage,
  selectInvoicesLimit,
  selectInvoicesFilters,
} from '../store/slices/invoicesSlice';
import PageHeader from '../components/ui/PageHeader';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Table from '../components/ui/Table';
import Badge from '../components/ui/Badge';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';
import Modal from '../components/ui/Modal';
import { usePermissions } from '../hooks/usePermissions';

const getStatusVariant = (status) => {
  switch (status?.toLowerCase()) {
    case 'paid':
    case 'completed':
      return 'success';
    case 'pending':
      return 'warning';
    case 'overdue':
    case 'failed':
      return 'danger';
    case 'canceled':
      return 'neutral';
    default:
      return 'neutral';
  }
};

const InvoiceDetailDrawer = ({ invoice, isOpen, onClose, onDownload, onPrint, onMarkPaid, canManageSales }) => {
  const { format: formatCurrency } = useCurrency();

  const handleDownload = () => {
    if (invoice && onDownload) {
      onDownload(invoice, { stopPropagation: () => {} });
    }
  };

  const handlePrint = () => {
    if (invoice && onPrint) {
      onPrint(invoice, { stopPropagation: () => {} });
    }
  };

  if (!isOpen || !invoice) return null;

  return (
    <div className="fixed inset-0 overflow-hidden z-50">
      <div className="absolute inset-0 overflow-hidden">
        <div className="absolute inset-0 bg-stone-950/40 backdrop-blur-xs transition-opacity" onClick={onClose} />
        <div className="pointer-events-none fixed inset-y-0 right-0 flex max-w-full pl-0 sm:pl-10">
          <div className="pointer-events-auto w-screen max-w-full sm:max-w-md">
            <div className="flex h-full min-h-0 flex-col overflow-hidden bg-surface shadow-modal border-l border-border-default transition-all duration-200">
              <div className="shrink-0 px-4 py-4 sm:px-6 sm:py-5 bg-surface-2/40 border-b border-border-default flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="break-words text-h3 font-bold text-text-primary tracking-tight">Invoice #{invoice.invoiceNumber}</h2>
                  <p className="text-caption text-text-muted mt-0.5">
                    Issued on {invoice.dateIssued ? formatDateLong(invoice.dateIssued) : 'N/A'}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1 sm:gap-2">
                  {canManageSales && invoice.status?.toLowerCase() === 'pending' && onMarkPaid && (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => onMarkPaid(invoice)}
                      className="text-caption"
                    >
                      Mark as Paid
                    </Button>
                  )}
                  <button
                    onClick={handlePrint}
                    className="touch-target inline-flex items-center justify-center p-2.5 rounded-xl text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors"
                    title="Print PDF"
                  >
                    <PrinterIcon className="h-5 w-5" />
                  </button>
                  <button
                    onClick={handleDownload}
                    className="touch-target inline-flex items-center justify-center p-2.5 rounded-xl text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors"
                    title="Download PDF"
                  >
                    <ArrowDownTrayIcon className="h-5 w-5" />
                  </button>
                  <button
                    onClick={onClose}
                    className="touch-target inline-flex items-center justify-center p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors"
                  >
                    <XMarkIcon className="h-5 w-5" />
                  </button>
                </div>
              </div>

              <div className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6 space-y-5 sm:space-y-6 text-text-primary">
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-4 p-4 rounded-xl bg-surface-2/40 border border-border-default">
                  <div>
                    <h4 className="text-caption font-semibold text-text-muted uppercase tracking-wider">Customer</h4>
                    <p className="mt-1 break-words text-body font-semibold text-text-primary">{invoice.Customer?.name || invoice.customer?.name || invoice.customerName || WALK_IN_CUSTOMER_NAME}</p>
                  </div>
                  <div>
                    <h4 className="text-caption font-semibold text-text-muted uppercase tracking-wider">Status</h4>
                    <div className="mt-1">
                      <Badge variant={getStatusVariant(invoice.status)}>
                        {invoice.status}
                      </Badge>
                    </div>
                  </div>
                </div>

                <div>
                  <h4 className="text-caption font-semibold text-text-muted uppercase tracking-wider mb-3">Line Items</h4>
                  <div className="space-y-2">
                    {invoice.items && invoice.items.length > 0 ? (
                      invoice.items.map((item, index) => (
                        <div key={index} className="flex flex-col items-start gap-2 p-3 rounded-xl border border-border-default bg-surface-2/20 text-small sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <p className="break-words font-semibold text-text-primary">{item.name}</p>
                            <p className="text-caption text-text-muted">{item.quantity} × {formatCurrency(item.price)}</p>
                          </div>
                          <p className="max-w-full break-words font-bold text-primary sm:text-right">{formatCurrency(item.quantity * item.price)}</p>
                        </div>
                      ))
                    ) : (
                      <p className="text-small text-text-muted">No line items detailed</p>
                    )}
                  </div>
                </div>

                <div className="p-4 rounded-xl bg-surface-2/50 border border-border-default space-y-2 text-small">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-text-secondary">
                    <span>Subtotal</span>
                    <span>{formatCurrency(invoice.subtotal)}</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-text-secondary">
                    <span>Tax</span>
                    <span>{formatCurrency(invoice.tax)}</span>
                  </div>
                  {invoice.discount > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-text-secondary">
                      <span>Discount</span>
                      <span className="text-danger">-{formatCurrency(invoice.discount)}</span>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-body font-bold text-text-primary pt-2 border-t border-border-default">
                    <span>Total Amount</span>
                    <span className="text-primary">{formatCurrency(invoice.total)}</span>
                  </div>
                </div>

                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-4 text-small">
                  {invoice.status?.toLowerCase() === 'paid' && (
                    <div>
                      <h4 className="text-caption font-semibold text-text-muted uppercase tracking-wider">Payment Method</h4>
                      <p className="mt-1 font-medium text-text-primary capitalize">{invoice.paymentMethod || 'cash'}</p>
                    </div>
                  )}
                  <div>
                    <h4 className="text-caption font-semibold text-text-muted uppercase tracking-wider">Issued By</h4>
                    <p className="mt-1 font-medium text-text-primary">{invoice.issuerName || 'System Admin'}</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

function InvoiceCreateModal({ open, onClose, onCreated }) {
  const { hasPermission } = usePermissions();
  const canManageSales = hasPermission('manage_sales');
  const [sales, setSales] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedSale, setSelectedSale] = useState('');

  useEffect(() => {
    if (open) {
      setLoading(true);
      const fetchSales = canManageSales
        ? salesAPI.getAll({ limit: 50 })
        : salesAPI.getMySales({ limit: 50 });

      fetchSales
        .then((res) => {
          const list = res.data?.sales || res.data?.rows || (Array.isArray(res.data) ? res.data : []);
          setSales(list);
        })
        .catch((err) => {
          console.error('Error fetching sales:', err);
          setError('Could not fetch sales');
        })
        .finally(() => setLoading(false));
    }
  }, [open, canManageSales]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      await invoicesAPI.create({ saleId: selectedSale });
      onCreated();
      onClose();
    } catch (err) {
      setError('Failed to create invoice: ' + (err?.response?.data?.error || err.message));
    }
    setLoading(false);
  };

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title="Create New Invoice"
      description="Select a completed sale transaction to issue a formal invoice."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-small font-semibold text-text-primary mb-1.5">Select Sale Transaction</label>
          <select
            className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
            value={selectedSale}
            onChange={(e) => setSelectedSale(e.target.value)}
            required
            disabled={loading}
          >
            <option value="">Choose sale transaction...</option>
            {sales.map((sale) => (
              <option key={sale.id} value={sale.id}>
                {sale.invoiceNumber || sale.id} • {sale.Customer?.name || sale.customer?.name || sale.customerName || WALK_IN_CUSTOMER_NAME} • {formatDateTime(sale.createdAt)}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-danger/10 border border-danger/30 text-danger text-small">
            {error}
          </div>
        )}

        <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
          <Button className="w-full sm:w-auto min-h-[44px]" variant="outline" type="button" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button className="w-full sm:w-auto min-h-[44px]" variant="primary" type="submit" loading={loading} disabled={!selectedSale || loading}>
            Generate Invoice
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const normalizeInvoice = (inv) => {
  if (!inv) return null;
  const customer = inv.customer || inv.client || inv.sale?.Customer || inv.sale?.customer || {};
  const items = inv.items || inv.line_items || inv.sale_items || [];
  const normalizedItems = Array.isArray(items)
    ? items.map((it) => ({
        name: it.name || it.product?.name || it.product_name || it.title || 'Product',
        quantity: Number(it.quantity ?? 1),
        price: Number(it.price ?? it.unitPrice ?? 0),
      }))
    : [];

  const subtotal = inv.subtotal ?? inv.sub_total ?? 0;
  const tax = inv.tax ?? 0;
  const discount = inv.discount ?? 0;
  const total = inv.total ?? inv.amount ?? (Number(subtotal) + Number(tax) - Number(discount));

  return {
    id: inv.id ?? inv.invoice_id,
    invoiceNumber: inv.invoiceNumber || inv.invoice_no || inv.ref || '',
    customerName: inv.customerName || inv.customer_name || customer.name || (inv.sale?.customerName) || WALK_IN_CUSTOMER_NAME,
    dateIssued: inv.dateIssued || inv.createdAt || new Date().toISOString(),
    status: inv.status || 'pending',
    items: normalizedItems,
    subtotal: Number(subtotal) || 0,
    tax: Number(tax) || 0,
    discount: Number(discount) || 0,
    total: Number(total) || 0,
    paymentMethod: inv.paymentMethod || inv.sale?.paymentMethod || 'cash',
    issuerName: inv.user?.name || inv.issuerName || 'System Admin',
  };
};

export default function Invoices() {
  const dispatch = useDispatch();
  const { format: formatCurrency } = useCurrency();
  const { hasPermission } = usePermissions();
  const canManageSales = hasPermission('manage_sales');
  const toast = useToast();
  const showToast = (type, message, title) => {
    if (toast?.showToast) {
      toast.showToast({ type, message, title: title || (type === 'error' ? 'Error' : 'Notification') });
    }
  };

  const rawInvoices = useSelector(selectInvoices);
  const loading = useSelector(selectInvoicesLoading);
  const error = useSelector(selectInvoicesError);
  const total = useSelector(selectInvoicesTotal);
  const currentPage = useSelector(selectInvoicesPage);
  const itemsPerPage = useSelector(selectInvoicesLimit);
  const filters = useSelector(selectInvoicesFilters);

  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [searchInput, setSearchInput] = useState(filters.search || '');
  const [markPaidInvoice, setMarkPaidInvoice] = useState(null);
  const [markPaidPaymentMethod, setMarkPaidPaymentMethod] = useState('cash');
  const [markPaidLoading, setMarkPaidLoading] = useState(false);

  const handleOpenMarkPaidModal = (inv, e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    setMarkPaidInvoice(inv);
    setMarkPaidPaymentMethod('cash');
  };

  const handleConfirmMarkPaid = async (e) => {
    e.preventDefault();
    if (!markPaidInvoice) return;
    setMarkPaidLoading(true);
    try {
      const res = await invoicesAPI.markPaid(markPaidInvoice.id, {
        paymentMethod: markPaidPaymentMethod
      });
      showToast('success', `Invoice #${markPaidInvoice.invoiceNumber} marked as paid`);
      setMarkPaidInvoice(null);
      loadInvoices();
      if (selectedInvoice && (selectedInvoice.id === markPaidInvoice.id)) {
        if (res?.data) {
          setSelectedInvoice(normalizeInvoice(res.data));
        } else {
          handleSelectInvoice(markPaidInvoice.id);
        }
      }
    } catch (err) {
      const msg = err.response?.data?.error || err.response?.data?.message || err.message || 'Failed to mark invoice as paid';
      showToast('error', msg);
    } finally {
      setMarkPaidLoading(false);
    }
  };

  // Debounced search to prevent spamming backend /api/invoices
  useEffect(() => {
    const timer = setTimeout(() => {
      if (searchInput !== filters.search) {
        dispatch(setFilters({ search: searchInput }));
        dispatch(setPage(1));
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput, filters.search, dispatch]);

  const loadInvoices = useCallback(() => {
    const params = {
      page: currentPage,
      limit: itemsPerPage,
    };
    if (filters.search && filters.search.trim()) {
      params.search = filters.search.trim();
    }
    if (filters.status && filters.status !== 'all') {
      params.status = filters.status;
    }
    dispatch(fetchInvoices(params));
  }, [dispatch, currentPage, itemsPerPage, filters.search, filters.status]);

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  const handleSelectInvoice = async (invoiceId) => {
    try {
      setDrawerLoading(true);
      const result = await dispatch(fetchInvoiceById(invoiceId)).unwrap();
      setSelectedInvoice(normalizeInvoice(result));
    } catch {
      showToast('error', 'Failed to load invoice details');
    } finally {
      setDrawerLoading(false);
    }
  };

  const handleRowDownload = async (inv, e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!inv || !inv.id) return;
    try {
      const res = await api.get(`/api/invoices/${inv.id}/pdf`, { responseType: 'blob' });
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `invoice-${inv.invoiceNumber || inv.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Failed to download invoice PDF:', err);
      showToast('error', 'Failed to generate invoice PDF');
    }
  };

  const handleRowPrint = async (inv, e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!inv || !inv.id) return;
    try {
      const res = await api.get(`/api/invoices/${inv.id}/pdf`, { responseType: 'blob' });
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const printWin = window.open(url, '_blank');
      if (!printWin) {
        showToast('error', 'Please allow popups to print invoices');
      }
    } catch (err) {
      console.error('Failed to open invoice PDF:', err);
      showToast('error', 'Failed to open invoice for printing');
    }
  };

  const normalizedInvoices = useMemo(() => {
    return (Array.isArray(rawInvoices) ? rawInvoices : []).map(normalizeInvoice);
  }, [rawInvoices]);

  const totalPages = Math.ceil(total / itemsPerPage) || 1;

  const columns = [
    {
      key: 'invoiceNumber',
      label: 'Invoice #',
      render: (val, row) => (
        <button
          type="button"
          onClick={() => handleSelectInvoice(row.id)}
          className="inline-flex items-center min-h-[44px] font-semibold text-primary hover:text-primary-hover hover:underline text-left cursor-pointer"
          title="View invoice details"
        >
          {val}
        </button>
      )
    },
    {
      key: 'customerName',
      label: 'Customer',
      render: (val) => <span className="text-text-primary font-medium">{val}</span>
    },
    {
      key: 'dateIssued',
      label: 'Date',
      render: (val) => <span className="text-text-secondary text-small">{val ? formatDateShort(val) : '-'}</span>
    },
    {
      key: 'status',
      label: 'Status',
      render: (val) => (
        <Badge variant={getStatusVariant(val)}>
          {val}
        </Badge>
      )
    },
    {
      key: 'paymentMethod',
      label: 'Payment Method',
      render: (val, row) => (
        row?.status?.toLowerCase() === 'paid' ? (
          <span className="capitalize text-small text-text-secondary">{val || 'cash'}</span>
        ) : (
          <span className="text-text-muted text-small">—</span>
        )
      )
    },
    {
      key: 'total',
      label: 'Total',
      render: (val) => <span className="font-bold text-primary">{formatCurrency(val || 0)}</span>
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, row) => (
        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {canManageSales && row?.status?.toLowerCase() === 'pending' && (
            <button
              onClick={(e) => handleOpenMarkPaidModal(row, e)}
              className="touch-target inline-flex items-center justify-center px-2 py-1 rounded-lg text-caption font-semibold bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
              title="Mark as Paid"
            >
              Mark as Paid
            </button>
          )}
          <button
            onClick={() => handleSelectInvoice(row.id)}
            className="touch-target inline-flex items-center justify-center p-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors"
            title="View Details"
          >
            <EyeIcon className="h-4 w-4" />
          </button>
          <button
            onClick={(e) => handleRowPrint(row, e)}
            className="touch-target inline-flex items-center justify-center p-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors"
            title="Print PDF"
          >
            <PrinterIcon className="h-4 w-4" />
          </button>
          <button
            onClick={(e) => handleRowDownload(row, e)}
            className="touch-target inline-flex items-center justify-center p-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors"
            title="Download PDF"
          >
            <ArrowDownTrayIcon className="h-4 w-4" />
          </button>
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Invoices"
        description="View, filter, print, and export retail sales invoices (ordered most recent first)."
        primaryAction={{
          label: 'Create Invoice',
          icon: DocumentTextIcon,
          onClick: () => setShowCreateModal(true)
        }}
        secondaryActions={
          <Button
            variant="outline"
            size="md"
            leftIcon={ArrowPathIcon}
            onClick={loadInvoices}
          >
            Refresh
          </Button>
        }
      />

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-danger/10 border border-danger/30 text-danger text-small">
          {typeof error === 'string' ? error : (error?.error || error?.message || 'Failed to load invoices')}
        </div>
      )}

      {/* Filter and Search Bar */}
      <Card variant="default" className="p-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="flex-1">
            <Input
              type="search"
              placeholder="Search by invoice number..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              leftIcon={MagnifyingGlassIcon}
            />
            <p className="text-caption text-text-muted mt-1">
              Note: Search filters by invoice number on the server.
            </p>
          </div>
          <div className="sm:w-48">
            <select
              value={filters.status || 'all'}
              onChange={(e) => {
                dispatch(setFilters({ status: e.target.value }));
                dispatch(setPage(1));
              }}
              className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
            >
              <option value="all">All Statuses</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="canceled">Canceled</option>
            </select>
          </div>
        </div>
      </Card>

      {/* Table with Server-Side Pagination */}
      <Table
        columns={columns}
        data={normalizedInvoices}
        loading={loading}
        emptyTitle="No Invoices Found"
        emptyDescription="Once sales are completed, formal invoices will appear here."
        selectedRows={selectedInvoice ? [selectedInvoice.id] : []}
        onSelectRow={(id) => handleSelectInvoice(id)}
        pagination={{
          currentPage,
          totalPages,
          totalItems: total,
          pageSize: itemsPerPage,
          onPageChange: (p) => dispatch(setPage(p))
        }}
      />

      {/* Invoice Detail Drawer */}
      <InvoiceDetailDrawer
        invoice={selectedInvoice}
        isOpen={Boolean(selectedInvoice)}
        onClose={() => setSelectedInvoice(null)}
        onDownload={handleRowDownload}
        onPrint={handleRowPrint}
        onMarkPaid={(inv) => handleOpenMarkPaidModal(inv)}
        canManageSales={canManageSales}
      />

      {/* Create Modal */}
      <InvoiceCreateModal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        onCreated={loadInvoices}
      />

      {/* Mark as Paid Confirm Modal */}
      {markPaidInvoice && (
        <Modal
          isOpen={Boolean(markPaidInvoice)}
          onClose={() => {
            if (!markPaidLoading) setMarkPaidInvoice(null);
          }}
          title="Mark Invoice as Paid"
          description={`Record payment for invoice #${markPaidInvoice.invoiceNumber} (${formatCurrency(markPaidInvoice.total)}).`}
        >
          <form onSubmit={handleConfirmMarkPaid} className="space-y-4">
            <div>
              <label className="block text-caption font-semibold text-text-muted uppercase tracking-wider mb-1">
                Payment Method
              </label>
              <select
                value={markPaidPaymentMethod}
                onChange={(e) => setMarkPaidPaymentMethod(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border-default text-text-primary text-body focus:ring-2 focus:ring-primary/30"
              >
                <option value="cash">Cash</option>
                <option value="mobile">Mobile Money</option>
                <option value="card">Card</option>
                <option value="check">Check</option>
              </select>
            </div>
            <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => setMarkPaidInvoice(null)}
                disabled={markPaidLoading}
                className="w-full sm:w-auto min-h-[44px]"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={markPaidLoading}
                className="w-full sm:w-auto min-h-[44px]"
              >
                Confirm Payment
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
