import React, { useState, useEffect } from 'react';
import { useSelector } from 'react-redux';
import { subDays, startOfDay, endOfDay } from 'date-fns';
import { Menu } from '@headlessui/react';
import { ChevronLeftIcon, ChevronRightIcon, CalendarIcon, FunnelIcon, EyeIcon, ArrowDownTrayIcon, ArrowPathIcon } from '@heroicons/react/24/outline';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer } from 'recharts';
import { cashierAPI } from '../services/cashierAPI';
import useCurrency from '../hooks/useCurrency';
import api from '../services/api';
import SaleDetailModal from '../components/SaleDetailModal';
import { formatCurrency, formatDateTime } from '../utils/formatters';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';

const SaleDetails = ({ sale, onClose }) => {
  return (
    <div className="flex flex-col space-y-4">
      <div className="flex justify-between items-center">
        <span className="font-bold">Invoice #{sale.invoiceNumber}</span>
        <span className={`px-2 py-1 rounded-full text-sm font-medium ${sale.status === 'COMPLETED' ? 'bg-green-100 text-green-800' : 'bg-yellow-100 text-yellow-800'
          }`}>
          {sale.status}
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200">
          <thead>
            <tr>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-500">Product</th>
              <th className="px-4 py-2 text-right text-sm font-medium text-gray-500">Quantity</th>
              <th className="px-4 py-2 text-right text-sm font-medium text-gray-500">Price</th>
              <th className="px-4 py-2 text-right text-sm font-medium text-gray-500">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {(sale.products || []).map((product) => (
              <tr key={product.id}>
                <td className="px-4 py-2 whitespace-nowrap">{product.name}</td>
                <td className="px-4 py-2 text-right">{product.quantity}</td>
                <td className="px-4 py-2 text-right">${product.priceAtSale}</td>
                <td className="px-4 py-2 text-right">${product.quantity * product.priceAtSale}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="border-t border-gray-200 pt-4">
        <div className="flex justify-between">
          <span>Subtotal:</span>
          <span>${sale.subtotal}</span>
        </div>
        {sale.discount > 0 && (
          <div className="flex justify-between">
            <span>Discount:</span>
            <span className="text-green-500">-${sale.discount}</span>
          </div>
        )}
        <div className="flex justify-between font-bold mt-2">
          <span>Total:</span>
          <span>${sale.totalAmount}</span>
        </div>
      </div>
    </div>
  );
};

const SalesStats = ({ startDate, endDate, sales }) => {
  const totalSales = sales.reduce((sum, sale) => sum + sale.totalAmount, 0);
  const avgTicket = totalSales / (sales.length || 1);
  const prevPeriodSales = sales
    .filter(sale => new Date(sale.createdAt) < startDate)
    .reduce((sum, sale) => sum + sale.totalAmount, 0);

  const salesGrowth = prevPeriodSales ? ((totalSales - prevPeriodSales) / prevPeriodSales) * 100 : 0;

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 w-full mb-8">
      <div className="p-4 bg-surface shadow-floating rounded-xl border border-border-default transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5">
        <div className="text-sm text-text-secondary">Total Sales</div>
        <div className="text-2xl font-semibold mt-1 text-text-primary">{formatCurrency(totalSales)}</div>
        <div className="text-sm mt-2 flex items-center">
          <span className={`mr-1 font-medium ${salesGrowth >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
            {salesGrowth >= 0 ? '↑' : '↓'}
          </span>
          <span className={salesGrowth >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
            {Math.abs(salesGrowth).toFixed(1)}%
          </span>
        </div>
      </div>

      <div className="p-4 bg-surface shadow-floating rounded-xl border border-border-default transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5">
        <div className="text-sm text-text-secondary">Average Ticket</div>
        <div className="text-2xl font-semibold mt-1 text-text-primary">{formatCurrency(avgTicket)}</div>
        <div className="text-sm text-text-muted mt-2">Per transaction</div>
      </div>

      <div className="p-4 bg-surface shadow-floating rounded-xl border border-border-default transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5">
        <div className="text-sm text-text-secondary">Total Transactions</div>
        <div className="text-2xl font-semibold mt-1 text-text-primary">{sales.length}</div>
        <div className="text-sm text-text-muted mt-2">For selected period</div>
      </div>
    </div>
  );
};

const MySales = () => {
  const { format: formatCurrency } = useCurrency();
  const { user, shop } = useSelector((state) => state.auth);
  const [sales, setSales] = useState([]);
  const [loading, setLoading] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [dateRange, setDateRange] = useState([
    startOfDay(subDays(new Date(), 7)),
    endOfDay(new Date())
  ]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [sortField, setSortField] = useState('createdAt');
  const [sortOrder, setSortOrder] = useState('desc');
  const [selectedSale, setSelectedSale] = useState(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const onDrawerOpen = () => setIsDrawerOpen(true);
  const onDrawerClose = () => setIsDrawerOpen(false);

  const isAdmin = user?.role === 'admin' || user?.role === 'manager' || user?.role === 'org_admin';

  const handleSaleClick = (sale) => {
    // Get the original sale data from the API response before normalization
    // We need to fetch the sale with full details to show items
    const originalSale = null; // Will need to be fetched separately or stored
    setSelectedSale(sale);
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setSelectedSale(null);
  };

  const handlePrintReceipt = (sale) => {
    // TODO: Implement print functionality
    console.log('Print receipt for sale:', sale.id);
    // window.print() or generate PDF
  };

  const fetchSales = async (page, showLoading = true) => {
    try {
      if (showLoading) {
        setLoading(true);
      }

      let response;

      // If admin, fetch all sales from the shop, otherwise fetch user's sales
      if (isAdmin) {
        response = await api.get('/api/sales/admin/all', {
          params: { page, limit: 10 }
        });
      } else {
        response = await cashierAPI.getMySales(page);
      }

      const data = response.data || response; // support either axios response or direct data
      const rows = Array.isArray(data.sales) ? data.sales : [];

      // Keep original sale data for modal, add normalized fields for display
      const normalized = rows.map((s) => {
        const customer = s.customer || s.Customer || null;
        // Support products, SaleItems, and items arrays robustly
        const rawProducts = (Array.isArray(s.products) && s.products.length > 0)
          ? s.products
          : (Array.isArray(s.SaleItems) && s.SaleItems.length > 0
            ? s.SaleItems.map((si) => ({
                id: si.Product?.id ?? si.productId ?? si.id,
                name: si.Product?.name ?? si.name ?? 'Unknown',
                quantity: Number(si.quantity) || 0,
                priceAtSale: parseFloat(si.price ?? si.unitPrice ?? si.priceAtSale ?? 0),
                Product: si.Product
              }))
            : (Array.isArray(s.items) ? s.items : []));

        const employeeName = s.employee
          || (s.Employee ? `${s.Employee.firstName || ''} ${s.Employee.lastName || ''}`.trim() : null)
          || s.User?.name
          || null;

        return {
          ...s, // Keep all original fields for modal
          // Normalized fields for display in table
          customer,
          products: rawProducts,
          totalAmount: parseFloat(s.totalAmount ?? s.total ?? 0),
          subtotal: parseFloat(s.subtotal ?? 0),
          discount: parseFloat(s.discount ?? 0),
          paymentMethod: (s.paymentMethod || 'CASH').toUpperCase(),
          status: (s.status || 'COMPLETED').toUpperCase(),
          employee: employeeName
        };
      });

      const pages = Math.max(1, Number(data.totalPages) || 1);
      const current = Math.min(Math.max(1, Number(data.currentPage) || Number(page) || 1), pages);

      setSales(normalized);
      setTotalPages(pages);
      setCurrentPage(current);
    } catch (error) {
      console.error('Error fetching sales:', error);
      // Graceful fallback on error
      setSales([]);
      setTotalPages(1);
      setCurrentPage(1);
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    fetchSales(currentPage, false);
  };

  useEffect(() => {
    fetchSales(currentPage);
  }, [currentPage, isAdmin, user?.shopId]);

  const handlePageChange = (newPage) => {
    if (newPage > 0 && newPage <= totalPages) {
      setCurrentPage(newPage);
    }
  };

  return (
    <div className="p-4 space-y-6 bg-surface min-h-screen text-text-primary">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="text-2xl font-bold text-primary tracking-tight">
          {isAdmin ? 'All Sales' : 'My Sales History'}
        </h1>
        <div className="flex w-full items-center gap-2 sm:w-auto sm:gap-3">
          <button
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="inline-flex min-h-11 flex-1 items-center justify-center px-3 py-2 border border-border-default rounded-lg shadow-sm bg-surface text-sm font-medium text-text-primary hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 sm:flex-none sm:px-4"
          >
            <ArrowPathIcon className={`h-4 w-4 mr-2 ${isRefreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <div className="inline-flex shrink-0 rounded-lg shadow-sm">
            <button
              onClick={() => handlePageChange(currentPage - 1)}
              disabled={currentPage === 1}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-3 py-2 rounded-l-lg border border-border-default bg-surface text-sm font-medium text-text-secondary hover:bg-surface-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeftIcon className="h-4 w-4" />
            </button>
            <button
              onClick={() => handlePageChange(currentPage + 1)}
              disabled={currentPage === totalPages}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-3 py-2 rounded-r-lg border border-l-0 border-border-default bg-surface text-sm font-medium text-text-secondary hover:bg-surface-2 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronRightIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      <div className="bg-surface rounded-xl border border-border-default shadow-floating overflow-hidden">
        <div className="overflow-x-auto">
          {!loading && sales.length === 0 ? (
            <div className="p-12 text-center text-text-muted">
              <div className="mx-auto h-12 w-12 text-text-muted mb-4">
                <ArrowDownTrayIcon className="h-12 w-12" />
              </div>
              <h3 className="text-lg font-medium text-text-primary mb-1">No sales found</h3>
              <p className="text-sm">{isAdmin ? 'Sales from all cashiers will appear here.' : 'Your completed sales will appear here.'}</p>
            </div>
          ) : (
            <table className="min-w-[900px] divide-y divide-border-default">
              <thead className="bg-surface-2/80 backdrop-blur-sm sticky top-0 z-10">
                <tr>
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Date</th>
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Invoice #</th>
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Customer</th>
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Items</th>
                  <th className="px-4 py-3.5 text-right text-xs font-semibold text-text-secondary uppercase tracking-wider">Total</th>
                  {isAdmin && <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Cashier</th>}
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Payment</th>
                  <th className="px-4 py-3.5 text-left text-xs font-semibold text-text-secondary uppercase tracking-wider">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-default bg-transparent">
                {loading ? (
                  [...Array(5)].map((_, i) => (
                    <tr key={i}>
                      {[...Array(isAdmin ? 8 : 7)].map((_, j) => (
                        <td key={j} className="px-4 py-4 whitespace-nowrap">
                          <div className="h-4 bg-surface-2 rounded animate-pulse"></div>
                        </td>
                      ))}
                    </tr>
                  ))
                ) : (
                  sales.map((sale) => (
                    <tr
                      key={sale.id}
                      onClick={() => handleSaleClick(sale)}
                      className="cursor-pointer hover:bg-surface-2/60 transition-colors duration-150 group"
                    >
                      <td className="px-4 py-4 whitespace-nowrap text-sm text-text-secondary">
                        {formatDateTime(sale.createdAt)}
                      </td>
                      <td className="px-4 py-4 whitespace-nowrap text-sm font-medium text-text-primary group-hover:text-primary transition-colors">
                        {sale.invoiceNumber}
                      </td>
                      <td className="px-4 py-4 whitespace-nowrap text-sm text-text-secondary">
                        {sale.Customer?.name || sale.customer?.name || sale.customerName || WALK_IN_CUSTOMER_NAME}
                      </td>
                      <td className="px-4 py-4 whitespace-nowrap text-sm text-text-muted">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-surface-2 text-text-secondary border border-border-default">
                          {(() => {
                            const count = Array.isArray(sale.products) ? sale.products.length : (Array.isArray(sale.SaleItems) ? sale.SaleItems.length : 0);
                            return `${count} ${count === 1 ? 'item' : 'items'}`;
                          })()}
                        </span>
                      </td>
                      <td className="px-4 py-4 whitespace-nowrap text-sm font-medium text-text-primary text-right">
                        {formatCurrency(Number(sale.totalAmount) || 0)}
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-4 whitespace-nowrap text-sm text-text-secondary">
                          {sale.employee || 'Unknown'}
                        </td>
                      )}
                      <td className="px-4 py-4 whitespace-nowrap">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${(sale.paymentMethod || '').toUpperCase() === 'CASH'
                          ? 'bg-emerald-500/10 text-emerald-400 ring-emerald-500/20'
                          : 'bg-blue-500/10 text-blue-400 ring-blue-500/20'
                          }`}>
                          {(sale.paymentMethod || 'CASH')}
                        </span>
                      </td>
                      <td className="px-4 py-4 whitespace-nowrap">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${(sale.status || '').toUpperCase() === 'COMPLETED'
                          ? 'bg-emerald-500/10 text-emerald-400 ring-emerald-500/20'
                          : (sale.status || '').toUpperCase() === 'PENDING'
                            ? 'bg-amber-500/10 text-amber-500 ring-amber-500/20'
                            : 'bg-red-900/20 text-red-400 ring-red-500/20'
                          }`}>
                          {(sale.status || 'COMPLETED')}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Sale Detail Modal */}
      <SaleDetailModal
        sale={selectedSale}
        isOpen={isModalOpen}
        onClose={handleCloseModal}
        shopName={shop?.name || 'My Shop'}
        shop={shop || {}}
      />
    </div>
  );
};

export default MySales;