import { Fragment, useState, useEffect, useCallback, useMemo } from 'react';
import { useSelector } from 'react-redux';
import { Transition } from '@headlessui/react';
import { 
  XMarkIcon, 
  EnvelopeIcon, 
  PhoneIcon, 
  MapPinIcon, 
  CurrencyDollarIcon, 
  ClockIcon,
  ShoppingBagIcon,
  StarIcon,
  DocumentTextIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CreditCardIcon,
  BanknotesIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  ArrowPathIcon
} from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { useNavigate } from 'react-router-dom';
import api, { customersAPI } from '../services/api';
import { isCreditSaleOverdue } from '../utils/dateTime';
import SaleDetailModal from './SaleDetailModal';
import CustomerCreditRepaymentModal from './CustomerCreditRepaymentModal';
import CustomerCreditMpesaClaimModal from './CustomerCreditMpesaClaimModal';
import CustomerCreditStatementModal from './CustomerCreditStatementModal';
import CustomerWriteOffModal from './CustomerWriteOffModal';
import CustomerCreditInitModal from './CustomerCreditInitModal';
import { resolveBusinessIdentity } from '../utils/businessIdentity';
import { usePermissions } from '../hooks/usePermissions';
import Badge from './ui/Badge';

export default function CustomerDetailsCard({ customer, onClose, initialTab = 'overview' }) {
  const { format: formatCurrency } = useCurrency();
  const { hasPermission } = usePermissions();
  const canViewCredit = hasPermission('credit.view');
  const navigate = useNavigate();
  const authState = useSelector((state) => state.auth || {});
  const settingsState = useSelector((state) => state.settings || {});
  const activeShop = useSelector((state) => state.shop?.currentShop || state.shop?.shop || authState.shop);
  const businessIdentity = useMemo(
    () => resolveBusinessIdentity({ auth: { ...authState, shop: activeShop }, settings: settingsState }),
    [authState, activeShop, settingsState]
  );

  // Active view tab: 'overview' or 'credit'
  const [activeTab, setActiveTab] = useState(initialTab);

  // Profile data & Order History
  const [loading, setLoading] = useState(true);
  const [profileData, setProfileData] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedSale, setSelectedSale] = useState(null);
  const [fetchingSale, setFetchingSale] = useState(false);

  // Customer Credit Account state
  const [creditAccount, setCreditAccount] = useState(null);
  const [hasCreditAccount, setHasCreditAccount] = useState(false);
  const [loadingCredit, setLoadingCredit] = useState(false);
  const [creditError, setCreditError] = useState(null);
  const [showRepaymentModal, setShowRepaymentModal] = useState(false);
  const [showMpesaClaimModal, setShowMpesaClaimModal] = useState(false);
  const [showCreditStatementModal, setShowCreditStatementModal] = useState(false);
  const [showWriteOffModal, setShowWriteOffModal] = useState(false);
  const [showInitCreditModal, setShowInitCreditModal] = useState(false);
  const [editingTerms, setEditingTerms] = useState(false);
  const [termsInput, setTermsInput] = useState('30');
  const [savingTerms, setSavingTerms] = useState(false);
  const [termsError, setTermsError] = useState('');

  // Credit Sales & Invoices state
  const [creditSales, setCreditSales] = useState([]);
  const [creditSalesPage, setCreditSalesPage] = useState(1);
  const [creditSalesFilter, setCreditSalesFilter] = useState('outstanding');
  const [creditSalesPagination, setCreditSalesPagination] = useState({ page: 1, limit: 5, total: 0, totalPages: 1 });
  const [creditSalesSummary, setCreditSalesSummary] = useState({ totalOutstanding: 0, totalSalesCount: 0 });
  const [loadingCreditSales, setLoadingCreditSales] = useState(false);
  const [creditSalesError, setCreditSalesError] = useState(null);
  const [creditRepayments, setCreditRepayments] = useState([]);
  const [loadingCreditRepayments, setLoadingCreditRepayments] = useState(false);
  const [allocatingPaymentId, setAllocatingPaymentId] = useState(null);
  const [creditRepaymentsError, setCreditRepaymentsError] = useState(null);

  useEffect(() => {
    setActiveTab(canViewCredit ? (initialTab || 'overview') : 'overview');
  }, [customer?.id, initialTab, canViewCredit]);

  useEffect(() => {
    const onEsc = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [onClose]);

  // 1. Fetch standard customer profile & order history
  useEffect(() => {
    if (!customer?.id) return;
    setProfileData(null);

    const fetchCustomerProfile = async () => {
      setLoading(true);
      try {
        const response = await api.get(`/api/customers/${customer.id}?page=${currentPage}&limit=5`);
        setProfileData(response.data);
      } catch (err) {
        console.error('Failed to load customer profile details:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchCustomerProfile();
  }, [customer?.id, currentPage]);

  // 2. Fetch customer credit account
  const fetchCreditAccount = useCallback(async (customerId) => {
    if (!customerId) return;
    setLoadingCredit(true);
    setCreditError(null);
    try {
      const response = await customersAPI.getCreditAccount(customerId);
      const acc = response.data?.account || null;
      setCreditAccount(acc);
      setHasCreditAccount(!!acc);
    } catch (err) {
      if (err.response?.status === 404) {
        setCreditAccount(null);
        setHasCreditAccount(false);
      } else {
        setCreditError(err.response?.data?.error || 'Failed to load customer credit account');
      }
    } finally {
      setLoadingCredit(false);
    }
  }, []);

  // 3. Fetch customer credit sales
  const fetchCreditSales = useCallback(async (customerId, page = 1, status = 'outstanding') => {
    if (!customerId) return;
    setLoadingCreditSales(true);
    setCreditSalesError(null);
    try {
      const response = await customersAPI.getCreditSales(customerId, { page, limit: 5, status });
      setCreditSales(response.data?.sales || []);
      setCreditSalesPagination(response.data?.pagination || { page: 1, limit: 5, total: 0, totalPages: 1 });
      setCreditSalesSummary(response.data?.summary || { totalOutstanding: 0, totalSalesCount: 0 });
    } catch (err) {
      if (err.response?.status === 404) {
        setCreditSales([]);
        setCreditSalesPagination({ page: 1, limit: 5, total: 0, totalPages: 1 });
        setCreditSalesSummary({ totalOutstanding: 0, totalSalesCount: 0 });
      } else {
        setCreditSalesError(err.response?.data?.error || 'Failed to load credit sales');
      }
    } finally {
      setLoadingCreditSales(false);
    }
  }, []);

  useEffect(() => {
    if (customer?.id && canViewCredit) {
      fetchCreditAccount(customer.id);
    } else {
      setCreditAccount(null);
      setHasCreditAccount(false);
      setCreditError(null);
    }
  }, [customer?.id, canViewCredit, fetchCreditAccount]);

  const fetchCreditRepayments = useCallback(async (customerId) => {
    if (!customerId) return;
    setLoadingCreditRepayments(true);
    setCreditRepaymentsError(null);
    try {
      const response = await customersAPI.getCreditRepayments(customerId, { page: 1, limit: 20 });
      setCreditRepayments(response.data?.payments || []);
    } catch (err) {
      setCreditRepaymentsError(err.response?.data?.error || 'Failed to load repayment history');
    } finally {
      setLoadingCreditRepayments(false);
    }
  }, []);

  const handleAllocateRepayment = async (paymentId) => {
    setAllocatingPaymentId(paymentId);
    try {
      const allocationResponse = await customersAPI.allocateCreditRepayment(customer.id, paymentId);
      await Promise.all([
        fetchCreditRepayments(customer.id),
        fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter),
        fetchCreditAccount(customer.id)
      ]);
      if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
        if (allocationResponse.data?.noEligibleInvoices) {
          window.showToast({ type: 'info', title: 'No eligible invoices', message: 'No outstanding invoices are available in your authorized branches. The repayment remains unallocated.' });
        } else {
          window.showToast({ type: 'success', title: 'Repayment allocated', message: 'The repayment was applied to eligible invoices in FIFO order.' });
        }
      }
    } catch (err) {
      if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
        window.showToast({ type: 'error', title: 'Allocation failed', message: err.response?.data?.error || 'Unable to allocate this repayment.' });
      }
    } finally {
      setAllocatingPaymentId(null);
    }
  };

  useEffect(() => {
    if (customer?.id && canViewCredit && activeTab === 'credit') {
      fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
      fetchCreditRepayments(customer.id);
    }
  }, [customer?.id, canViewCredit, activeTab, creditSalesPage, creditSalesFilter, fetchCreditSales, fetchCreditRepayments]);

  if (!customer) return null;

  const handleViewSale = async (saleId) => {
    setFetchingSale(true);
    try {
      const response = await api.get(`/api/sales/${saleId}`);
      setSelectedSale(response.data);
    } catch (err) {
      console.error('Failed to fetch sale details:', err);
    } finally {
      setFetchingSale(false);
    }
  };

  const activeCustomer = profileData?.customer || customer;
  const stats = profileData?.stats || {
    totalSpend: activeCustomer.totalPurchases || 0,
    totalOrders: 0,
    averageOrderValue: 0,
    firstOrderDate: null,
    lastOrderDate: activeCustomer.lastVisit
  };
  const orderHistory = profileData?.orderHistory || [];
  const pagination = profileData?.pagination || { currentPage: 1, totalPages: 1, totalOrders: 0 };
  const favorites = profileData?.favorites || [];

  // Difference between customer credit account balance and open invoices
  const hasBalanceDifference = Boolean(
    creditAccount &&
    creditSalesFilter === 'outstanding' &&
    !loadingCreditSales &&
    Math.abs(Number(creditAccount.currentBalance || 0) - Number(creditSalesSummary?.totalOutstanding || 0)) > 0.01
  );

  // If the user's scope is branch-specific (isOrgWide is explicitly false),
  // a difference is expected because currentBalance is organization-wide while invoices are branch-scoped.
  const isBranchScopedView = creditSalesSummary?.isOrgWide === false;

  return (
    <>
      <Transition show={!!customer} as={Fragment}>
        <div className="fixed inset-0 z-50 overflow-y-auto">
          {/* Backdrop */}
          <Transition.Child
            as={Fragment}
            enter="transition-opacity duration-300"
            enterFrom="opacity-0"
            enterTo="opacity-100"
            leave="transition-opacity duration-200"
            leaveFrom="opacity-100"
            leaveTo="opacity-0"
          >
            <div className="fixed inset-0 bg-black/75 backdrop-blur-sm" onClick={onClose} />
          </Transition.Child>

          {/* Slide-in / Centered Card */}
          <div className="flex min-h-full items-center justify-center p-2 sm:p-4">
            <Transition.Child
              as={Fragment}
              enter="transform transition ease-out duration-300"
              enterFrom="translate-y-8 opacity-0 scale-95"
              enterTo="translate-y-0 opacity-100 scale-100"
              leave="transform transition ease-in duration-200"
              leaveFrom="translate-y-0 opacity-100 scale-100"
              leaveTo="translate-y-8 opacity-0 scale-95"
            >
              <div className="relative flex w-full max-w-4xl max-h-[calc(100dvh-1rem)] flex-col bg-surface border border-border-default rounded-2xl shadow-modal overflow-hidden my-2 sm:my-8">
                {/* Header */}
                <div className="shrink-0 flex items-start justify-between gap-3 px-4 sm:px-6 py-4 border-b border-border-default bg-surface-2">
                  <div className="flex min-w-0 items-start sm:items-center gap-3">
                    <div className="h-10 w-10 sm:h-12 sm:w-12 shrink-0 rounded-full bg-primary/10 border border-primary/30 flex items-center justify-center text-primary font-bold text-xl">
                      {activeCustomer.name ? activeCustomer.name.charAt(0).toUpperCase() : 'C'}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                        <h3 className="min-w-0 break-words text-lg sm:text-2xl font-bold text-text-primary">{activeCustomer.name}</h3>
                        <Badge variant="primary" size="sm">
                          {activeCustomer.loyaltyPoints || 0} pts
                        </Badge>
                        {creditAccount && Number(creditAccount.currentBalance) > 0 && (
                          <Badge variant="danger" size="sm" dot>
                            Due: {formatCurrency(creditAccount.currentBalance)}
                          </Badge>
                        )}
                        {creditAccount && Number(creditAccount.currentBalance) < 0 && (
                          <Badge variant="success" size="sm" dot>
                            Prepaid: {formatCurrency(Math.abs(creditAccount.currentBalance))}
                          </Badge>
                        )}
                        {creditAccount && creditAccount.status !== 'active' && (
                          <Badge variant="warning" size="sm">
                            {creditAccount.status}
                          </Badge>
                        )}
                      </div>
                      <p className="text-text-secondary text-xs mt-0.5">
                        Customer since {activeCustomer.createdAt ? new Date(activeCustomer.createdAt).toLocaleDateString() : 'N/A'}
                      </p>
                    </div>
                  </div>
                  <button onClick={onClose} className="touch-target inline-flex items-center justify-center p-2.5 rounded-lg hover:bg-surface-3 text-text-secondary hover:text-text-primary transition-colors">
                    <XMarkIcon className="h-6 w-6" />
                  </button>
                </div>

                {/* Body Content */}
                <div className="flex-1 min-h-0 p-4 sm:p-6 space-y-5 sm:space-y-6 overflow-y-auto overscroll-contain custom-scrollbar">
                  {/* Top Analytics Cards */}
                  <div className="grid grid-cols-1 min-[420px]:grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
                    <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                      <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                        <span>Total Spend</span>
                        <CurrencyDollarIcon className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-xl font-bold text-primary mt-2">
                        {formatCurrency(stats.totalSpend)}
                      </div>
                    </div>

                    <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                      <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                        <span>Total Orders</span>
                        <ShoppingBagIcon className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-xl font-bold text-text-primary mt-2">
                        {stats.totalOrders}
                      </div>
                    </div>

                    <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                      <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                        <span>Avg Order Value</span>
                        <CurrencyDollarIcon className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-xl font-bold text-text-primary mt-2">
                        {formatCurrency(stats.averageOrderValue)}
                      </div>
                    </div>

                    <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                      <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                        <span>Last Visit</span>
                        <ClockIcon className="h-4 w-4 text-primary" />
                      </div>
                      <div className="text-sm font-semibold text-text-primary mt-2">
                        {stats.lastOrderDate ? new Date(stats.lastOrderDate).toLocaleDateString() : 'Never'}
                      </div>
                    </div>
                  </div>

                  {/* Contact Info Bar */}
                  <div className="bg-surface-2 border border-border-default rounded-xl p-4 grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
                    <div className="flex items-center space-x-2 text-text-primary">
                      <EnvelopeIcon className="h-4 w-4 text-primary flex-shrink-0" />
                      <span className="truncate">{activeCustomer.email || 'No email registered'}</span>
                    </div>
                    <div className="flex items-center space-x-2 text-text-primary">
                      <PhoneIcon className="h-4 w-4 text-primary flex-shrink-0" />
                      <span>{activeCustomer.phone || 'No phone number'}</span>
                    </div>
                    <div className="flex items-center space-x-2 text-text-primary">
                      <MapPinIcon className="h-4 w-4 text-primary flex-shrink-0" />
                      <span className="truncate">{activeCustomer.address || activeCustomer.location || 'No location set'}</span>
                    </div>
                  </div>

                  {/* Section Tab Switcher */}
                  <div className="flex border-b border-border-default space-x-2 sm:space-x-6">
                    <button
                      type="button"
                      onClick={() => setActiveTab('overview')}
                      className={`pb-3 px-1 text-sm font-semibold transition-colors border-b-2 flex items-center gap-2 ${
                        activeTab === 'overview'
                          ? 'border-primary text-primary'
                          : 'border-transparent text-text-secondary hover:text-text-primary'
                      }`}
                    >
                      <ShoppingBagIcon className="h-4 w-4" />
                      <span>Overview & Orders</span>
                    </button>
                    {canViewCredit && (
                      <button
                        type="button"
                        onClick={() => setActiveTab('credit')}
                        className={`pb-3 px-1 text-sm font-semibold transition-colors border-b-2 flex items-center gap-2 ${
                          activeTab === 'credit'
                            ? 'border-primary text-primary'
                            : 'border-transparent text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        <CreditCardIcon className="h-4 w-4" />
                        <span>Credit Account</span>
                        {creditAccount && Number(creditAccount.currentBalance) > 0 && (
                          <Badge variant="danger" size="sm" className="ml-1">
                            {formatCurrency(creditAccount.currentBalance)}
                          </Badge>
                        )}
                      </button>
                    )}
                  </div>

                  {/* TAB 1: Overview & Orders */}
                  {activeTab === 'overview' && (
                    <div className="space-y-6">
                      {/* Frequently Purchased / Favorites */}
                      <div className="space-y-3">
                        <div className="flex items-center space-x-2">
                          <StarIcon className="h-5 w-5 text-primary" />
                          <h4 className="text-lg font-semibold text-text-primary">Top Frequently Bought Items</h4>
                        </div>

                        {loading ? (
                          <div className="py-6 text-center text-text-secondary text-sm">Loading favorites...</div>
                        ) : favorites.length === 0 ? (
                          <div className="bg-surface-2 border border-border-default rounded-xl p-4 text-center text-text-secondary text-xs">
                            No purchase history yet to determine frequent items.
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                            {favorites.map((fav) => (
                              <div key={fav.productId} className="bg-surface-2 border border-border-default rounded-xl p-3 space-y-1.5 hover:border-border-hover transition-colors">
                                <div className="font-semibold text-text-primary text-sm truncate" title={fav.name}>{fav.name}</div>
                                <div className="flex items-center justify-between text-xs text-text-secondary">
                                  <span>Price: <strong className="text-text-primary">{formatCurrency(fav.price)}</strong></span>
                                  <span className="bg-primary/10 text-primary px-2 py-0.5 rounded-full font-medium">{fav.timesPurchased} {fav.timesPurchased === 1 ? 'order' : 'orders'}</span>
                                </div>
                                <div className="text-[11px] text-text-secondary pt-1 border-t border-border-default">
                                  Total Qty: {fav.totalQuantity} • Last: {fav.lastPurchasedAt ? new Date(fav.lastPurchasedAt).toLocaleDateString() : 'N/A'}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Order History */}
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-2">
                            <DocumentTextIcon className="h-5 w-5 shrink-0 text-primary" />
                            <h4 className="text-lg font-semibold text-text-primary">Order History</h4>
                          </div>
                          {pagination.totalPages > 1 && (
                            <div className="flex items-center gap-2 text-xs text-text-secondary">
                              <span>Page {pagination.currentPage} of {pagination.totalPages}</span>
                              <button
                                disabled={currentPage === 1}
                                onClick={() => setCurrentPage(p => Math.max(p - 1, 1))}
                                className="touch-target inline-flex items-center justify-center p-2.5 rounded bg-surface-2 hover:bg-surface-3 disabled:opacity-30"
                              >
                                <ChevronLeftIcon className="h-4 w-4" />
                              </button>
                              <button
                                disabled={currentPage === pagination.totalPages}
                                onClick={() => setCurrentPage(p => Math.min(p + 1, pagination.totalPages))}
                                className="touch-target inline-flex items-center justify-center p-2.5 rounded bg-surface-2 hover:bg-surface-3 disabled:opacity-30"
                              >
                                <ChevronRightIcon className="h-4 w-4" />
                              </button>
                            </div>
                          )}
                        </div>

                        {loading ? (
                          <div className="py-8 text-center text-text-secondary text-sm">Loading order history...</div>
                        ) : orderHistory.length === 0 ? (
                          <div className="bg-surface-2 border border-border-default rounded-xl p-8 text-center space-y-2">
                            <ShoppingBagIcon className="h-8 w-8 text-text-muted mx-auto" />
                            <p className="text-text-primary font-medium text-sm">No orders yet</p>
                            <p className="text-text-secondary text-xs">This customer has not placed any orders.</p>
                          </div>
                        ) : (
                          <div className="border border-border-default rounded-xl overflow-hidden bg-surface">
                            <div className="overflow-x-auto">
                              <table className="w-full min-w-[620px] text-left text-xs text-text-primary">
                                <thead className="bg-surface-2 text-text-secondary uppercase font-semibold border-b border-border-default">
                                  <tr>
                                    <th className="px-4 py-3">Date</th>
                                    <th className="px-4 py-3">Invoice #</th>
                                    <th className="px-4 py-3">Items</th>
                                    <th className="px-4 py-3">Payment</th>
                                    <th className="px-4 py-3">Total</th>
                                    <th className="px-4 py-3 text-right">Action</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border-default">
                                  {orderHistory.map((order) => (
                                    <tr key={order.id} className="hover:bg-surface-2 transition-colors">
                                      <td className="px-4 py-3 font-medium text-text-primary">
                                        {order.createdAt ? new Date(order.createdAt).toLocaleDateString() : 'N/A'}
                                      </td>
                                      <td className="px-4 py-3 text-primary font-mono font-semibold">
                                        {order.invoiceNumber || `#${order.id}`}
                                      </td>
                                      <td className="px-4 py-3">{order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}</td>
                                      <td className="px-4 py-3 capitalize">{order.paymentMethod || 'cash'}</td>
                                      <td className="px-4 py-3 font-bold text-text-primary">
                                        {formatCurrency(order.total)}
                                      </td>
                                      <td className="px-4 py-3 text-right">
                                        <button
                                          disabled={fetchingSale}
                                          onClick={() => handleViewSale(order.id)}
                                          className="px-2.5 py-1 rounded bg-primary/10 hover:bg-primary/20 text-primary font-semibold text-xs transition-colors"
                                        >
                                          View Sale
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* TAB 2: Customer Credit Account & Invoices */}
                  {activeTab === 'credit' && canViewCredit && (
                    <div className="space-y-6">
                      {loadingCredit ? (
                        <div className="py-12 text-center text-text-secondary text-sm">
                          <ArrowPathIcon className="h-6 w-6 animate-spin mx-auto mb-2 text-primary" />
                          Loading customer credit profile...
                        </div>
                      ) : creditError ? (
                        <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-6 text-center space-y-3">
                          <ExclamationTriangleIcon className="h-8 w-8 text-red-500 mx-auto" />
                          <p className="text-red-700 dark:text-red-400 font-semibold text-sm">{creditError}</p>
                          <button
                            type="button"
                            onClick={() => fetchCreditAccount(customer.id)}
                            className="px-4 py-1.5 rounded-lg bg-surface border border-border-default hover:bg-surface-2 text-text-primary text-xs font-semibold"
                          >
                            Retry
                          </button>
                        </div>
                      ) : !hasCreditAccount ? (
                        <div className="bg-surface-2 border border-border-default rounded-xl p-8 text-center space-y-3">
                          <div className="w-12 h-12 rounded-full bg-surface-3 flex items-center justify-center mx-auto text-text-muted">
                            <CreditCardIcon className="h-6 w-6" />
                          </div>
                          <div className="space-y-1">
                            <h5 className="text-base font-semibold text-text-primary">No Credit Account Established</h5>
                            <p className="text-xs text-text-secondary max-w-md mx-auto">
                              This customer does not have a credit account established yet. Credit accounts can be authorized and initialized by a store manager.
                            </p>
                          </div>
                          {hasPermission('credit.limit.manage') && (
                            <div className="pt-2">
                              <button
                                type="button"
                                onClick={() => setShowInitCreditModal(true)}
                                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-primary-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                              >
                                <CreditCardIcon className="h-4 w-4" />
                                Authorize Credit Account
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-6">
                          {/* Credit Account Metrics Overview */}
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                              <h4 className="text-lg font-semibold text-text-primary">Customer Credit Account</h4>
                              <p className="text-xs text-text-secondary">Shared balance across the organization’s branches</p>
                            </div>
                            {hasPermission('credit.view') && (
                              <button
                                type="button"
                                onClick={() => setShowCreditStatementModal(true)}
                                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-border-default bg-surface px-4 py-2 text-sm font-semibold text-text-primary transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                              >
                                <DocumentTextIcon className="h-4 w-4" />
                                Customer Statement
                              </button>
                            )}
                            {hasPermission('credit.repayment.collect') && (
                              <button
                                type="button"
                                onClick={() => setShowRepaymentModal(true)}
                                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-primary-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                              >
                                <BanknotesIcon className="h-4 w-4" />
                                Record Cash Repayment
                              </button>
                            )}
                            {hasPermission('credit.repayment.collect') && (
                              <button
                                type="button"
                                onClick={() => setShowMpesaClaimModal(true)}
                                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-border-default bg-surface px-4 py-2 text-sm font-semibold text-text-primary transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                              >
                                <CreditCardIcon className="h-4 w-4" />
                                Claim M-Pesa Repayment
                              </button>
                            )}
                            {hasPermission('credit.writeoff') && Number(creditAccount.currentBalance) > 0 && creditAccount.status !== 'closed' && (
                              <button
                                type="button"
                                onClick={() => setShowWriteOffModal(true)}
                                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm font-semibold text-amber-700 transition-colors hover:bg-amber-500/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40 dark:text-amber-300"
                              >
                                <ExclamationTriangleIcon className="h-4 w-4" />
                                Write Off Debt
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
                            {/* Card 1: Account Status */}
                            <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                              <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                                <span>Account Status</span>
                                <CreditCardIcon className="h-4 w-4 text-primary" />
                              </div>
                              <div className="mt-2">
                                <Badge
                                  variant={creditAccount.status === 'active' ? 'success' : (creditAccount.status === 'suspended' ? 'warning' : 'danger')}
                                  size="md"
                                  dot
                                >
                                  {creditAccount.status.toUpperCase()}
                                </Badge>
                              </div>
                              <div className="text-[11px] text-text-secondary mt-1">
                                {editingTerms ? (
                                  <form
                                    className="mt-1 flex flex-wrap items-center gap-1"
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      setTermsError('');
                                      const days = Number(termsInput);
                                      if (!Number.isInteger(days) || days < 1 || days > 365) {
                                        setTermsError('1–365 days required');
                                        return;
                                      }
                                      setSavingTerms(true);
                                      try {
                                        const res = await customersAPI.updateCreditTerms(customer.id, { paymentTermsDays: days });
                                        if (res.data?.account) setCreditAccount(res.data.account);
                                        setEditingTerms(false);
                                      } catch (err) {
                                        setTermsError(err.response?.data?.error || 'Update failed');
                                      } finally {
                                        setSavingTerms(false);
                                      }
                                    }}
                                  >
                                    <input
                                      type="number"
                                      min="1"
                                      max="365"
                                      aria-label="Payment terms days"
                                      value={termsInput}
                                      onChange={(e) => setTermsInput(e.target.value)}
                                      className="w-16 rounded border border-border-default bg-surface px-1.5 py-0.5 text-xs text-text-primary"
                                    />
                                    <button type="submit" disabled={savingTerms} className="rounded bg-primary px-2 py-0.5 text-[10px] font-semibold text-white">Save</button>
                                    <button type="button" onClick={() => { setEditingTerms(false); setTermsError(''); }} className="rounded border border-border-default px-1.5 py-0.5 text-[10px]">Cancel</button>
                                    {termsError && <span className="w-full text-[10px] text-red-600">{termsError}</span>}
                                  </form>
                                ) : (
                                  <div className="flex items-center justify-between gap-2">
                                    <span>Terms: <strong className="text-text-primary">{creditAccount.paymentTermsDays || 30} days</strong></span>
                                    {hasPermission('credit.limit.manage') && creditAccount.status !== 'closed' && (
                                      <button
                                        type="button"
                                        onClick={() => { setTermsInput(String(creditAccount.paymentTermsDays || 30)); setTermsError(''); setEditingTerms(true); }}
                                        className="text-[10px] font-semibold text-primary hover:underline"
                                      >
                                        Edit
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>

                            {/* Card 2: Current Outstanding Debt or Prepaid Credit */}
                            <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                              <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                                <span>{Number(creditAccount.currentBalance) < 0 ? 'Prepaid Credit' : 'Outstanding Debt'}</span>
                                <ExclamationTriangleIcon className={`h-4 w-4 ${Number(creditAccount.currentBalance) < 0 ? 'text-emerald-500' : 'text-red-500'}`} />
                              </div>
                              <div className={`text-xl font-bold font-mono mt-2 ${Number(creditAccount.currentBalance) < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                                {Number(creditAccount.currentBalance) < 0
                                  ? formatCurrency(Math.abs(creditAccount.currentBalance))
                                  : formatCurrency(creditAccount.currentBalance)}
                              </div>
                              <div className="text-[11px] text-text-secondary mt-1">
                                {Number(creditAccount.currentBalance) < 0 ? 'Customer prepaid credit' : 'Authoritative ledger balance'}
                              </div>
                            </div>

                            {/* Card 3: Available Credit */}
                            <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                              <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                                <span>Available Credit</span>
                                <CurrencyDollarIcon className="h-4 w-4 text-emerald-500" />
                              </div>
                              <div className="text-xl font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-2">
                                {formatCurrency(creditAccount.availableCredit)}
                              </div>
                              <div className="text-[11px] text-text-secondary mt-1 truncate" title={`Limit: ${formatCurrency(creditAccount.creditLimit)}`}>
                                Limit: {formatCurrency(creditAccount.creditLimit)}
                              </div>
                            </div>

                            {/* Card 4: Open Invoices Count */}
                            <div className="bg-surface-2 border border-border-default rounded-xl p-4 flex flex-col justify-between">
                              <div className="flex items-center justify-between text-text-secondary text-xs font-medium">
                                <span>Open Invoices</span>
                                <DocumentTextIcon className="h-4 w-4 text-primary" />
                              </div>
                              <div className="text-xl font-bold text-text-primary mt-2">
                                {creditSalesSummary.totalSalesCount}
                              </div>
                              <div className="text-[11px] text-text-secondary mt-1">
                                Open amount: {formatCurrency(creditSalesSummary.totalOutstanding)}
                              </div>
                            </div>
                          </div>

                          {/* Reconciliation Warning or Branch Scope Informational Notice */}
                          {hasBalanceDifference && (
                            isBranchScopedView ? (
                              <div className="p-3.5 bg-blue-500/10 border border-blue-500/30 rounded-xl flex items-start gap-3 text-xs text-blue-800 dark:text-blue-200">
                                <InformationCircleIcon className="h-5 w-5 shrink-0 text-blue-600 dark:text-blue-400 mt-0.5" />
                                <div>
                                  <span className="font-bold">Branch Scope Notice: </span>
                                  Outstanding invoices reflect your authorized branch records only ({formatCurrency(creditSalesSummary.totalOutstanding)}), while customer credit account balance is organization-wide ({formatCurrency(creditAccount.currentBalance)}).
                                </div>
                              </div>
                            ) : (
                              <div className="p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-start gap-3 text-xs text-amber-800 dark:text-amber-200">
                                <ExclamationTriangleIcon className="h-5 w-5 shrink-0 text-amber-600 mt-0.5" />
                                <div>
                                  <span className="font-bold">Reconciliation Notice: </span>
                                  Customer ledger balance ({formatCurrency(creditAccount.currentBalance)}) differs from total open credit invoices ({formatCurrency(creditSalesSummary.totalOutstanding)}). This may indicate unapplied repayments, pending adjustments, or credit notes.
                                </div>
                              </div>
                            )
                          )}

                          {/* Repayment History & FIFO Allocation */}
                          <section className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div>
                                <h4 className="text-lg font-semibold text-text-primary">Repayment History</h4>
                                <p className="text-xs text-text-secondary">Recorded receipts and their invoice allocation status</p>
                              </div>
                            </div>
                            {loadingCreditRepayments ? (
                              <div className="py-5 text-center text-xs text-text-secondary">Loading repayments...</div>
                            ) : creditRepaymentsError ? (
                              <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-400">
                                {creditRepaymentsError}
                                <button type="button" className="ml-2 underline" onClick={() => fetchCreditRepayments(customer.id)}>Retry</button>
                              </div>
                            ) : creditRepayments.length === 0 ? (
                              <div className="rounded-xl border border-border-default bg-surface-2 p-4 text-xs text-text-secondary">
                                No repayments have been recorded in your authorized branches yet.
                              </div>
                            ) : (
                              <div className="space-y-2">
                                {creditRepayments.map((payment) => {
                                  const unallocated = Number(payment.unallocatedAmount || 0);
                                  const allocations = payment.allocations || [];
                                  return (
                                    <div key={payment.id} className="rounded-xl border border-border-default bg-surface p-3 space-y-2">
                                      <div className="flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                          <div className="text-sm font-semibold text-text-primary">CRP-{payment.id}</div>
                                          <div className="text-[11px] text-text-secondary">
                                            {payment.paidAt ? new Date(payment.paidAt).toLocaleString() : 'Date unavailable'} · {String(payment.paymentMethod || 'cash').toUpperCase()}
                                          </div>
                                        </div>
                                        <div className="text-right">
                                          <div className="font-mono text-sm font-bold text-text-primary">{formatCurrency(payment.amount)}</div>
                                          <div className="text-[11px] text-text-secondary">Received</div>
                                        </div>
                                      </div>
                                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                                        <div className="rounded-lg bg-surface-2 p-2">
                                          <div className="text-text-secondary">Allocated</div>
                                          <div className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">{formatCurrency(payment.allocatedAmount)}</div>
                                        </div>
                                        <div className="rounded-lg bg-surface-2 p-2">
                                          <div className="text-text-secondary">Unallocated</div>
                                          <div className="font-mono font-semibold text-text-primary">{formatCurrency(unallocated)}</div>
                                        </div>
                                        <div className="rounded-lg bg-surface-2 p-2 col-span-2 sm:col-span-1">
                                          <div className="text-text-secondary">Invoices settled / updated</div>
                                          <div className="font-semibold text-text-primary">{allocations.length}</div>
                                        </div>
                                      </div>
                                      {allocations.length > 0 && (
                                        <div className="flex flex-wrap gap-1.5">
                                          {allocations.map((allocation) => (
                                            <span key={allocation.id} className="rounded-md border border-border-default bg-surface-2 px-2 py-1 text-[10px] text-text-secondary">
                                              Invoice #{allocation.saleId}: {formatCurrency(allocation.allocatedAmount)}
                                            </span>
                                          ))}
                                        </div>
                                      )}
                                      {payment.status === 'completed' && unallocated > 0 && hasPermission('credit.payment.allocate') && (
                                        <div className="flex justify-end">
                                          <button
                                            type="button"
                                            disabled={allocatingPaymentId === payment.id}
                                            onClick={() => handleAllocateRepayment(payment.id)}
                                            className="min-h-[36px] rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-hover disabled:opacity-50"
                                          >
                                            {allocatingPaymentId === payment.id ? 'Allocating...' : 'Allocate FIFO'}
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </section>

                          {/* Outstanding Credit Sales Section */}
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-center gap-2">
                                <DocumentTextIcon className="h-5 w-5 shrink-0 text-primary" />
                                <h4 className="text-lg font-semibold text-text-primary">Credit Sales & Invoices</h4>
                              </div>

                              {/* Filter Toggle */}
                              <div className="flex items-center gap-1.5 bg-surface-2 p-1 rounded-lg border border-border-default text-xs font-medium">
                                <button
                                  type="button"
                                  onClick={() => { setCreditSalesFilter('outstanding'); setCreditSalesPage(1); }}
                                  className={`px-2.5 py-1 rounded-md transition-colors ${
                                    creditSalesFilter === 'outstanding'
                                      ? 'bg-surface text-text-primary shadow-sm font-semibold'
                                      : 'text-text-secondary hover:text-text-primary'
                                  }`}
                                >
                                  Outstanding ({creditSalesSummary.totalSalesCount})
                                </button>
                                <button
                                  type="button"
                                  onClick={() => { setCreditSalesFilter('all'); setCreditSalesPage(1); }}
                                  className={`px-2.5 py-1 rounded-md transition-colors ${
                                    creditSalesFilter === 'all'
                                      ? 'bg-surface text-text-primary shadow-sm font-semibold'
                                      : 'text-text-secondary hover:text-text-primary'
                                  }`}
                                >
                                  All Credit Sales
                                </button>
                                <button
                                  type="button"
                                  onClick={() => { setCreditSalesFilter('completed'); setCreditSalesPage(1); }}
                                  className={`px-2.5 py-1 rounded-md transition-colors ${
                                    creditSalesFilter === 'completed'
                                      ? 'bg-surface text-text-primary shadow-sm font-semibold'
                                      : 'text-text-secondary hover:text-text-primary'
                                  }`}
                                >
                                  Settled
                                </button>
                              </div>
                            </div>

                            {/* Credit Invoices Table */}
                            {loadingCreditSales ? (
                              <div className="py-8 text-center text-text-secondary text-sm">
                                <ArrowPathIcon className="h-5 w-5 animate-spin mx-auto mb-2 text-primary" />
                                Loading credit sales...
                              </div>
                            ) : creditSalesError ? (
                              <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4 text-center space-y-2">
                                <p className="text-xs text-red-600 dark:text-red-400">{creditSalesError}</p>
                                <button
                                  type="button"
                                  onClick={() => fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter)}
                                  className="px-3 py-1 rounded bg-surface border border-border-default text-xs font-semibold"
                                >
                                  Retry
                                </button>
                              </div>
                            ) : creditSales.length === 0 ? (
                              <div className="bg-surface-2 border border-border-default rounded-xl p-8 text-center space-y-2">
                                <ShoppingBagIcon className="h-8 w-8 text-text-muted mx-auto" />
                                <p className="text-text-primary font-medium text-sm">
                                  {creditSalesFilter === 'outstanding' ? 'No outstanding credit sales' : 'No credit sales found'}
                                </p>
                                <p className="text-text-secondary text-xs">
                                  {creditSalesFilter === 'outstanding'
                                    ? 'This customer has no open unpaid or partially paid credit invoices.'
                                    : 'No credit sales match the selected filter.'}
                                </p>
                              </div>
                            ) : (
                              <div className="border border-border-default rounded-xl overflow-hidden bg-surface">
                                <div className="overflow-x-auto">
                                  <table className="w-full min-w-[720px] text-left text-xs text-text-primary">
                                    <thead className="bg-surface-2 text-text-secondary uppercase font-semibold border-b border-border-default">
                                      <tr>
                                        <th className="px-4 py-3">Date</th>
                                        <th className="px-4 py-3">Invoice #</th>
                                        <th className="px-4 py-3">Due Date</th>
                                        <th className="px-4 py-3">Branch</th>
                                        <th className="px-4 py-3 text-right">Total</th>
                                        <th className="px-4 py-3 text-right">Paid</th>
                                        <th className="px-4 py-3 text-right">Remaining</th>
                                        <th className="px-4 py-3">Status</th>
                                        <th className="px-4 py-3 text-right">Action</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border-default">
                                      {creditSales.map((sale) => {
                                        const isOverdue = isCreditSaleOverdue(sale.creditDueDate, sale.paymentStatus);
                                        const dueDateObj = sale.creditDueDate ? new Date(sale.creditDueDate) : null;
                                        const isValidDueDate = dueDateObj && !Number.isNaN(dueDateObj.getTime());
                                        return (
                                          <tr key={sale.id} className="hover:bg-surface-2 transition-colors">
                                            <td className="px-4 py-3 font-medium text-text-primary whitespace-nowrap">
                                              {sale.createdAt ? new Date(sale.createdAt).toLocaleDateString() : 'N/A'}
                                            </td>
                                            <td className="px-4 py-3 text-primary font-mono font-semibold whitespace-nowrap">
                                              {sale.invoiceNumber || sale.receiptNumber || `#${sale.id}`}
                                            </td>
                                            <td className="px-4 py-3 whitespace-nowrap">
                                              {isValidDueDate ? (
                                                <span className={isOverdue ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-text-primary'}>
                                                  {dueDateObj.toLocaleDateString()}
                                                  {isOverdue && (
                                                    <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-500/10 text-red-600 border border-red-500/20">
                                                      OVERDUE
                                                    </span>
                                                  )}
                                                </span>
                                              ) : (
                                                <span className="text-text-muted">N/A</span>
                                              )}
                                            </td>
                                            <td className="px-4 py-3 text-text-secondary whitespace-nowrap">
                                              {sale.shop?.name || 'Main Branch'}
                                            </td>
                                            <td className="px-4 py-3 text-right font-mono font-bold text-text-primary whitespace-nowrap">
                                              {formatCurrency(sale.total)}
                                            </td>
                                            <td className="px-4 py-3 text-right font-mono text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                                              {formatCurrency(sale.amountPaid)}
                                            </td>
                                            <td className="px-4 py-3 text-right font-mono font-bold text-red-600 dark:text-red-400 whitespace-nowrap">
                                              {formatCurrency(sale.amountDue)}
                                            </td>
                                            <td className="px-4 py-3 whitespace-nowrap">
                                              {(() => {
                                                const writtenOffAmt = Number(sale.writtenOffAmount || 0);
                                                const remainingDue = Number(sale.amountDue || 0);
                                                if (writtenOffAmt > 0 && remainingDue <= 0) {
                                                  return <Badge variant="neutral" size="sm">WRITTEN OFF</Badge>;
                                                }
                                                if (writtenOffAmt > 0 && remainingDue > 0) {
                                                  return <Badge variant="warning" size="sm">PARTIAL WRITE-OFF</Badge>;
                                                }
                                                return (
                                                  <Badge
                                                    variant={sale.paymentStatus === 'completed' ? 'success' : (sale.paymentStatus === 'partially_paid' ? 'warning' : 'danger')}
                                                    size="sm"
                                                  >
                                                    {sale.paymentStatus === 'completed' ? 'PAID' : (sale.paymentStatus === 'partially_paid' ? 'PARTIAL' : 'UNPAID')}
                                                  </Badge>
                                                );
                                              })()}
                                            </td>
                                            <td className="px-4 py-3 text-right whitespace-nowrap">
                                              <button
                                                disabled={fetchingSale}
                                                onClick={() => handleViewSale(sale.id)}
                                                className="px-2.5 py-1 rounded bg-primary/10 hover:bg-primary/20 text-primary font-semibold text-xs transition-colors"
                                              >
                                                View Sale
                                              </button>
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>

                                {/* Pagination for Credit Sales */}
                                {creditSalesPagination.totalPages > 1 && (
                                  <div className="px-4 py-3 border-t border-border-default bg-surface-2 flex items-center justify-between text-xs text-text-secondary">
                                    <span>
                                      Page {creditSalesPagination.page} of {creditSalesPagination.totalPages} ({creditSalesPagination.total} total)
                                    </span>
                                    <div className="flex items-center gap-2">
                                      <button
                                        disabled={creditSalesPage === 1}
                                        onClick={() => setCreditSalesPage(p => Math.max(p - 1, 1))}
                                        className="touch-target inline-flex items-center justify-center p-2 rounded bg-surface hover:bg-surface-3 border border-border-default disabled:opacity-30"
                                      >
                                        <ChevronLeftIcon className="h-4 w-4" />
                                      </button>
                                      <button
                                        disabled={creditSalesPage === creditSalesPagination.totalPages}
                                        onClick={() => setCreditSalesPage(p => Math.min(p + 1, creditSalesPagination.totalPages))}
                                        className="touch-target inline-flex items-center justify-center p-2 rounded bg-surface hover:bg-surface-3 border border-border-default disabled:opacity-30"
                                      >
                                        <ChevronRightIcon className="h-4 w-4" />
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Footer Action Bar */}
                <div className="shrink-0 px-4 sm:px-6 py-4 border-t border-border-default bg-surface-2 flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-3">
                  <div className="text-xs text-text-secondary break-all">
                    ID: <span className="font-mono text-text-primary">{activeCustomer.id}</span>
                  </div>
                  <div className="flex flex-col-reverse sm:flex-row gap-2 sm:gap-3">
                    <button 
                      onClick={() => {
                        onClose();
                        navigate(`/pos?customerId=${encodeURIComponent(activeCustomer.id)}`);
                      }} 
                      className="min-h-[44px] w-full sm:w-auto px-4 py-2 rounded-xl bg-primary text-text-primary dark:text-surface font-semibold text-sm hover:bg-primary-hover transition-colors"
                    >
                      New Sale
                    </button>
                    <button 
                      onClick={onClose} 
                      className="min-h-[44px] w-full sm:w-auto px-4 py-2 rounded-xl border border-border-input text-text-primary text-sm hover:bg-surface-2 transition-colors"
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            </Transition.Child>
          </div>
        </div>
      </Transition>

      {/* Embedded SaleDetailModal for viewing order details */}
      {selectedSale && (
        <SaleDetailModal
          sale={selectedSale}
          isOpen={!!selectedSale}
          onClose={() => setSelectedSale(null)}
        />
      )}

      <CustomerCreditMpesaClaimModal
        isOpen={showMpesaClaimModal}
        customer={activeCustomer}
        account={creditAccount}
        onClose={() => setShowMpesaClaimModal(false)}
        onSuccess={() => {
          fetchCreditAccount(customer.id);
          fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
          fetchCreditRepayments(customer.id);
        }}
      />

      <CustomerCreditStatementModal
        isOpen={showCreditStatementModal}
        customer={activeCustomer}
        identity={businessIdentity}
        formatCurrency={formatCurrency}
        onClose={() => setShowCreditStatementModal(false)}
      />

      <CustomerWriteOffModal
        isOpen={showWriteOffModal}
        customer={activeCustomer}
        account={creditAccount}
        onClose={() => setShowWriteOffModal(false)}
        onSuccess={() => {
          fetchCreditAccount(customer.id);
          fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
          fetchCreditRepayments(customer.id);
        }}
      />

      <CustomerCreditRepaymentModal
        isOpen={showRepaymentModal}
        customer={activeCustomer}
        account={creditAccount}
        onClose={() => setShowRepaymentModal(false)}
        onSuccess={() => {
          fetchCreditAccount(customer.id);
          fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
          fetchCreditRepayments(customer.id);
        }}
      />

      <CustomerCreditInitModal
        isOpen={showInitCreditModal}
        customer={activeCustomer}
        onClose={() => setShowInitCreditModal(false)}
        onSuccess={() => {
          fetchCreditAccount(customer.id);
          fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
          fetchCreditRepayments(customer.id);
        }}
        onConflict={() => {
          fetchCreditAccount(customer.id);
          fetchCreditSales(customer.id, creditSalesPage, creditSalesFilter);
          fetchCreditRepayments(customer.id);
        }}
      />
    </>
  );
}
