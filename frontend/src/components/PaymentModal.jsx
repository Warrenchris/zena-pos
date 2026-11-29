import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useSelector } from 'react-redux';
import { prepareSalePayload } from '../sales/prepareSalePayload';
import {
  XMarkIcon,
  BanknotesIcon,
  CreditCardIcon,
  DevicePhoneMobileIcon,
  ArrowsRightLeftIcon,
  ExclamationTriangleIcon,
  UserIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  UserPlusIcon,
  CheckIcon
} from '@heroicons/react/24/outline';
import { withTrustedClick } from '../utils/securityUtils';
import useCurrency from '../hooks/useCurrency';
import { usePermissions } from '../hooks/usePermissions';
import api from '../services/api';
import { generateUUID } from '../utils/uuid';
import Button from './ui/Button';
import Badge from './ui/Badge';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';
import { calculateChange, roundToTwoDecimals, isCashPaymentValid, hasSubShillingFraction } from '../utils/changeCalculation';

export default function PaymentModal({
  isOpen,
  onClose,
  currentSale,
  onUpdateSale,
  onPayment,
  onPaymentSuccess,
  processingPayment,
  paymentError,
  setPaymentError
}) {
  const authUser = useSelector((state) => state.auth?.user);
  const reduxSettings = useSelector((state) => state.settings?.settings || {});
  const { format: formatCurrency, getCode: getMetadata } = useCurrency();
  const { hasPermission } = usePermissions();
  
  const [paymentStatus, setPaymentStatus] = useState('idle'); // idle, initiating, polling, redirected, failed
  const [mpesaPhone, setMpesaPhone] = useState(currentSale.customer?.phone || '');
  const [checkoutRequestId, setCheckoutRequestId] = useState(null);
  const [cardRef, setCardRef] = useState(null);
  const [cardUrl, setCardUrl] = useState(null);
  const [localError, setLocalError] = useState(null);
  const [creditAccount, setCreditAccount] = useState(null);
  const [creditAccountLoading, setCreditAccountLoading] = useState(false);
  const [creditAccountError, setCreditAccountError] = useState(null);
  const [creditDueDate, setCreditDueDate] = useState(currentSale.creditDueDate || '');

  useEffect(() => {
    setCreditDueDate(currentSale.creditDueDate || '');
  }, [currentSale.creditDueDate]);

  // C2B (direct pay) state
  const [mpesaMode, setMpesaMode] = useState('stk'); // 'stk' | 'c2b'
  const [c2bCode, setC2bCode] = useState('');
  const [c2bLookupResult, setC2bLookupResult] = useState(null); // found payment
  const [c2bLookupError, setC2bLookupError] = useState(null);
  const [c2bLookupLoading, setC2bLookupLoading] = useState(false);
  const [c2bUnclaimedPayments, setC2bUnclaimedPayments] = useState([]);
  const [c2bPollError, setC2bPollError] = useState(null);
  const [c2bClaiming, setC2bClaiming] = useState(false);
  const c2bPollRef = useRef(null);
  const splitMpesaIntervalsRef = useRef({});

  // Embedded Customer Capture in Checkout
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [customerSearchResults, setCustomerSearchResults] = useState([]);
  const [isSearchingCustomer, setIsSearchingCustomer] = useState(false);
  const [isEditingCustomer, setIsEditingCustomer] = useState(false);
  const [newCustomerData, setNewCustomerData] = useState({
    name: currentSale.customer?.name === WALK_IN_CUSTOMER_NAME ? '' : (currentSale.customer?.name || ''),
    phone: currentSale.customer?.phone || '',
    email: currentSale.customer?.email || '',
    location: currentSale.customer?.location || ''
  });

  // Debounced Customer Search in Checkout with AbortController
  useEffect(() => {
    if (!customerSearchQuery.trim()) {
      setCustomerSearchResults([]);
      setIsSearchingCustomer(false);
      return;
    }

    setIsSearchingCustomer(true);
    const abortController = new AbortController();

    const handler = setTimeout(async () => {
      try {
        const response = await api.get('/api/customers', {
          params: { search: customerSearchQuery },
          signal: abortController.signal
        });
        const fetched = response.data.customers || response.data || [];
        setCustomerSearchResults(fetched);
      } catch (err) {
        if (err.name === 'CanceledError' || err.name === 'AbortError' || err.code === 'ERR_CANCELED') {
          return;
        }
        console.error('Customer search error in checkout:', err);
        setCustomerSearchResults([]);
      } finally {
        if (!abortController.signal.aborted) {
          setIsSearchingCustomer(false);
        }
      }
    }, 300);

    return () => {
      clearTimeout(handler);
      abortController.abort();
    };
  }, [customerSearchQuery]);

  const handleSelectExistingCustomer = (c) => {
    onUpdateSale(prev => ({
      ...prev,
      customerId: c.id,
      customer: {
        id: c.id,
        name: c.name,
        phone: c.phone || '',
        email: c.email || '',
        location: c.location || ''
      }
    }));
    if (c.phone) {
      setMpesaPhone(c.phone);
    }
    setCustomerSearchQuery('');
    setCustomerSearchResults([]);
    setIsEditingCustomer(false);
  };

  const handleSaveNewCustomer = (e) => {
    if (e) e.preventDefault();
    const name = newCustomerData.name.trim() || WALK_IN_CUSTOMER_NAME;
    onUpdateSale(prev => ({
      ...prev,
      customerId: null,
      customer: {
        name,
        phone: newCustomerData.phone.trim(),
        email: newCustomerData.email.trim(),
        location: newCustomerData.location.trim()
      }
    }));
    if (newCustomerData.phone.trim()) {
      setMpesaPhone(newCustomerData.phone.trim());
    }
    setIsEditingCustomer(false);
  };

  const handleResetToWalkIn = () => {
    onUpdateSale(prev => ({
      ...prev,
      customerId: null,
      customer: {
        name: WALK_IN_CUSTOMER_NAME,
        phone: '',
        email: '',
        location: ''
      }
    }));
    setNewCustomerData({ name: '', phone: '', email: '', location: '' });
    setCustomerSearchQuery('');
    setCustomerSearchResults([]);
    setIsEditingCustomer(false);
  };

  const [splitLegs, setSplitLegs] = useState([
    { paymentMethod: 'cash', amount: '', gatewayRef: null, status: 'confirmed', checkoutRequestId: null, cardRef: null, localError: null },
    { paymentMethod: 'mpesa', amount: '', gatewayRef: null, status: 'idle', checkoutRequestId: null, cardRef: null, localError: null }
  ]);

  const updateSplitLeg = (index, updates) => {
    setSplitLegs(prev => prev.map((leg, i) => i === index ? { ...leg, ...updates } : leg));
  };

  const clearSplitLegInterval = (index) => {
    const interval = splitMpesaIntervalsRef.current[index];
    if (interval) clearInterval(interval);
    delete splitMpesaIntervalsRef.current[index];
  };

  const clearAllSplitLegIntervals = () => {
    Object.values(splitMpesaIntervalsRef.current).forEach(interval => clearInterval(interval));
    splitMpesaIntervalsRef.current = {};
  };

  const addSplitLeg = () => {
    if (splitLegs.length < 4) {
      setSplitLegs(prev => [...prev, { paymentMethod: 'cash', amount: '', gatewayRef: null, status: 'confirmed', checkoutRequestId: null, cardRef: null, localError: null }]);
    }
  };

  const removeSplitLeg = (index) => {
    if (splitLegs.length > 2) {
      clearAllSplitLegIntervals();
      setSplitLegs(prev => prev.filter((_, i) => i !== index));
    }
  };

  const handleLegMethodChange = (index, method) => {
    clearSplitLegInterval(index);
    const isCash = method === 'cash';
    const isCredit = method === 'credit';
    updateSplitLeg(index, {
      paymentMethod: method,
      gatewayRef: null,
      status: (isCash || isCredit) ? 'confirmed' : 'idle',
      checkoutRequestId: null,
      cardRef: null,
      localError: null
    });
  };

  const handleInitiateMpesaLeg = async (index, amount) => {
    clearSplitLegInterval(index);
    if (typeof navigator === 'undefined' || !navigator.onLine) {
      updateSplitLeg(index, { localError: 'An internet connection is required for M-Pesa.' });
      return;
    }
    if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      updateSplitLeg(index, { localError: 'Please enter a valid amount.' });
      return;
    }
    if (!mpesaPhone) {
      updateSplitLeg(index, { localError: 'Please enter a phone number.' });
      return;
    }

    updateSplitLeg(index, { status: 'initiating', localError: null });

    try {
      const orderId = 'ord-split-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
      const response = await api.post('/api/mpesa/initiate', {
        phone: mpesaPhone,
        amount: parseFloat(amount),
        orderId,
      });

      const { checkoutRequestId } = response.data;
      updateSplitLeg(index, { status: 'polling', checkoutRequestId });

      let attempts = 0;
      const maxAttempts = 30;

      const mpesaLegInterval = setInterval(async () => {
        attempts++;
        try {
          const statusRes = await api.get(`/api/mpesa/status/${checkoutRequestId}`);
          const { status, gatewayRef } = statusRes.data;

          if (status === 'confirmed') {
            clearSplitLegInterval(index);
            updateSplitLeg(index, { status: 'confirmed', gatewayRef: gatewayRef || 'CONFIRMED' });
          } else if (status === 'failed') {
            clearSplitLegInterval(index);
            updateSplitLeg(index, { status: 'failed', localError: 'Failed' });
          }
        } catch (pollErr) {
          console.error('M-Pesa polling error on split leg:', pollErr);
        }

        if (attempts >= maxAttempts) {
          clearSplitLegInterval(index);
          updateSplitLeg(index, { status: 'failed', localError: 'Timed out' });
        }
      }, 3000);
      splitMpesaIntervalsRef.current[index] = mpesaLegInterval;

    } catch (err) {
      console.error('M-Pesa split leg failed:', err);
      updateSplitLeg(index, { status: 'failed', localError: err.response?.data?.error || err.message || 'Failed' });
    }
  };

  const handleInitiateCardLeg = async (index, amount) => {
    if (typeof navigator === 'undefined' || !navigator.onLine) {
      updateSplitLeg(index, { localError: 'An internet connection is required for card payments.' });
      return;
    }
    if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      updateSplitLeg(index, { localError: 'Please enter a valid amount.' });
      return;
    }

    updateSplitLeg(index, { status: 'initiating', localError: null });

    try {
      const orderId = 'ord-split-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
      const response = await api.post('/api/card/initiate', {
        amount: parseFloat(amount),
        currency: 'KES',
        customerEmail: currentSale.customer?.email || 'customer@example.com',
        customerName: currentSale.customer?.name || WALK_IN_CUSTOMER_NAME,
        orderId,
      });

      const { paymentReference, redirectUrl } = response.data;
      updateSplitLeg(index, { status: 'redirected', cardRef: paymentReference });

      if (redirectUrl) {
        window.open(redirectUrl, '_blank', 'width=600,height=700');
      }
    } catch (err) {
      console.error('Card split leg failed:', err);
      updateSplitLeg(index, { status: 'failed', localError: err.response?.data?.error || err.message || 'Failed' });
    }
  };

  const handleVerifyCardLeg = async (index) => {
    const leg = splitLegs[index];
    if (!leg.cardRef) return;

    updateSplitLeg(index, { status: 'initiating', localError: null });

    try {
      const verifyRes = await api.post('/api/card/verify', { reference: leg.cardRef });
      const { verified } = verifyRes.data;

      if (verified) {
        updateSplitLeg(index, { status: 'confirmed', gatewayRef: leg.cardRef });
      } else {
        updateSplitLeg(index, { status: 'failed', localError: 'Not completed.' });
      }
    } catch (err) {
      console.error('Card verification failed on split leg:', err);
      updateSplitLeg(index, { status: 'failed', localError: err.response?.data?.error || err.message || 'Failed' });
    }
  };

  const handleSplitComplete = async () => {
    const sum = splitLegs.reduce((s, leg) => s + (parseFloat(leg.amount) || 0), 0);
    if (Math.abs(sum - currentSale.total) > 0.01) {
      setLocalError('Remaining balance must be exactly zero.');
      return;
    }

    const creditLegs = splitLegs.filter(leg => leg.paymentMethod === 'credit');
    if (creditLegs.length > 1 || (creditLegs.length === 1 && splitLegs.length < 2)) {
      setLocalError('A credit split must contain exactly one credit leg and at least one real payment leg.');
      return;
    }
    if (creditLegs.length === 1) {
      if (!canSellOnCredit) {
        setLocalError('Selling on credit requires the credit.sale permission. Ask an administrator.');
        return;
      }
      if (typeof navigator === 'undefined' || !navigator.onLine) {
        setLocalError('Credit sales require an internet connection and cannot be queued offline.');
        return;
      }
      if (!currentSale.customerId) {
        setLocalError('Select a registered customer before using credit.');
        return;
      }
      if (!creditAccount || creditAccount.status !== 'active') {
        setLocalError(creditAccountError || 'An active customer credit account is required.');
        return;
      }
      const creditValue = Number(creditLegs[0].amount);
      if (!Number.isFinite(creditValue) || creditValue <= 0 || creditValue > Number(creditAccount.availableCredit)) {
        setLocalError('The credit amount must be positive and within the customer available credit.');
        return;
      }
    }

    const unconfirmedLeg = splitLegs.find(leg => !['cash', 'credit'].includes(leg.paymentMethod) && !leg.gatewayRef);
    if (unconfirmedLeg) {
      setLocalError('All M-Pesa and Card legs must be confirmed.');
      return;
    }

    try {
      // A single manager credential authorizes every discount in this sale —
      // pulled from whichever discount (cart-level takes priority, else the
      // first item that needed approval) actually required it. Mirrors the
      // same aggregation used for single-payment sales in CashierDashboard.jsx.
      const cartDiscount = currentSale.manualDiscount || null;
      const approvalSource = (cartDiscount && cartDiscount.managerApprovalId)
        ? cartDiscount
        : currentSale.items.find(item => item.managerApprovalId);
      const managerApprovalId = approvalSource ? approvalSource.managerApprovalId : null;
      const managerPassword = approvalSource ? approvalSource.managerPassword : null;

      const splitIdempotencyKey = currentSale.idempotencyKey || generateUUID();
      if (!currentSale.idempotencyKey) {
        currentSale.idempotencyKey = splitIdempotencyKey;
      }

      const { salePayload, meta } = await prepareSalePayload({
        items: currentSale.items.map(item => ({
          productId: item.id || item.productId,
          quantity: item.quantity,
          price: item.price,
          discount: item.discount || 0,
          discountType: item.discountType || null,
          discountValue: item.discountValue || null,
          discountReason: item.discountReason || null
        })),
        total: parseFloat(currentSale.total),
        paymentMethod: 'split',
        paymentAmount: splitLegs.filter(leg => leg.paymentMethod !== 'credit').reduce((sum, leg) => sum + (parseFloat(leg.amount) || 0), 0),
        customerId: currentSale.customerId || null,
        customer: currentSale.customer,
        discount: cartDiscount ? cartDiscount.discountAmount : 0,
        discountType: cartDiscount ? cartDiscount.discountType : null,
        discountValue: cartDiscount ? cartDiscount.discountValue : null,
        discountReason: cartDiscount ? cartDiscount.discountReason : null,
        notes: currentSale.notes,
        managerApprovalId,
        managerPassword,
        payments: splitLegs.map(leg => ({
          paymentMethod: leg.paymentMethod,
          amount: parseFloat(leg.amount),
          ...(leg.gatewayRef ? { gatewayRef: leg.gatewayRef } : {})
        })),
        user: authUser,
        shopSettings: reduxSettings,
        receiptNumber: currentSale.receiptNumber,
        receiptToken: currentSale.receiptToken,
        idempotencyKey: splitIdempotencyKey,
        creditDueDate: creditLegs.length === 1 ? (creditDueDate || undefined) : undefined
      });

      currentSale.receiptNumber = meta.receiptNumber;
      currentSale.receiptToken = meta.receiptToken;

      const response = await api.post('/api/sales/split', salePayload, {
        headers: { 'Idempotency-Key': meta.idempotencyKey }
      });

      onPaymentSuccess({
        ...response.data,
        receiptNumber: meta.receiptNumber,
        receiptToken: meta.receiptToken,
        cashierName: meta.cashierName,
        taxAmount: meta.taxAmount,
        taxRate: meta.taxRate,
        taxInclusive: meta.taxInclusive,
        changeAmount: meta.changeAmount
      });
    } catch (err) {
      console.error('Split sale submission failed:', err);
      setLocalError(err.response?.data?.error || err.message || 'Failed to submit split sale.');
    }
  };

  useEffect(() => {
    if (currentSale.customer?.phone) {
      setMpesaPhone(currentSale.customer.phone);
    }
  }, [currentSale.customer?.phone]);

  useEffect(() => {
    if (!isOpen) clearAllSplitLegIntervals();
    return () => {
      if (window.mpesaInterval) {
        clearInterval(window.mpesaInterval);
      }
      clearAllSplitLegIntervals();
    };
  }, [isOpen]);

  const isMpesa = currentSale.paymentMethod === 'mobile';
  const isSplit = currentSale.paymentMethod === 'split';
  const isCredit = currentSale.paymentMethod === 'credit';
  const hasCreditSplitLeg = isSplit && splitLegs.some(leg => leg.paymentMethod === 'credit');
  const requiresCreditAccount = isCredit || hasCreditSplitLeg;
  const canSellOnCredit = hasPermission('credit.sale');
  const creditAmount = isCredit
    ? Number(currentSale.total || 0)
    : splitLegs.filter(leg => leg.paymentMethod === 'credit').reduce((sum, leg) => sum + (Number(leg.amount) || 0), 0);

  useEffect(() => {
    if (!isOpen || !requiresCreditAccount) {
      setCreditAccount(null);
      setCreditAccountError(null);
      setCreditAccountLoading(false);
      return undefined;
    }

    if (!currentSale.customerId) {
      setCreditAccount(null);
      setCreditAccountError('Select a registered customer to use credit.');
      setCreditAccountLoading(false);
      return undefined;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setCreditAccount(null);
      setCreditAccountError('Credit account details require an internet connection.');
      setCreditAccountLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    setCreditAccount(null);
    setCreditAccountLoading(true);
    setCreditAccountError(null);
    api.get(`/api/customers/${currentSale.customerId}/credit-account`, { signal: controller.signal })
      .then(response => setCreditAccount(response.data?.account || null))
      .catch(error => {
        if (error.name === 'CanceledError' || error.name === 'AbortError' || error.code === 'ERR_CANCELED') return;
        setCreditAccount(null);
        setCreditAccountError(error.response?.status === 404
          ? 'This customer has no credit account yet. Ask an authorized manager to establish one.'
          : (error.response?.data?.error || 'Could not load this customer credit account.'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setCreditAccountLoading(false);
      });

    return () => controller.abort();
  }, [isOpen, requiresCreditAccount, currentSale.customerId]);

  // ── C2B polling hooks (must remain above early return for React hook rules) ─
  const c2bFetchUnclaimed = useCallback(async () => {
    try {
      const res = await api.get('/api/mpesa/c2b/payments/unclaimed');
      setC2bUnclaimedPayments(res.data.payments || []);
      setC2bPollError(null);
    } catch (err) {
      if (err.response?.status !== 401) {
        setC2bPollError('Could not fetch recent payments.');
      }
    }
  }, []);

  useEffect(() => {
    if (isOpen && isMpesa && mpesaMode === 'c2b') {
      c2bFetchUnclaimed();
      c2bPollRef.current = setInterval(c2bFetchUnclaimed, 5000);
    }
    return () => {
      if (c2bPollRef.current) {
        clearInterval(c2bPollRef.current);
        c2bPollRef.current = null;
      }
    };
  }, [isOpen, isMpesa, mpesaMode, c2bFetchUnclaimed]);

  if (!isOpen) return null;

  const handleAmountChange = (value) => {
    if (value === '' || (!isNaN(value) && parseFloat(value) >= 0)) {
      onUpdateSale(prev => ({ ...prev, paymentAmount: value }));
      setPaymentError(null);
      setLocalError(null);
    }
  };

  const handleMpesaPay = async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setLocalError('Network connection is required for M-Pesa. Please switch to Cash or wait for connection.');
      return;
    }

    if (!mpesaPhone) {
      setLocalError('Please enter a valid phone number.');
      return;
    }

    setPaymentStatus('initiating');
    setLocalError(null);
    setPaymentError(null);

    try {
      const orderId = 'ord-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
      const saleData = {
        items: currentSale.items.map(item => ({
          productId: item.id,
          quantity: item.quantity,
          price: item.price
        })),
        total: parseFloat(currentSale.total),
        paymentMethod: 'mobile',
        paymentAmount: parseFloat(currentSale.total),
        customer: {
          name: currentSale.customer?.name,
          phone: mpesaPhone,
          email: currentSale.customer?.email,
          location: currentSale.customer?.location
        },
        customerId: currentSale.customerId || null,
        notes: currentSale.notes
      };

      const response = await api.post('/api/mpesa/initiate', {
        phone: mpesaPhone,
        amount: currentSale.total,
        orderId,
        saleData
      });

      const { checkoutRequestId } = response.data;
      setCheckoutRequestId(checkoutRequestId);
      setPaymentStatus('polling');

      let attempts = 0;
      const maxAttempts = 30;

      if (window.mpesaInterval) {
        clearInterval(window.mpesaInterval);
      }

      window.mpesaInterval = setInterval(async () => {
        attempts++;
        try {
          const statusRes = await api.get(`/api/mpesa/status/${checkoutRequestId}`);
          const { status, saleId } = statusRes.data;

          if (status === 'confirmed') {
            clearInterval(window.mpesaInterval);
            setPaymentStatus('idle');
            onPaymentSuccess({ id: saleId || 'latest' });
          } else if (status === 'failed') {
            clearInterval(window.mpesaInterval);
            setPaymentStatus('failed');
            setLocalError('M-Pesa payment was declined or cancelled by the user.');
          }
        } catch (pollErr) {
          console.error('M-Pesa polling error:', pollErr);
        }

        if (attempts >= maxAttempts) {
          clearInterval(window.mpesaInterval);
          setPaymentStatus('failed');
          setLocalError('Payment request timed out. Please try again.');
        }
      }, 3000);

    } catch (err) {
      console.error('M-Pesa initiation failed:', err);
      setPaymentStatus('failed');
      setLocalError(err.response?.data?.error || err.message || 'Failed to send M-Pesa STK Push.');
    }
  };

  const handleCardPay = async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setLocalError('Network connection is required for Card payments. Please switch to Cash or wait for connection.');
      return;
    }

    setPaymentStatus('initiating');
    setLocalError(null);
    setPaymentError(null);

    try {
      const orderId = 'ord-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
      const saleData = {
        items: currentSale.items.map(item => ({
          productId: item.id,
          quantity: item.quantity,
          price: item.price
        })),
        total: parseFloat(currentSale.total),
        paymentMethod: 'card',
        paymentAmount: parseFloat(currentSale.total),
        customer: {
          name: currentSale.customer?.name,
          phone: currentSale.customer?.phone || mpesaPhone,
          email: currentSale.customer?.email,
          location: currentSale.customer?.location
        },
        customerId: currentSale.customerId || null,
        notes: currentSale.notes
      };

      const response = await api.post('/api/card/initiate', {
        amount: currentSale.total,
        currency: 'KES',
        customerEmail: currentSale.customer?.email || 'customer@example.com',
        customerName: currentSale.customer?.name || WALK_IN_CUSTOMER_NAME,
        orderId,
        saleData
      });

      const { paymentReference, redirectUrl } = response.data;
      setCardRef(paymentReference);
      setCardUrl(redirectUrl);
      setPaymentStatus('redirected');

      if (redirectUrl) {
        window.open(redirectUrl, '_blank', 'width=600,height=700');
      }
    } catch (err) {
      console.error('Card payment initiation failed:', err);
      setPaymentStatus('failed');
      setLocalError(err.response?.data?.error || err.message || 'Failed to initiate card payment.');
    }
  };

  const handleVerifyCardPayment = async () => {
    if (!cardRef) return;
    setPaymentStatus('initiating');
    setLocalError(null);

    try {
      const verifyRes = await api.post('/api/card/verify', { reference: cardRef });
      const { verified, sale } = verifyRes.data;

      if (verified) {
        setPaymentStatus('idle');
        onPaymentSuccess(sale || { id: 'latest' });
      } else {
        setPaymentStatus('failed');
        setLocalError('Payment has not been completed or was declined.');
      }
    } catch (err) {
      console.error('Card verification failed:', err);
      setPaymentStatus('failed');
      setLocalError(err.response?.data?.error || err.message || 'Verification failed.');
    }
  };

  const handleCancelPayment = () => {
    if (window.mpesaInterval) {
      clearInterval(window.mpesaInterval);
    }
    setPaymentStatus('idle');
    setLocalError(null);
    setPaymentError(null);
  };

  const handleC2bLookup = async () => {
    const code = c2bCode.trim().toUpperCase();
    if (!code) return;
    setC2bLookupLoading(true);
    setC2bLookupError(null);
    setC2bLookupResult(null);
    try {
      const res = await api.get(`/api/mpesa/c2b/payments/lookup/${encodeURIComponent(code)}`);
      setC2bLookupResult(res.data.payment);
    } catch (err) {
      setC2bLookupError(err.response?.data?.error || 'Payment not found.');
    } finally {
      setC2bLookupLoading(false);
    }
  };

  const handleC2bClaim = async (transactionId, amount) => {
    setC2bClaiming(true);
    setLocalError(null);
    try {
      const saleData = {
        items: currentSale.items.map(item => ({
          productId: item.id,
          quantity: item.quantity,
          price: item.price
        })),
        total: parseFloat(currentSale.total),
        paymentMethod: 'mobile',
        paymentAmount: parseFloat(amount),
        customer: {
          name: currentSale.customer?.name,
          phone: currentSale.customer?.phone || mpesaPhone,
          email: currentSale.customer?.email,
          location: currentSale.customer?.location
        },
        customerId: currentSale.customerId || null,
        notes: currentSale.notes
      };

      const res = await api.post(`/api/mpesa/c2b/payments/${encodeURIComponent(transactionId)}/claim`, {
        expectedAmount: parseFloat(currentSale.total),
        saleData
      });

      onPaymentSuccess({ id: res.data.saleId || 'latest' });
    } catch (err) {
      setLocalError(err.response?.data?.error || err.message || 'Failed to claim payment.');
    } finally {
      setC2bClaiming(false);
    }
  };

  const isCash = currentSale.paymentMethod === 'cash';
  const isCard = currentSale.paymentMethod === 'card';
  const sumLegs = splitLegs.reduce((sum, leg) => sum + (parseFloat(leg.amount) || 0), 0);
  const remainingBalance = currentSale.total - sumLegs;
  const splitCreditLegs = splitLegs.filter(leg => leg.paymentMethod === 'credit');
  const splitRealLegs = splitLegs.filter(leg => leg.paymentMethod !== 'credit');
  const allLegsConfirmed = splitLegs.every(leg => leg.paymentMethod === 'cash' || leg.paymentMethod === 'credit' || Boolean(leg.gatewayRef));
  const creditAccountValid = Boolean(creditAccount && creditAccount.status === 'active' && Number(creditAccount.availableCredit) >= creditAmount && currentSale.customerId);
  const creditCheckoutValid = !requiresCreditAccount || (
    canSellOnCredit && typeof navigator !== 'undefined' && navigator.onLine &&
    creditAccountValid && creditAmount > 0 &&
    (!creditDueDate || /^\d{4}-\d{2}-\d{2}$/.test(creditDueDate))
  );
  const canSubmitSplit = Math.abs(remainingBalance) < 0.01 && allLegsConfirmed && splitLegs.length >= 2 &&
    (!hasCreditSplitLeg || (splitCreditLegs.length === 1 && splitRealLegs.length >= 1 && creditCheckoutValid));

  const enteredAmount = parseFloat(currentSale.paymentAmount || 0);
  const changeDue = Math.max(0, enteredAmount - currentSale.total);

  return (
    <div 
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center z-50 p-3 sm:p-4 animate-fadeIn"
      onClick={withTrustedClick(onClose)}
    >
      <div 
        role="dialog"
        aria-modal="true"
        aria-labelledby="payment-modal-title"
        className="bg-surface border border-border-default rounded-2xl sm:rounded-3xl shadow-2xl w-full min-w-0 max-w-xl flex flex-col min-h-0 max-h-[calc(100dvh-1.5rem)] sm:max-h-[90dvh] overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header Bar */}
        <div className="shrink-0 flex items-center justify-between gap-3 border-b border-border-default px-4 py-3 sm:px-6 sm:py-4">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-primary/10 text-primary">
              <BanknotesIcon className="h-6 w-6" />
            </div>
            <div>
              <h3 id="payment-modal-title" className="text-h3 font-bold text-text-primary">Complete Payment</h3>
              <p className="text-caption text-text-muted">Select method and verify transaction amount</p>
            </div>
          </div>
          <button
            type="button"
            onClick={withTrustedClick(onClose)}
            disabled={paymentStatus === 'initiating' || paymentStatus === 'polling'}
            aria-label="Close payment modal"
            className="touch-target inline-flex shrink-0 items-center justify-center p-2.5 text-text-muted hover:text-text-primary hover:bg-surface-2 rounded-xl transition-colors disabled:opacity-30"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        <div data-testid="payment-modal-body" className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5 sm:px-6 sm:py-4 space-y-4">
        {/* Top Summary Banner: Total Due */}
        <div className="min-w-0 p-3.5 bg-surface-2/40 border border-border-default rounded-2xl flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-caption font-semibold text-text-muted uppercase tracking-wider">Total Due</span>
            <p className="text-xl sm:text-h2 font-extrabold text-primary leading-tight break-words">{formatCurrency(currentSale.total)}</p>
          </div>
          <div className="min-w-0 text-left sm:text-right">
            <span className="text-caption font-semibold text-text-muted uppercase tracking-wider">Items in Order</span>
            <p className="text-body font-bold text-text-primary">{currentSale.items?.length || 0} product(s)</p>
          </div>
        </div>

        {/* Customer Account & Details Section (Captured in Checkout) */}
        <div className="bg-surface-2/40 border border-border-default rounded-2xl p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center space-x-2">
              <UserIcon className="h-4 w-4 text-text-muted" />
              <span className="text-caption font-semibold text-text-secondary uppercase tracking-wider">
                Customer Details
              </span>
            </div>
            {!isEditingCustomer && (
              <button
                type="button"
                onClick={() => {
                  setNewCustomerData({
                    name: currentSale.customer?.name === WALK_IN_CUSTOMER_NAME ? '' : (currentSale.customer?.name || ''),
                    phone: currentSale.customer?.phone || '',
                    email: currentSale.customer?.email || '',
                    location: currentSale.customer?.location || ''
                  });
                  setIsEditingCustomer(true);
                }}
                className="inline-flex items-center min-h-[44px] text-[11px] font-semibold text-primary hover:underline flex items-center space-x-1"
              >
                <PencilSquareIcon className="h-3.5 w-3.5" />
                <span>{currentSale.customer?.name === WALK_IN_CUSTOMER_NAME ? '+ Add / Search Customer' : 'Change'}</span>
              </button>
            )}
          </div>

          {!isEditingCustomer ? (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-surface p-2.5 rounded-xl border border-border-default">
              <div className="min-w-0">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-small font-bold text-text-primary truncate">
                    {currentSale.customer?.name || WALK_IN_CUSTOMER_NAME}
                  </span>
                  {currentSale.customerId ? (
                    <Badge variant="success" size="sm">Member</Badge>
                  ) : currentSale.customer?.name !== WALK_IN_CUSTOMER_NAME ? (
                    <Badge variant="primary" size="sm">New</Badge>
                  ) : (
                    <Badge variant="default" size="sm">Walk-in</Badge>
                  )}
                </div>
                {(currentSale.customer?.phone || currentSale.customer?.email || currentSale.customer?.location) && (
                  <p className="text-caption text-text-muted mt-0.5 break-words">
                    {currentSale.customer?.phone}
                    {currentSale.customer?.email ? ` • ${currentSale.customer.email}` : ''}
                    {currentSale.customer?.location ? ` • 📍 ${currentSale.customer.location}` : ''}
                  </p>
                )}
              </div>
              {currentSale.customer?.name !== WALK_IN_CUSTOMER_NAME && (
                <button
                  type="button"
                  onClick={handleResetToWalkIn}
                  className="inline-flex items-center min-h-[44px] text-caption text-danger hover:underline font-semibold ml-2 shrink-0"
                >
                  Reset to Walk-in
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3 pt-1 animate-fadeIn">
              {/* Search Database */}
              <div className="relative">
                <input
                  type="search"
                  placeholder="Search existing customer by name, phone, or email..."
                  value={customerSearchQuery}
                  onChange={(e) => setCustomerSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 bg-surface text-text-primary border border-border-default rounded-xl text-small focus:ring-2 focus:ring-primary/30"
                  autoFocus
                />
                <MagnifyingGlassIcon className="h-4 w-4 text-text-muted absolute left-3 top-1/2 -translate-y-1/2" />

                {/* Search Dropdown Results */}
                {customerSearchResults.length > 0 && (
                  <div className="absolute left-0 right-0 z-50 max-h-44 overflow-y-auto bg-surface border border-border-default rounded-xl shadow-2xl divide-y divide-border-default mt-1">
                    {customerSearchResults.map((c) => (
                      <div
                        key={c.id}
                        onClick={() => handleSelectExistingCustomer(c)}
                        className="p-2.5 hover:bg-surface-2 cursor-pointer transition-colors flex justify-between items-center text-small"
                      >
                        <div>
                          <p className="font-bold text-text-primary">{c.name}</p>
                          <p className="text-caption text-text-muted">{c.phone || 'No phone'} • {c.email || 'No email'}</p>
                        </div>
                        <Badge variant="success" size="sm">Points: {c.loyaltyPoints || 0}</Badge>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Or Quick Manual Form */}
              <div className="space-y-2 border-t border-border-default pt-2">
                <p className="text-[11px] font-semibold text-text-muted uppercase">Or enter new customer info:</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    placeholder="Customer Name *"
                    value={newCustomerData.name}
                    onChange={(e) => setNewCustomerData(prev => ({ ...prev, name: e.target.value }))}
                    className="p-2 bg-surface border border-border-default text-text-primary rounded-xl text-small focus:ring-2 focus:ring-primary/30"
                  />
                  <input
                    type="tel"
                    placeholder="Phone Number"
                    value={newCustomerData.phone}
                    onChange={(e) => setNewCustomerData(prev => ({ ...prev, phone: e.target.value }))}
                    className="p-2 bg-surface border border-border-default text-text-primary rounded-xl text-small focus:ring-2 focus:ring-primary/30"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="email"
                    placeholder="Email Address (optional)"
                    value={newCustomerData.email}
                    onChange={(e) => setNewCustomerData(prev => ({ ...prev, email: e.target.value }))}
                    className="p-2 bg-surface border border-border-default text-text-primary rounded-xl text-small focus:ring-2 focus:ring-primary/30"
                  />
                  <input
                    type="text"
                    placeholder="Location / Area (optional)"
                    value={newCustomerData.location}
                    onChange={(e) => setNewCustomerData(prev => ({ ...prev, location: e.target.value }))}
                    className="p-2 bg-surface border border-border-default text-text-primary rounded-xl text-small focus:ring-2 focus:ring-primary/30"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsEditingCustomer(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={handleSaveNewCustomer}
                >
                  Save Customer Details
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Payment Methods Selector */}
        <div className="space-y-1.5">
          <label className="block text-caption font-semibold text-text-secondary uppercase tracking-wider">Payment Method</label>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <button
              type="button"
              aria-pressed={isCash}
              disabled={paymentStatus !== 'idle' && paymentStatus !== 'failed'}
              onClick={withTrustedClick(() => {
                onUpdateSale(prev => ({ ...prev, paymentMethod: 'cash' }));
                handleCancelPayment();
              })}
              className={`min-h-[52px] p-2.5 rounded-xl border transition-all flex flex-col items-center justify-center space-y-1 disabled:opacity-40 ${
                isCash
                  ? 'border-primary bg-primary/10 text-primary shadow-2xs font-bold'
                  : 'border-border-default bg-surface text-text-secondary hover:border-primary/40'
              }`}
            >
              <BanknotesIcon className="h-5 w-5" />
              <span className="text-caption font-semibold">Cash</span>
            </button>
            
            <button
              type="button"
              aria-pressed={isCard}
              disabled={paymentStatus !== 'idle' && paymentStatus !== 'failed'}
              onClick={withTrustedClick(() => {
                onUpdateSale(prev => ({ ...prev, paymentMethod: 'card' }));
                handleCancelPayment();
              })}
              className={`min-h-[52px] p-2.5 rounded-xl border transition-all flex flex-col items-center justify-center space-y-1 disabled:opacity-40 ${
                isCard
                  ? 'border-primary bg-primary/10 text-primary shadow-2xs font-bold'
                  : 'border-border-default bg-surface text-text-secondary hover:border-primary/40'
              }`}
            >
              <CreditCardIcon className="h-5 w-5" />
              <span className="text-caption font-semibold">Card</span>
            </button>
            
            <button
              type="button"
              aria-pressed={isMpesa}
              disabled={paymentStatus !== 'idle' && paymentStatus !== 'failed'}
              onClick={withTrustedClick(() => {
                onUpdateSale(prev => ({ ...prev, paymentMethod: 'mobile' }));
                handleCancelPayment();
              })}
              className={`min-h-[52px] p-2.5 rounded-xl border transition-all flex flex-col items-center justify-center space-y-1 disabled:opacity-40 ${
                isMpesa
                  ? 'border-primary bg-primary/10 text-primary shadow-2xs font-bold'
                  : 'border-border-default bg-surface text-text-secondary hover:border-primary/40'
              }`}
            >
              <DevicePhoneMobileIcon className="h-5 w-5" />
              <span className="text-caption font-semibold">M-PESA</span>
            </button>

            <button
              type="button"
              aria-pressed={isSplit}
              disabled={paymentStatus !== 'idle' && paymentStatus !== 'failed'}
              onClick={withTrustedClick(() => {
                onUpdateSale(prev => ({ ...prev, paymentMethod: 'split' }));
                handleCancelPayment();
              })}
              className={`min-h-[52px] p-2.5 rounded-xl border transition-all flex flex-col items-center justify-center space-y-1 disabled:opacity-40 ${
                isSplit
                  ? 'border-primary bg-primary/10 text-primary shadow-2xs font-bold'
                  : 'border-border-default bg-surface text-text-secondary hover:border-primary/40'
              }`}
            >
              <ArrowsRightLeftIcon className="h-5 w-5" />
              <span className="text-caption font-semibold">Split</span>
            </button>
            <button
              type="button"
              aria-pressed={isCredit}
              disabled={(paymentStatus !== 'idle' && paymentStatus !== 'failed') || !canSellOnCredit}
              title={!canSellOnCredit ? 'Selling on credit requires the credit.sale permission. Ask an administrator.' : 'Sell on customer credit'}
              onClick={withTrustedClick(() => {
                if (typeof navigator !== 'undefined' && !navigator.onLine) {
                  setLocalError('Credit sales require an internet connection.');
                  return;
                }
                onUpdateSale(prev => ({ ...prev, paymentMethod: 'credit', paymentAmount: 0 }));
                setLocalError(null);
                handleCancelPayment();
              })}
              className={`min-h-[52px] p-2.5 rounded-xl border transition-all flex flex-col items-center justify-center space-y-1 disabled:opacity-40 ${
                isCredit
                  ? 'border-primary bg-primary/10 text-primary shadow-2xs font-bold'
                  : 'border-border-default bg-surface text-text-secondary hover:border-primary/40'
              }`}
            >
              <CreditCardIcon className="h-5 w-5" />
              <span className="text-caption font-semibold">Credit</span>
            </button>
          </div>
        </div>

        {requiresCreditAccount && (
          <div className="space-y-3 rounded-xl border border-border-default bg-surface-2/40 p-3" data-testid="credit-checkout-panel">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-small font-bold text-text-primary">Customer credit account</h4>
              {creditAccountLoading && <span className="text-caption text-text-muted">Loading…</span>}
            </div>
            {!currentSale.customerId && <p className="text-caption text-danger">Select a registered customer. Walk-in and newly entered customers cannot use credit.</p>}
            {creditAccountError && <p role="alert" className="text-caption text-danger">{creditAccountError}</p>}
            {creditAccount && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-caption">
                <div><span className="text-text-muted block">Credit limit</span><strong className="text-text-primary">{formatCurrency(creditAccount.creditLimit)}</strong></div>
                <div><span className="text-text-muted block">Outstanding</span><strong className="text-text-primary">{formatCurrency(creditAccount.currentBalance)}</strong></div>
                <div><span className="text-text-muted block">Available</span><strong className="text-text-primary">{formatCurrency(creditAccount.availableCredit)}</strong></div>
                <div><span className="text-text-muted block">Terms</span><strong className="text-text-primary">{creditAccount.paymentTermsDays} days</strong></div>
              </div>
            )}
            {creditAccount && creditAccount.status !== 'active' && <p className="text-caption text-danger">This credit account is {creditAccount.status} and cannot be used.</p>}
            {creditAccount && creditAmount > Number(creditAccount.availableCredit) && <p className="text-caption text-danger">Credit amount exceeds available credit by {formatCurrency(creditAmount - Number(creditAccount.availableCredit))}.</p>}
            <div className="space-y-1">
              <label htmlFor="credit-due-date" className="block text-caption font-semibold text-text-secondary">Due date (optional)</label>
              <input id="credit-due-date" type="date" value={creditDueDate} onChange={event => {
                setCreditDueDate(event.target.value);
                onUpdateSale(prev => ({ ...prev, creditDueDate: event.target.value }));
              }} className="w-full sm:max-w-xs min-h-[42px] rounded-lg border border-border-default bg-surface px-3 text-small text-text-primary" />
              <p className="text-caption text-text-muted">Leave blank to use the account payment terms.</p>
            </div>
          </div>
        )}

        {/* Dynamic Payment State Indicator */}
        {paymentStatus !== 'idle' && (
          <div role="status" aria-live="polite" className="min-w-0 p-3 bg-primary/10 border border-primary/30 rounded-xl flex flex-col items-center justify-center text-center space-y-2">
            {(paymentStatus === 'initiating' || paymentStatus === 'polling') && (
              <div className="w-8 h-8 border-3 border-primary border-t-transparent rounded-full animate-spin"></div>
            )}
            
            <div className="text-caption font-medium text-text-primary break-words">
              {paymentStatus === 'initiating' && 'Connecting to payment gateway...'}
              {paymentStatus === 'polling' && `STK push sent to ${mpesaPhone}. Waiting for PIN approval...`}
              {paymentStatus === 'redirected' && 'Opening secure payment gateway window...'}
              {paymentStatus === 'failed' && 'Transaction was unsuccessful.'}
            </div>

            {paymentStatus === 'redirected' && (
              <div className="flex flex-col sm:flex-row gap-2 w-full pt-1">
                <Button variant="outline" size="sm" className="flex-1" onClick={() => window.open(cardUrl, '_blank', 'width=600,height=700')}>
                  Re-open Gateway
                </Button>
                <Button variant="primary" size="sm" className="flex-1" onClick={handleVerifyCardPayment}>
                  Verify Payment
                </Button>
              </div>
            )}

            {(paymentStatus === 'polling' || paymentStatus === 'redirected' || paymentStatus === 'failed') && (
              <button
                type="button"
                onClick={handleCancelPayment}
                className="inline-flex items-center min-h-[44px] text-caption text-danger hover:underline font-semibold"
              >
                Cancel / Change Method
              </button>
            )}
          </div>
        )}

        {/* CASH PAYMENT MODE CONTENT */}
        {isCash && (
          <div className="space-y-3 pt-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* Amount Input */}
              <div className="space-y-1">
                <label htmlFor="cash-amount-received" className="block text-caption font-semibold text-text-secondary">Amount Received</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 transform -translate-y-1/2 text-text-muted font-bold text-small">
                    {getMetadata()?.symbol || 'KSh'}
                  </span>
                  <input
                    id="cash-amount-received"
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    value={currentSale.paymentAmount}
                    onChange={(e) => handleAmountChange(e.target.value)}
                    className="w-full p-2.5 pl-11 bg-surface border border-border-default text-text-primary font-bold text-h3 rounded-xl focus:ring-2 focus:ring-primary/30 focus:border-primary transition-all"
                    placeholder="0.00"
                    autoFocus
                  />
                </div>
              </div>

              {/* Realtime Change Calculation Box */}
              <div className="p-3 bg-surface-2/40 border border-border-default rounded-xl flex flex-col justify-between">
                <div className="flex justify-between items-center text-caption text-text-secondary">
                  <span>Balance / Return:</span>
                  <span>{formatCurrency(currentSale.total)}</span>
                </div>
                <div className="flex flex-wrap justify-between items-center gap-1 pt-1 border-t border-border-default">
                  <span className="text-small font-bold text-text-primary">
                    {enteredAmount >= currentSale.total ? 'Change Due' : 'Shortage'}
                  </span>
                  <span className={`text-xl sm:text-h2 font-extrabold break-words ${enteredAmount >= currentSale.total ? 'text-success' : 'text-danger'}`}>
                    {formatCurrency(changeDue)}
                  </span>
                </div>
              </div>
            </div>

            {/* Compact Quick Preset Amount Buttons */}
            <div>
              <span className="block text-caption font-semibold text-text-muted mb-1.5 uppercase tracking-wider">Quick Presets</span>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 sm:gap-1.5">
                {[10, 20, 50, 100, 200, 500].map(amount => (
                  <button
                    key={amount}
                    type="button"
                    onClick={withTrustedClick(() => {
                      onUpdateSale(prev => ({ ...prev, paymentAmount: amount.toString() }));
                      setPaymentError(null);
                      setLocalError(null);
                    })}
                    className="min-h-[44px] whitespace-nowrap py-1.5 px-1 bg-surface border border-border-default rounded-lg text-caption font-semibold text-text-secondary hover:border-primary hover:text-primary hover:bg-primary/5 transition-all text-center sm:min-h-0"
                  >
                    {formatCurrency(amount)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* M-PESA PAYMENT SECTION */}
        {isMpesa && (paymentStatus === 'idle' || paymentStatus === 'failed') && (
          <div className="space-y-3 pt-1">
            {/* Mode Toggle: STK Push vs Direct Paybill/Till */}
            <div className="flex rounded-xl bg-surface-2 p-1 border border-border-default">
              <button
                type="button"
                onClick={() => {
                  setMpesaMode('stk');
                  setLocalError(null);
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg text-caption font-semibold transition-all ${
                  mpesaMode === 'stk'
                    ? 'bg-surface text-primary shadow-xs font-bold'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                STK Push (Prompt Phone)
              </button>
              <button
                type="button"
                onClick={() => {
                  setMpesaMode('c2b');
                  setLocalError(null);
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg text-caption font-semibold transition-all flex items-center justify-center gap-1.5 ${
                  mpesaMode === 'c2b'
                    ? 'bg-surface text-primary shadow-xs font-bold'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                <span>Direct Pay (Till / Paybill)</span>
                {c2bUnclaimedPayments.length > 0 && (
                  <span className="px-1.5 py-0.5 bg-success text-white rounded-full text-[10px] font-bold">
                    {c2bUnclaimedPayments.length}
                  </span>
                )}
              </button>
            </div>

            {mpesaMode === 'stk' ? (
              <div className="space-y-1">
                <label htmlFor="mpesa-phone-number" className="block text-caption font-semibold text-text-secondary">M-Pesa Phone Number</label>
                <input
                  id="mpesa-phone-number"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  value={mpesaPhone}
                  onChange={(e) => {
                    setMpesaPhone(e.target.value);
                    setLocalError(null);
                  }}
                  placeholder="e.g. 254712345678"
                  className="w-full min-h-[44px] min-w-0 p-2.5 bg-surface border border-border-default text-text-primary text-body font-mono rounded-xl focus:ring-2 focus:ring-primary/30"
                  autoFocus
                />
              </div>
            ) : (
              <div className="space-y-3">
                {/* Manual Code Lookup */}
                <div className="space-y-1.5">
                  <label htmlFor="c2b-mpesa-code" className="block text-caption font-semibold text-text-secondary">
                    Enter M-Pesa Receipt Code
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="c2b-mpesa-code"
                      type="text"
                      value={c2bCode}
                      onChange={(e) => {
                        setC2bCode(e.target.value.toUpperCase());
                        setC2bLookupError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleC2bLookup();
                        }
                      }}
                      placeholder="e.g. UKLIR32H5Q"
                      className="flex-1 min-h-[44px] uppercase p-2.5 bg-surface border border-border-default text-text-primary font-mono font-bold rounded-xl focus:ring-2 focus:ring-primary/30"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={c2bLookupLoading}
                      onClick={handleC2bLookup}
                      className="shrink-0 px-4"
                    >
                      <MagnifyingGlassIcon className="h-4 w-4 mr-1" />
                      Find
                    </Button>
                  </div>
                  {c2bLookupError && (
                    <p className="text-caption text-danger">{c2bLookupError}</p>
                  )}
                </div>

                {/* Verified Code Result Card */}
                {c2bLookupResult && (
                  <div className="p-3 bg-success/10 border border-success/30 rounded-xl flex items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <CheckIcon className="h-4 w-4 text-success shrink-0" />
                        <span className="font-mono font-bold text-text-primary text-small">
                          {c2bLookupResult.transactionId}
                        </span>
                        <Badge variant="success" size="sm">Verified</Badge>
                      </div>
                      <p className="text-caption text-text-muted mt-0.5">
                        Amount: <strong className="text-success">{formatCurrency(c2bLookupResult.amount)}</strong>
                        {c2bLookupResult.firstName && ` • ${c2bLookupResult.firstName} ${c2bLookupResult.lastName || ''}`}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={c2bClaiming}
                      onClick={() => handleC2bClaim(c2bLookupResult.transactionId, c2bLookupResult.amount)}
                    >
                      Apply & Settle
                    </Button>
                  </div>
                )}

                {/* Live Recent Unclaimed Payments Feed */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-caption text-text-secondary">
                    <span className="font-semibold uppercase tracking-wider text-[11px]">
                      Recent Direct Payments (Last 15 min)
                    </span>
                    <button
                      type="button"
                      onClick={c2bFetchUnclaimed}
                      className="text-primary hover:underline text-[11px] font-semibold"
                    >
                      Refresh
                    </button>
                  </div>

                  {c2bUnclaimedPayments.length === 0 ? (
                    <div className="p-3 bg-surface-2/40 border border-border-default rounded-xl text-center text-caption text-text-muted">
                      Waiting for customer payment... Ask customer to pay to Paybill/Till, then their payment will appear here automatically.
                    </div>
                  ) : (
                    <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                      {c2bUnclaimedPayments.map((p) => {
                        const isMatch = Math.abs(parseFloat(p.amount) - parseFloat(currentSale.total)) < 0.01;
                        return (
                          <div
                            key={p.id}
                            className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 transition-all ${
                              isMatch
                                ? 'bg-primary/5 border-primary/40'
                                : 'bg-surface border-border-default'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-bold text-text-primary text-small">
                                  {p.transactionId}
                                </span>
                                {isMatch && (
                                  <Badge variant="primary" size="sm">Exact Match</Badge>
                                )}
                              </div>
                              <p className="text-caption text-text-muted truncate">
                                <strong className="text-text-primary">{formatCurrency(p.amount)}</strong>
                                {p.firstName && ` • ${p.firstName}`}
                                {p.billRefNumber && ` • Acc: ${p.billRefNumber}`}
                              </p>
                            </div>
                            <Button
                              type="button"
                              variant={isMatch ? 'primary' : 'outline'}
                              size="sm"
                              loading={c2bClaiming}
                              onClick={() => handleC2bClaim(p.transactionId, p.amount)}
                              className="shrink-0 text-caption font-semibold"
                            >
                              Settle Sale
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* SPLIT PAYMENTS BUILDER */}
        {isSplit && (
          <div className="space-y-2 pt-1">
            <div className="flex flex-wrap justify-between items-center gap-2">
              <span className="text-caption font-semibold text-text-secondary uppercase tracking-wider">Split Payment Breakdown</span>
              <span className={`text-caption font-bold ${remainingBalance === 0 ? 'text-success' : 'text-danger'}`}>
                Bal: {formatCurrency(remainingBalance)}
              </span>
            </div>

            <div className="space-y-1.5 sm:max-h-36 sm:overflow-y-auto">
              {splitLegs.map((leg, index) => (
                <div data-testid="split-payment-leg" key={index} className="min-w-0 p-2 bg-surface border border-border-default rounded-xl flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <select
                    data-testid="split-payment-method"
                    value={leg.paymentMethod}
                    onChange={(e) => handleLegMethodChange(index, e.target.value)}
                    disabled={!['cash', 'credit'].includes(leg.paymentMethod) && leg.status === 'confirmed'}
                    className="min-h-[40px] min-w-0 flex-1 sm:flex-none bg-surface-2 text-text-primary border border-border-default rounded-lg p-1.5 text-caption font-semibold"
                  >
                    <option value="cash">Cash</option>
                    <option value="mpesa">M-Pesa</option>
                    <option value="card">Card</option>
                    <option value="credit" disabled={!canSellOnCredit}>Customer Credit</option>
                  </select>

                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    placeholder="Amount"
                    value={leg.amount}
                    disabled={!['cash', 'credit'].includes(leg.paymentMethod) && leg.status === 'confirmed'}
                    onChange={(e) => updateSplitLeg(index, { amount: e.target.value, localError: null })}
                    className="min-h-[40px] min-w-[96px] flex-1 sm:w-24 sm:flex-none p-1.5 bg-surface border border-border-default rounded-lg text-caption font-bold text-text-primary"
                  />

                  <div className="min-w-0 flex-1 text-right">
                    <Badge variant={leg.paymentMethod === 'credit' ? 'primary' : (leg.status === 'confirmed' ? 'success' : 'warning')} size="sm">
                      {leg.paymentMethod === 'credit' ? 'On account' : (leg.status === 'confirmed' ? 'Paid' : leg.status === 'polling' ? 'Awaiting payment' : leg.status === 'redirected' ? 'Verify card' : 'Unpaid')}
                    </Badge>
                  </div>
                  {leg.paymentMethod === 'mpesa' && ['idle', 'failed'].includes(leg.status) && (
                    <Button type="button" size="sm" variant="outline" className="min-h-[40px]" onClick={() => handleInitiateMpesaLeg(index, leg.amount)}>
                      Send STK
                    </Button>
                  )}
                  {leg.paymentMethod === 'card' && ['idle', 'failed'].includes(leg.status) && (
                    <Button type="button" size="sm" variant="outline" className="min-h-[40px]" onClick={() => handleInitiateCardLeg(index, leg.amount)}>
                      Pay card
                    </Button>
                  )}
                  {leg.paymentMethod === 'card' && leg.status === 'redirected' && (
                    <Button type="button" size="sm" variant="primary" className="min-h-[40px]" onClick={() => handleVerifyCardLeg(index)}>
                      Verify
                    </Button>
                  )}
                  {leg.localError && <p role="alert" className="w-full text-caption text-danger">{leg.localError}</p>}

                  {splitLegs.length > 2 && (
                    <button type="button" aria-label="Remove payment leg" onClick={() => removeSplitLeg(index)} className="touch-target inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-danger p-2.5">
                      <XMarkIcon className="h-4 w-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>

            {splitLegs.length < 4 && (
              <button
                type="button"
                onClick={addSplitLeg}
                className="w-full min-h-[44px] py-1.5 text-caption font-semibold text-primary hover:bg-primary/10 border border-dashed border-primary/30 rounded-xl transition-all"
              >
                + Add Payment Leg
              </button>
            )}
          </div>
        )}

        {/* Error Alert */}
        {(paymentError || localError) && (
          <div role="alert" className="min-w-0 p-2.5 bg-danger/10 border border-danger/30 rounded-xl text-caption text-danger text-center font-medium flex items-center justify-center gap-1.5">
            <ExclamationTriangleIcon className="h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">{localError || paymentError}</span>
          </div>
        )}

        </div>

        {/* Action Buttons Footer */}
        <div data-testid="payment-modal-footer" className="shrink-0 flex flex-col-reverse sm:flex-row gap-2 sm:gap-3 border-t border-border-default bg-surface px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-4">
          <Button
            type="button"
            variant="outline"
            size="md"
            className="w-full min-h-[44px] sm:flex-1"
            onClick={withTrustedClick(onClose)}
            disabled={paymentStatus === 'initiating' || paymentStatus === 'polling'}
          >
            Back to Cart
          </Button>

          {isCredit && (
            <Button
              type="button"
              variant="primary"
              size="md"
              className="w-full min-h-[44px] font-bold sm:flex-1"
              loading={processingPayment}
              onClick={withTrustedClick(onPayment)}
              disabled={processingPayment || !creditCheckoutValid || creditAccountLoading}
            >
              Complete Credit Sale
            </Button>
          )}

          {isCash && (
            <Button
              type="button"
              variant="primary"
              size="md"
              className="w-full min-h-[44px] font-bold sm:flex-1"
              loading={processingPayment}
              onClick={withTrustedClick(onPayment)}
              disabled={
                processingPayment || 
                !currentSale.paymentAmount || 
                isNaN(parseFloat(currentSale.paymentAmount)) ||
                parseFloat(currentSale.paymentAmount) < currentSale.total
              }
            >
              Complete Sale
            </Button>
          )}

          {isMpesa && (paymentStatus === 'idle' || paymentStatus === 'failed') && (
            mpesaMode === 'stk' ? (
              <Button
                type="button"
                variant="primary"
                size="md"
                className="w-full min-h-[44px] font-bold sm:flex-1"
                onClick={handleMpesaPay}
              >
                Send STK Push
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="md"
                className="w-full min-h-[44px] font-bold sm:flex-1"
                disabled={!c2bLookupResult || c2bClaiming}
                loading={c2bClaiming}
                onClick={() => c2bLookupResult && handleC2bClaim(c2bLookupResult.transactionId, c2bLookupResult.amount)}
              >
                {c2bLookupResult ? `Complete Sale (${c2bLookupResult.transactionId})` : 'Select Payment to Complete'}
              </Button>
            )
          )}

          {isCard && (paymentStatus === 'idle' || paymentStatus === 'failed') && (
            <Button
              type="button"
              variant="primary"
              size="md"
              className="w-full min-h-[44px] font-bold sm:flex-1"
              onClick={handleCardPay}
            >
              Pay with Card
            </Button>
          )}

          {isSplit && (
            <Button
              type="button"
              variant="primary"
              size="md"
              className="w-full min-h-[44px] font-bold sm:flex-1"
              onClick={withTrustedClick(handleSplitComplete)}
              disabled={!canSubmitSplit}
            >
              Complete Sale
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}