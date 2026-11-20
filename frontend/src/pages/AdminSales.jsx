import { useState, useEffect, useMemo, useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  PlusIcon,
  EyeIcon,
  PrinterIcon,
  FunnelIcon,
  CalendarIcon,
  UserIcon,
  ArrowPathIcon,
  ArrowDownTrayIcon,
  MagnifyingGlassIcon,
  BanknotesIcon,
  ShoppingBagIcon,
  CreditCardIcon,
  DevicePhoneMobileIcon,
  XMarkIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationCircleIcon
} from '@heroicons/react/24/outline';
import { format, subDays, startOfMonth } from 'date-fns';
import { fetchAdminSales, fetchSalesStatistics } from '../store/slices/salesSlice';
import { fetchProducts } from '../store/slices/productsSlice';
import { fetchCustomers } from '../store/slices/customersSlice';
import { employeesAPI, salesAPI } from '../services/api';
import POSModal from '../components/POSModal';
import SaleDetailModal from '../components/SaleDetailModal';
import { printStoredSale } from '../printing';
import useReceiptSettings from '../hooks/useReceiptSettings';
import { useToast } from '../components/Toast';
import { useCurrency } from '../hooks/useCurrency';
import { formatDateTime } from '../utils/formatters';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';
import Badge from '../components/ui/Badge';

export default function AdminSales() {
  const dispatch = useDispatch();
  const { sales, loading, pagination, statistics } = useSelector((state) => state.sales);
  const { products } = useSelector((state) => state.products);
  const { customers } = useSelector((state) => state.customers);
  const { user } = useSelector((state) => state.auth);
  const activeShop = useSelector((state) => state.shop?.shop || state.auth?.shop || state.auth?.user?.shop);

  const { format: formatCurrency } = useCurrency();
  const receiptSettings = useReceiptSettings();
  const { showToast } = useToast();

  const [currentPage, setCurrentPage] = useState(1);
  const [showPOSModal, setShowPOSModal] = useState(false);
  const [selectedSale, setSelectedSale] = useState(null);
  const [showFilters, setShowFilters] = useState(false);
  const [employees, setEmployees] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [activeDatePreset, setActiveDatePreset] = useState('');

  const [filters, setFilters] = useState({
    startDate: '',
    endDate: '',
    cashierId: '',
    paymentStatus: '',
    paymentMethod: '',
    sortBy: 'createdAt',
    sortOrder: 'DESC'
  });

  // Debounce search query to prevent excessive backend queries
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery.trim());
    }, 350);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  // Reset to first page when search changes
  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedSearchQuery]);

  useEffect(() => {
    fetchEmployees();
    dispatch(fetchProducts());
    dispatch(fetchCustomers());
  }, [dispatch]);

  const loadData = useCallback(() => {
    const queryParams = {
      startDate: filters.startDate || undefined,
      endDate: filters.endDate || undefined,
      cashierId: filters.cashierId || undefined,
      paymentStatus: filters.paymentStatus || undefined,
      paymentMethod: filters.paymentMethod || undefined,
      search: debouncedSearchQuery || undefined
    };
    dispatch(fetchAdminSales({
      page: currentPage,
      limit: 10,
      ...queryParams
    }));
    dispatch(fetchSalesStatistics({ ...queryParams, includePaymentBreakdown: true }));
  }, [dispatch, currentPage, filters, debouncedSearchQuery]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      const queryParams = {
        startDate: filters.startDate || undefined,
        endDate: filters.endDate || undefined,
        cashierId: filters.cashierId || undefined,
        paymentStatus: filters.paymentStatus || undefined,
        paymentMethod: filters.paymentMethod || undefined,
        search: debouncedSearchQuery || undefined
      };
      await Promise.all([
        dispatch(fetchAdminSales({
          page: currentPage,
          limit: 10,
          ...queryParams
        })).unwrap(),
        dispatch(fetchSalesStatistics({ ...queryParams, includePaymentBreakdown: true })).unwrap()
      ]);
      showToast?.('Sales orders refreshed', 'success');
    } catch {
      // silent or handled by slice
    } finally {
      setIsRefreshing(false);
    }
  };

  const fetchEmployees = async () => {
    try {
      const response = await employeesAPI.getAll();
      if (response.data && Array.isArray(response.data)) {
        setEmployees(response.data);
      } else if (response.data && Array.isArray(response.data.employees)) {
        setEmployees(response.data.employees);
      } else if (response.data && Array.isArray(response.data.rows)) {
        setEmployees(response.data.rows);
      } else {
        setEmployees([]);
      }
    } catch {
      setEmployees([]);
    }
  };

  const formatDate = (dateString) => {
    if (!dateString) return '-';
    try {
      return formatDateTime(dateString);
    } catch {
      return new Date(dateString).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    }
  };

  const getPaymentStatusColor = (status) => {
    switch ((status || '').toLowerCase()) {
      case 'completed':
      case 'paid':
        return 'bg-green-100 text-green-800 dark:bg-emerald-500/10 dark:text-emerald-400';
      case 'pending':
        return 'bg-yellow-100 text-yellow-800 dark:bg-amber-500/10 dark:text-amber-300';
      case 'refunded':
      case 'failed':
      case 'cancelled':
        return 'bg-red-100 text-red-800 dark:bg-red-500/10 dark:text-red-400';
      case 'partial_refund':
      case 'partially_refunded':
        return 'bg-amber-100 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300';
      default:
        return 'bg-gray-100 text-gray-800 dark:bg-surface-2 dark:text-text-secondary';
    }
  };

  const getPaymentBadgeVariant = (status) => {
    switch ((status || '').toLowerCase()) {
      case 'completed':
      case 'paid':
        return 'success';
      case 'pending':
        return 'warning';
      case 'refunded':
      case 'failed':
      case 'cancelled':
        return 'danger';
      case 'partial_refund':
      case 'partially_refunded':
        return 'warning';
      default:
        return 'neutral';
    }
  };

  const handleFilterChange = (key, value) => {
    setFilters(prev => ({
      ...prev,
      [key]: value
    }));
    if (key === 'startDate' || key === 'endDate') {
      setActiveDatePreset('');
    }
    setCurrentPage(1);
  };

  const clearFilters = () => {
    setFilters({
      startDate: '',
      endDate: '',
      cashierId: '',
      paymentStatus: '',
      paymentMethod: '',
      sortBy: 'createdAt',
      sortOrder: 'DESC'
    });
    setActiveDatePreset('');
    setSearchQuery('');
    setCurrentPage(1);
  };

  const applyDatePreset = (preset) => {
    const today = new Date();
    let start = '';
    let end = '';

    if (preset === 'today') {
      start = format(today, 'yyyy-MM-dd');
      end = format(today, 'yyyy-MM-dd');
    } else if (preset === 'yesterday') {
      const yesterday = subDays(today, 1);
      start = format(yesterday, 'yyyy-MM-dd');
      end = format(yesterday, 'yyyy-MM-dd');
    } else if (preset === '7days') {
      start = format(subDays(today, 7), 'yyyy-MM-dd');
      end = format(today, 'yyyy-MM-dd');
    } else if (preset === 'month') {
      start = format(startOfMonth(today), 'yyyy-MM-dd');
      end = format(today, 'yyyy-MM-dd');
    }

    setActiveDatePreset(preset);
    setFilters(prev => ({
      ...prev,
      startDate: start,
      endDate: end
    }));
    setCurrentPage(1);
  };

  const getCashierName = (sale) => {
    if (sale?.Employee) {
      return `${sale.Employee.firstName || ''} ${sale.Employee.lastName || ''}`.trim() || 'Employee';
    }
    if (sale?.User) {
      return sale.User.name || sale.User.email || 'Admin User';
    }
    return sale?.cashierName || sale?.employee || 'Store Cashier';
  };

  const getCashierInitials = (sale) => {
    if (sale?.Employee?.firstName) {
      return `${sale.Employee.firstName[0]}${sale.Employee.lastName?.[0] || ''}`.toUpperCase();
    }
    if (sale?.User?.name) {
      return sale.User.name.slice(0, 2).toUpperCase();
    }
    return 'SC';
  };

  // Retrieved rows (already filtered server-side)
  const displaySales = useMemo(() => {
    return Array.isArray(sales) ? sales : [];
  }, [sales]);

  // Aggregate executive metrics
  const totalRevenue = useMemo(() => {
    if (typeof statistics?.totalRevenue === 'number' && statistics.totalRevenue > 0) {
      return statistics.totalRevenue;
    }
    const rawSales = Array.isArray(sales) ? sales : [];
    return rawSales.reduce((sum, s) => sum + parseFloat(s?.total || s?.totalAmount || 0), 0);
  }, [statistics, sales]);

  const totalOrdersCount = useMemo(() => {
    if (typeof statistics?.totalOrders === 'number') {
      return statistics.totalOrders;
    }
    if (typeof pagination?.total === 'number' && pagination.total > 0) {
      return pagination.total;
    }
    if (typeof statistics?.totalSales === 'number' && statistics.totalSales > 0) {
      return statistics.totalSales;
    }
    return Array.isArray(sales) ? sales.length : 0;
  }, [statistics, pagination, sales]);

  const realizedOrdersCount = useMemo(() => {
    if (typeof statistics?.totalSales === 'number') {
      return statistics.totalSales;
    }
    return totalOrdersCount;
  }, [statistics, totalOrdersCount]);

  const avgTicket = useMemo(() => {
    if (typeof statistics?.averageTicket === 'number' && statistics.averageTicket > 0) {
      return statistics.averageTicket;
    }
    return realizedOrdersCount > 0 ? totalRevenue / realizedOrdersCount : 0;
  }, [statistics, totalRevenue, realizedOrdersCount]);

  const paymentBreakdown = useMemo(() => {
    if (statistics?.paymentBreakdown) {
      return statistics.paymentBreakdown;
    }
    const counts = { cash: 0, mobile: 0, card: 0, completed: 0, pending: 0, refunded: 0 };
    const rawSales = Array.isArray(sales) ? sales : [];
    rawSales.forEach((s) => {
      const method = (s?.paymentMethod || '').toUpperCase();
      const status = (s?.paymentStatus || s?.status || s?.saleStatus || '').toUpperCase();
      if (method.includes('CASH')) counts.cash += 1;
      else if (method.includes('CARD')) counts.card += 1;
      else counts.mobile += 1;

      if (status === 'COMPLETED' || status === 'PAID') counts.completed += 1;
      else if (status === 'PENDING') counts.pending += 1;
      else if (status.includes('REFUND')) counts.refunded += 1;
    });
    return counts;
  }, [statistics, sales]);

  const handlePrintReceipt = (sale, e) => {
    e?.stopPropagation?.();
    if (!sale) return;
    printStoredSale(sale, {
      business: activeShop || user?.shop || {},
      receiptSettings,
      showToast,
      formatMoney: formatCurrency,
    });
  };

  const handleExportCSV = async () => {
    try {
      setIsExporting(true);
      showToast?.('Preparing full sales export...', 'info');

      // Fetch all matching records across all pages from server
      const response = await salesAPI.getAllForAdmin({
        page: 1,
        limit: 5000,
        search: debouncedSearchQuery || undefined,
        ...filters
      });

      const data = response?.data;
      const exportList = Array.isArray(data)
        ? data
        : Array.isArray(data?.sales)
          ? data.sales
          : Array.isArray(data?.rows)
            ? data.rows
            : displaySales;

      if (!exportList || exportList.length === 0) {
        showToast?.('No sales data available to export', 'info');
        return;
      }

      const headers = ['Invoice', 'Customer', 'Cashier', 'SKU Count', 'Units Sold', 'Total', 'Payment Status', 'Payment Method', 'Date'];
      const rows = exportList.map((sale) => [
        `"${sale?.invoiceNumber || ''}"`,
        `"${(sale?.Customer?.name || sale?.customer?.name || sale?.customerName || WALK_IN_CUSTOMER_NAME).replace(/"/g, '""')}"`,
        `"${getCashierName(sale).replace(/"/g, '""')}"`,
        sale?.SaleItems ? sale.SaleItems.length : sale?.products ? sale.products.length : 0,
        sale?.totalUnits != null
          ? sale.totalUnits
          : sale?.SaleItems
            ? sale.SaleItems.reduce((acc, i) => acc + (parseFloat(i.quantity) || 0), 0)
            : 0,
        parseFloat(sale?.total || sale?.totalAmount || 0).toFixed(2),
        `"${sale?.paymentStatus || sale?.saleStatus || 'COMPLETED'}"`,
        `"${sale?.paymentMethod || 'CASH'}"`,
        `"${sale?.createdAt ? new Date(sale.createdAt).toISOString() : ''}"`
      ]);

      const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
      const encodedUri = encodeURI(csvContent);
      const link = document.createElement('a');
      link.setAttribute('href', encodedUri);
      link.setAttribute('download', `sales-orders-${new Date().toISOString().slice(0, 10)}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      showToast?.(`Exported ${exportList.length} sales orders successfully`, 'success');
    } catch {
      showToast?.('Failed to export sales data', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const hasActiveFilters = Boolean(
    filters.startDate || filters.endDate || filters.cashierId || filters.paymentStatus || filters.paymentMethod || searchQuery
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:justify-between sm:items-center">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl sm:text-3xl font-bold text-text-primary tracking-tight">Sales Management</h1>
            <Badge variant="primary" size="sm">Admin</Badge>
          </div>
          <p className="text-body text-text-secondary mt-1">
            Real-time management, analytics, and receipt tracking for all store sales transactions
          </p>
        </div>

        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
          <button
            onClick={handleExportCSV}
            disabled={isExporting}
            className="min-h-11 w-full justify-center bg-surface text-text-primary border border-border-default px-4 py-2 rounded-xl hover:bg-surface-2 flex items-center gap-2 sm:w-auto font-medium transition-colors shadow-2xs disabled:opacity-50"
            title="Export CSV"
          >
            <ArrowDownTrayIcon className={`h-5 w-5 text-text-secondary ${isExporting ? 'animate-bounce' : ''}`} />
            {isExporting ? 'Exporting...' : 'Export'}
          </button>
          <button
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="min-h-11 w-full justify-center bg-surface text-text-primary border border-border-default px-4 py-2 rounded-xl hover:bg-surface-2 flex items-center gap-2 sm:w-auto font-medium transition-colors shadow-2xs disabled:opacity-50"
            title="Refresh sales orders"
          >
            <ArrowPathIcon className={`h-5 w-5 text-text-secondary ${isRefreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            onClick={() => setShowFilters(!showFilters)}
            className="min-h-11 w-full justify-center bg-surface-2 text-text-primary border border-border-default px-4 py-2 rounded-xl hover:bg-surface-3 flex items-center gap-2 sm:w-auto font-medium transition-colors shadow-2xs"
          >
            <FunnelIcon className="h-5 w-5 text-text-secondary" />
            Filters
            {hasActiveFilters && (
              <span className="w-2 h-2 rounded-full bg-primary inline-block ml-0.5" />
            )}
          </button>
        </div>
      </div>

      {/* Metric / KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1: Total Revenue */}
        <div className="p-5 bg-surface rounded-2xl border border-border-default shadow-floating hover:shadow-lg transition-all duration-200 hover:-translate-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-small font-semibold text-text-secondary">Total Revenue</span>
            <div className="p-2.5 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              <BanknotesIcon className="h-5 w-5" />
            </div>
          </div>
          <div className="mt-2.5">
            <div className="text-2xl sm:text-3xl font-bold text-text-primary tracking-tight">
              {formatCurrency(totalRevenue)}
            </div>
            <p className="mt-1 text-caption text-text-muted">
              Realized turnover across {realizedOrdersCount} completed orders
            </p>
          </div>
        </div>

        {/* Card 2: Total Orders */}
        <div className="p-5 bg-surface rounded-2xl border border-border-default shadow-floating hover:shadow-lg transition-all duration-200 hover:-translate-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-small font-semibold text-text-secondary">Total Orders</span>
            <div className="p-2.5 rounded-xl bg-sky-500/10 text-sky-600 dark:text-sky-400">
              <ShoppingBagIcon className="h-5 w-5" />
            </div>
          </div>
          <div className="mt-2.5">
            <div className="text-2xl sm:text-3xl font-bold text-text-primary tracking-tight">
              {totalOrdersCount.toLocaleString()}
            </div>
            <p className="mt-1 text-caption text-text-muted">
              Transactions recorded in store
            </p>
          </div>
        </div>

        {/* Card 3: Average Order Value */}
        <div className="p-5 bg-surface rounded-2xl border border-border-default shadow-floating hover:shadow-lg transition-all duration-200 hover:-translate-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-small font-semibold text-text-secondary">Average Ticket</span>
            <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <CreditCardIcon className="h-5 w-5" />
            </div>
          </div>
          <div className="mt-2.5">
            <div className="text-2xl sm:text-3xl font-bold text-text-primary tracking-tight">
              {formatCurrency(avgTicket)}
            </div>
            <p className="mt-1 text-caption text-text-muted">
              Average spend per customer order
            </p>
          </div>
        </div>

        {/* Card 4: Payment Split */}
        <div className="p-5 bg-surface rounded-2xl border border-border-default shadow-floating hover:shadow-lg transition-all duration-200 hover:-translate-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-small font-semibold text-text-secondary">Payment Methods</span>
            <div className="p-2.5 rounded-xl bg-purple-500/10 text-purple-600 dark:text-purple-400">
              <DevicePhoneMobileIcon className="h-5 w-5" />
            </div>
          </div>
          <div className="mt-3 flex items-center gap-1.5 flex-wrap">
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
              Cash: {paymentBreakdown.cash}
            </span>
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-semibold bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20">
              Mobile: {paymentBreakdown.mobile}
            </span>
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-semibold bg-purple-500/10 text-purple-600 dark:text-purple-400 border border-purple-500/20">
              Card: {paymentBreakdown.card}
            </span>
          </div>
          <p className="mt-1.5 text-caption text-text-muted">
            {paymentBreakdown.completed} completed · {paymentBreakdown.pending} pending{paymentBreakdown.refunded > 0 ? ` · ${paymentBreakdown.refunded} refunded` : ''}
          </p>
        </div>
      </div>

      {/* Quick Search & Filter Status Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-surface p-3.5 rounded-2xl border border-border-default shadow-floating">
        {/* Status Pills */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          {[
            { id: '', label: 'All Orders' },
            { id: 'PAID', label: 'Paid / Completed' },
            { id: 'PENDING', label: 'Pending' },
            { id: 'REFUNDED', label: 'Refunded' },
            { id: 'FAILED', label: 'Failed' },
          ].map((tab) => {
            const active = (filters.paymentStatus || '') === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => handleFilterChange('paymentStatus', tab.id)}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-xl transition-all whitespace-nowrap ${
                  active
                    ? 'bg-primary text-white shadow-xs'
                    : 'text-text-secondary hover:text-text-primary hover:bg-surface-2'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Live Search Input */}
        <div className="relative flex-1 sm:max-w-xs">
          <MagnifyingGlassIcon className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search invoice, customer, cashier..."
            className="w-full pl-9 pr-8 py-1.5 rounded-xl border border-border-default bg-surface text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
              title="Clear search"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Active Scope / Date Range Context Pill */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-text-muted">
        <div className="flex items-center gap-2">
          <CalendarIcon className="h-4 w-4 text-text-muted shrink-0" />
          <span>
            {filters.startDate && filters.endDate
              ? `Date scope: ${filters.startDate} to ${filters.endDate}`
              : filters.startDate
                ? `Date scope: from ${filters.startDate}`
                : filters.endDate
                  ? `Date scope: through ${filters.endDate}`
                  : 'Date scope: All Recorded Orders'}
          </span>
          {activeDatePreset && (
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-surface-2 text-text-secondary border border-border-default capitalize">
              {activeDatePreset}
            </span>
          )}
        </div>
        {pagination?.total > 0 && (
          <span>
            Showing {(currentPage - 1) * 10 + 1}–{Math.min(currentPage * 10, pagination.total)} of {pagination.total} records
          </span>
        )}
      </div>

      {/* Filters */}
      {showFilters && (
        <div className="bg-surface rounded-2xl border border-border-default shadow-floating p-4 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-default pb-3">
            <span className="text-small font-bold text-text-primary">Advanced Filters</span>
            {/* Quick Date Presets */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-caption text-text-muted mr-1">Presets:</span>
              {[
                { id: 'today', label: 'Today' },
                { id: 'yesterday', label: 'Yesterday' },
                { id: '7days', label: 'Last 7 Days' },
                { id: 'month', label: 'This Month' }
              ].map((p) => (
                <button
                  key={p.id}
                  onClick={() => applyDatePreset(p.id)}
                  className={`px-2.5 py-1 rounded-lg text-caption font-medium border transition-colors ${
                    activeDatePreset === p.id
                      ? 'bg-primary/10 text-primary border-primary/30'
                      : 'bg-surface-2 text-text-secondary border-border-default hover:text-text-primary'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1">
                Start Date
              </label>
              <input
                type="date"
                value={filters.startDate}
                onChange={(e) => handleFilterChange('startDate', e.target.value)}
                className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1">
                End Date
              </label>
              <input
                type="date"
                value={filters.endDate}
                onChange={(e) => handleFilterChange('endDate', e.target.value)}
                className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1">
                Cashier
              </label>
              <select
                value={filters.cashierId}
                onChange={(e) => handleFilterChange('cashierId', e.target.value)}
                className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="">All Cashiers</option>
                {employees.map((cashier) => (
                  <option key={cashier.id} value={cashier.id}>
                    {cashier.firstName} {cashier.lastName}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1">
                Payment Status
              </label>
              <select
                value={filters.paymentStatus}
                onChange={(e) => handleFilterChange('paymentStatus', e.target.value)}
                className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="">All Statuses</option>
                <option value="PAID">Paid / Completed</option>
                <option value="PENDING">Pending</option>
                <option value="REFUNDED">Refunded / Returned</option>
                <option value="FAILED">Failed / Cancelled</option>
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-1">
                Payment Method
              </label>
              <select
                value={filters.paymentMethod}
                onChange={(e) => handleFilterChange('paymentMethod', e.target.value)}
                className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="">All Methods</option>
                <option value="CASH">Cash</option>
                <option value="CARD">Card</option>
                <option value="MOBILE">Mobile Money / M-Pesa</option>
              </select>
            </div>
          </div>

          <div className="flex justify-end pt-2">
            <button
              onClick={clearFilters}
              className="text-sm font-medium text-text-secondary hover:text-text-primary transition-colors underline-offset-4 hover:underline"
            >
              Clear All Filters
            </button>
          </div>
        </div>
      )}

      {/* Sales Table */}
      <div className="bg-surface rounded-2xl border border-border-default shadow-floating overflow-hidden">
        {loading ? (
          <div className="p-8 text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto"></div>
            <p className="mt-2 text-text-secondary">Loading sales...</p>
          </div>
        ) : displaySales.length === 0 ? (
          <div className="p-12 text-center">
            <div className="mx-auto h-12 w-12 rounded-2xl bg-surface-2 flex items-center justify-center text-text-muted mb-3 border border-border-default">
              <ShoppingBagIcon className="h-6 w-6" />
            </div>
            <h3 className="text-base font-bold text-text-primary">No sales orders found</h3>
            <p className="text-sm text-text-secondary max-w-sm mx-auto mt-1">
              {hasActiveFilters
                ? 'No sales records match your current filters. Try resetting search or date parameters.'
                : 'No sales transactions have been recorded yet. Launch the POS terminal to create a new sale.'}
            </p>
            {hasActiveFilters ? (
              <button
                onClick={clearFilters}
                className="mt-4 inline-flex items-center px-4 py-2 rounded-xl text-sm font-semibold bg-surface-2 text-text-primary border border-border-default hover:bg-surface-3 transition-colors"
              >
                Reset Filters
              </button>
            ) : (
              <button
                onClick={() => setShowPOSModal(true)}
                className="mt-4 inline-flex items-center px-4 py-2 rounded-xl text-sm font-semibold bg-primary text-white hover:bg-primary-hover transition-colors gap-2"
              >
                <PlusIcon className="h-4 w-4" />
                New Sale
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-[1050px] divide-y divide-border-default">
              <thead className="bg-surface-2/60">
                <tr>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Invoice
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Customer
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Cashier
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Items
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Total
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Payment
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Date
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="bg-transparent divide-y divide-border-default">
                {displaySales.map((sale) => (
                  <tr
                    key={sale?.id}
                    onClick={() => setSelectedSale(sale)}
                    className="hover:bg-surface-2/60 transition-colors cursor-pointer group"
                  >
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm font-bold text-text-primary group-hover:text-primary transition-colors font-mono">
                        {sale?.invoiceNumber}
                      </div>
                      <div className="text-xs text-text-muted mt-0.5">
                        ID: #{String(sale?.id || '').slice(0, 8)}
                      </div>
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm font-semibold text-text-primary">
                        {sale?.Customer?.name || sale?.customer?.name || sale?.customerName || WALK_IN_CUSTOMER_NAME}
                      </div>
                      {sale?.Customer?.phone && (
                        <div className="text-xs text-text-muted mt-0.5">
                          {sale.Customer.phone}
                        </div>
                      )}
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <div className="h-7 w-7 rounded-full bg-primary/10 text-primary border border-primary/20 flex items-center justify-center text-caption font-bold shrink-0">
                          {getCashierInitials(sale)}
                        </div>
                        <span className="text-sm text-text-primary">
                          {getCashierName(sale)}
                        </span>
                      </div>
                    </td>

                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-semibold bg-surface-2 text-text-secondary border border-border-default shrink-0">
                          {sale?.SaleItems
                            ? `${sale.SaleItems.length} SKU${sale.SaleItems.length === 1 ? '' : 's'}`
                            : sale?.products
                              ? `${sale.products.length} SKU${sale.products.length === 1 ? '' : 's'}`
                              : '0 SKUs'}
                          <span className="text-text-muted mx-1">·</span>
                          {sale?.totalUnits != null
                            ? `${sale.totalUnits} pc${sale.totalUnits === 1 ? '' : 's'}`
                            : sale?.SaleItems
                              ? `${sale.SaleItems.reduce((acc, i) => acc + (Number(i.quantity) || 0), 0)} pcs`
                              : '0 pcs'}
                        </span>
                      </div>
                      <div className="text-xs text-text-muted mt-1 max-w-xs truncate" title={
                        sale?.SaleItems
                          ? (sale.SaleItems.map(item => `${item?.Product?.name || 'Item'} (x${item?.quantity || 1})`).filter(Boolean).join(', ') || 'No items')
                          : sale?.products
                            ? (sale.products.map(item => item?.name).filter(Boolean).join(', ') || 'No items')
                            : 'No items'
                      }>
                        {sale?.SaleItems
                          ? (sale.SaleItems.map(item => `${item?.Product?.name || 'Item'} (x${item?.quantity || 1})`).filter(Boolean).join(', ') || 'No items')
                          : sale?.products
                            ? (sale.products.map(item => item?.name).filter(Boolean).join(', ') || 'No items')
                            : 'No items'}
                      </div>
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap text-right">
                      <div className="text-sm font-bold text-text-primary">
                        {formatCurrency(sale?.total ?? sale?.totalAmount ?? 0)}
                      </div>
                      {sale?.discount > 0 && (
                        <div className="text-xs text-emerald-600 dark:text-emerald-400 mt-0.5">
                          Discount: -{formatCurrency(sale.discount)}
                        </div>
                      )}
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex flex-col items-start gap-1">
                        <Badge variant={getPaymentBadgeVariant(sale?.paymentStatus || sale?.status)}>
                          {sale?.paymentStatus || sale?.status || 'Completed'}
                        </Badge>
                        <span className="text-caption font-medium text-text-muted uppercase tracking-wider">
                          {sale?.paymentMethod || 'CASH'}
                        </span>
                      </div>
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap text-sm text-text-secondary">
                      {formatDate(sale?.createdAt)}
                    </td>

                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                      <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => setSelectedSale(sale)}
                          className="touch-target inline-flex items-center justify-center p-2 rounded-xl text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors border border-transparent hover:border-border-default"
                          title="View Details"
                        >
                          <EyeIcon className="h-4 w-4" />
                        </button>
                        <button
                          onClick={(e) => handlePrintReceipt(sale, e)}
                          className="touch-target inline-flex items-center justify-center p-2 rounded-xl text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors border border-transparent hover:border-border-default"
                          title="Print Receipt"
                        >
                          <PrinterIcon className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {pagination?.totalPages > 1 && (
          <div className="bg-surface px-3 py-3 flex flex-col gap-3 border-t border-border-default sm:px-6 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex-1 flex justify-between sm:hidden">
              <button
                onClick={() => setCurrentPage(currentPage - 1)}
                disabled={currentPage === 1}
                className="min-h-11 relative inline-flex items-center justify-center px-4 py-2 border border-border-default text-sm font-medium rounded-md text-text-secondary bg-surface hover:bg-surface-2 disabled:opacity-50"
              >
                Previous
              </button>
              <button
                onClick={() => setCurrentPage(currentPage + 1)}
                disabled={currentPage === pagination.totalPages}
                className="ml-3 min-h-11 relative inline-flex items-center justify-center px-4 py-2 border border-border-default text-sm font-medium rounded-md text-text-secondary bg-surface hover:bg-surface-2 disabled:opacity-50"
              >
                Next
              </button>
            </div>
            <div className="hidden sm:flex-1 sm:flex sm:items-center sm:justify-between">
              <div>
                <p className="text-sm text-text-secondary">
                  Showing page <span className="font-semibold text-text-primary">{currentPage}</span> of{' '}
                  <span className="font-semibold text-text-primary">{pagination.totalPages}</span>
                  {pagination?.total ? ` (${pagination.total} total orders)` : ''}
                </p>
              </div>
              <div>
                <nav className="relative z-0 inline-flex rounded-xl shadow-2xs -space-x-px border border-border-default overflow-hidden">
                  <button
                    onClick={() => setCurrentPage(currentPage - 1)}
                    disabled={currentPage === 1}
                    className="min-h-11 relative inline-flex items-center justify-center px-3.5 py-2 text-sm font-medium text-text-secondary bg-surface hover:bg-surface-2 disabled:opacity-50 transition-colors"
                  >
                    Prev
                  </button>
                  {Array.from({ length: pagination.totalPages }, (_, i) => i + 1).map((page) => (
                    <button
                      key={page}
                      onClick={() => setCurrentPage(page)}
                      className={`relative inline-flex min-h-11 items-center px-4 py-2 text-sm font-semibold transition-colors ${
                        page === currentPage
                          ? 'z-10 bg-primary text-white'
                          : 'bg-surface text-text-secondary hover:bg-surface-2'
                      }`}
                    >
                      {page}
                    </button>
                  ))}
                  <button
                    onClick={() => setCurrentPage(currentPage + 1)}
                    disabled={currentPage === pagination.totalPages}
                    className="min-h-11 relative inline-flex items-center justify-center px-3.5 py-2 text-sm font-medium text-text-secondary bg-surface hover:bg-surface-2 disabled:opacity-50 transition-colors"
                  >
                    Next
                  </button>
                </nav>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Sale Detail Modal */}
      <SaleDetailModal
        sale={selectedSale}
        isOpen={Boolean(selectedSale)}
        onClose={() => setSelectedSale(null)}
        shopName={activeShop?.name || user?.shop?.name || 'Zana POS'}
        shop={activeShop || user?.shop || {}}
      />

      {/* POS Modal */}
      {showPOSModal && (
        <POSModal
          products={products}
          customers={customers}
          onClose={() => setShowPOSModal(false)}
        />
      )}
    </div>
  );
}
