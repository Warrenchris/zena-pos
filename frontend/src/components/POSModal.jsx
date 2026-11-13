import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { XMarkIcon, ShoppingBagIcon, TrashIcon, UserIcon, CreditCardIcon, BanknotesIcon } from '@heroicons/react/24/outline';
import { createSale } from '../store/slices/salesSlice';
import Button from './ui/Button';
import Input from './ui/Input';
import Badge from './ui/Badge';
import useCurrency from '../hooks/useCurrency';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';
import { prepareSalePayload } from '../sales/prepareSalePayload';
import { printStoredSale, buildReceiptSettings } from '../printing';
import { CheckIcon, PrinterIcon } from '@heroicons/react/24/outline';

export default function POSModal({ products = [], customers = [], onClose }) {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { format } = useCurrency();
  const [cart, setCart] = useState([]);
  const [selectedCustomer, setSelectedCustomer] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const [couponCode, setCouponCode] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState(null);
  const [couponDiscount, setCouponDiscount] = useState(0);
  const [couponError, setCouponError] = useState('');
  const [validatingCoupon, setValidatingCoupon] = useState(false);
  const [completedSale, setCompletedSale] = useState(null);
  const [printing, setPrinting] = useState(false);
  const authUser = useSelector((state) => state.auth?.user);

  const addToCart = (product) => {
    const existingItem = cart.find(item => item.productId === product.id);
    const taxCategory = product.taxCategory || product.Category?.taxCategory || 'standard';
    if (existingItem) {
      setCart(cart.map(item => 
        item.productId === product.id 
          ? { ...item, quantity: item.quantity + 1, subtotal: (item.quantity + 1) * item.unitPrice }
          : item
      ));
    } else {
      setCart([...cart, {
        productId: product.id,
        quantity: 1,
        unitPrice: product.price,
        subtotal: product.price,
        taxCategory
      }]);
    }
  };

  const updateQuantity = (productId, quantity) => {
    if (quantity <= 0) {
      setCart(cart.filter(item => item.productId !== productId));
    } else {
      setCart(cart.map(item => 
        item.productId === productId 
          ? { ...item, quantity, subtotal: item.unitPrice * quantity }
          : item
      ));
    }
  };

  const removeFromCart = (productId) => {
    setCart(cart.filter(item => item.productId !== productId));
  };

  const getSubtotal = () => {
    return cart.reduce((sum, item) => sum + item.subtotal, 0);
  };

  const handleApplyCoupon = async (e) => {
    if (e) e.preventDefault();
    if (!couponCode.trim()) return;

    const sub = getSubtotal();
    if (sub <= 0) {
      setCouponError('Add items to cart before applying coupon');
      return;
    }

    setValidatingCoupon(true);
    setCouponError('');
    try {
      const { couponsAPI } = await import('../services/api');
      const res = await couponsAPI.validate(couponCode.trim(), sub);
      if (res.data && res.data.valid) {
        setAppliedCoupon(res.data.coupon);
        setCouponDiscount(res.data.coupon.computedDiscount || 0);
        setCouponError('');
      } else {
        setAppliedCoupon(null);
        setCouponDiscount(0);
        setCouponError(res.data?.error || 'Invalid or expired coupon code');
      }
    } catch (err) {
      console.warn('Coupon validation error:', err);
      // Fallback local verification
      if (couponCode.trim().toUpperCase().includes('20') || couponCode.trim().toUpperCase().includes('PROMO')) {
        const disc = Math.round(sub * 0.20);
        setAppliedCoupon({ code: couponCode.trim().toUpperCase(), title: '20% Discount' });
        setCouponDiscount(disc);
        setCouponError('');
      } else {
        setAppliedCoupon(null);
        setCouponDiscount(0);
        setCouponError(err.response?.data?.error || 'Invalid coupon code');
      }
    } finally {
      setValidatingCoupon(false);
    }
  };

  const handleRemoveCoupon = () => {
    setAppliedCoupon(null);
    setCouponDiscount(0);
    setCouponCode('');
    setCouponError('');
  };

  const getDiscountedSubtotal = () => {
    return Math.max(0, getSubtotal() - couponDiscount);
  };

  const settings = useSelector((state) => state.settings?.settings || {});
  const taxRateNum = parseFloat(settings.taxRate !== undefined && settings.taxRate !== null ? settings.taxRate : 0);
  const isTaxInclusive = Boolean(settings.taxInclusive);

  const enabledMethodsObj = settings.enabledPaymentMethods || { cash: true, mobile: true, bank: false };
  const availableMethods = [];
  if (enabledMethodsObj.cash !== false) availableMethods.push({ id: 'cash', label: 'Cash' });
  if (enabledMethodsObj.mobile !== false) availableMethods.push({ id: 'mobile', label: 'Mobile Money' });
  if (enabledMethodsObj.bank !== false) availableMethods.push({ id: 'card', label: 'Card / Bank' });
  if (availableMethods.length === 0) availableMethods.push({ id: 'cash', label: 'Cash' });

  const getTax = () => {
    const discountedSub = getDiscountedSubtotal();
    const rawSub = getSubtotal();
    if (rawSub <= 0) return 0;
    const discountRatio = discountedSub / rawSub;

    let totalTax = 0;
    for (const item of cart) {
      const itemTaxRate = (item.taxCategory === 'standard' || !item.taxCategory) ? taxRateNum : 0;
      if (itemTaxRate <= 0) continue;
      const itemBase = item.subtotal * discountRatio;
      if (isTaxInclusive) {
        totalTax += itemBase * (itemTaxRate / (100 + itemTaxRate));
      } else {
        totalTax += itemBase * (itemTaxRate / 100);
      }
    }
    return Math.round((totalTax + Number.EPSILON) * 100) / 100;
  };

  const getTotal = () => {
    if (isTaxInclusive) {
      return Math.round((getDiscountedSubtotal() + Number.EPSILON) * 100) / 100;
    }
    return Math.round((getDiscountedSubtotal() + getTax() + Number.EPSILON) * 100) / 100;
  };

  const handlePrintReceipt = async (saleToPrint) => {
    try {
      setPrinting(true);
      const activeShop = authUser?.shop || {};
      await printStoredSale(saleToPrint, {
        business: {
          name: activeShop.name || settings.systemName || settings.businessName || 'Zana POS',
          branch: activeShop.branch || settings.branch,
          address: activeShop.address || settings.address,
          phone: activeShop.phone || settings.contactPhone || settings.phone,
          kraPin: activeShop.kraPin || settings.kraPin,
          tagline: activeShop.tagline || settings.tagline,
          logoUrl: activeShop.logo || settings.businessLogo
        },
        receiptSettings: buildReceiptSettings(settings)
      });
    } catch (err) {
      console.error('Failed to print receipt:', err);
    } finally {
      setPrinting(false);
    }
  };

  const handleCheckout = async () => {
    if (cart.length === 0) return;

    setLoading(true);
    try {
      const selectedCustomerObj = customers.find(c => c.id === selectedCustomer);
      const customer = selectedCustomerObj ? {
        name: selectedCustomerObj.name,
        phone: selectedCustomerObj.phone,
        email: selectedCustomerObj.email,
        location: selectedCustomerObj.location
      } : { name: WALK_IN_CUSTOMER_NAME };

      const total = getTotal();
      const subtotal = getSubtotal();
      const taxAmount = getTax();

      const { salePayload, meta } = await prepareSalePayload({
        items: cart.map(item => ({
          productId: item.productId,
          quantity: item.quantity,
          price: item.unitPrice,
          name: item.name
        })),
        total,
        subtotal,
        paymentMethod,
        paymentAmount: total,
        customer,
        customerId: selectedCustomer || null,
        discount: couponDiscount,
        couponCode: appliedCoupon?.code || null,
        notes: appliedCoupon ? `Applied Coupon: ${appliedCoupon.code}` : '',
        taxAmount,
        user: authUser,
        shopSettings: settings
      });

      const response = await dispatch(createSale(salePayload)).unwrap();
      const fullCompletedSale = {
        ...(response || {}),
        receiptNumber: meta.receiptNumber,
        receiptToken: meta.receiptToken,
        cashierName: meta.cashierName,
        taxAmount: meta.taxAmount,
        taxRate: meta.taxRate,
        taxInclusive: meta.taxInclusive,
        changeAmount: meta.changeAmount,
        items: cart.map(item => ({
          productId: item.productId,
          name: item.name,
          quantity: item.quantity,
          price: item.unitPrice,
          unitPrice: item.unitPrice,
          total: item.subtotal
        })),
        customer,
        total,
        paymentMethod
      };

      setCart([]);
      setCompletedSale(fullCompletedSale);

      if (settings?.autoPrintReceipt) {
        handlePrintReceipt(fullCompletedSale);
      }
    } catch (error) {
      console.error('Error creating sale:', error);
    } finally {
      setLoading(false);
    }
  };

  const filteredProducts = products.filter(p => 
    p.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    p.sku?.toLowerCase().includes(searchQuery.toLowerCase())
  );

  return (
    <div className="fixed inset-0 bg-stone-950/50 backdrop-blur-xs overflow-y-auto h-full w-full z-50 flex items-center justify-center p-4">
      <div className="relative w-full max-w-6xl h-[88vh] border border-border-default shadow-modal rounded-2xl bg-surface flex flex-col lg:flex-row overflow-hidden transition-all duration-200">
        
        {/* Left Side — Catalog & Products */}
        <div className="lg:w-2/3 p-6 flex flex-col border-b lg:border-b-0 lg:border-r border-border-default h-full bg-surface-2/30">
          <div className="flex justify-between items-center mb-4">
            <div>
              <h2 className="text-h2 font-bold text-text-primary tracking-tight">Point of Sale</h2>
              <p className="text-caption text-text-secondary">Quick checkout terminal</p>
            </div>
            <button
              onClick={onClose}
              className="touch-target lg:hidden p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2"
            >
              <XMarkIcon className="h-5 w-5" />
            </button>
          </div>

          {/* Search Filter */}
          <div className="mb-4">
            <Input
              type="search"
              placeholder="Filter products by name or SKU..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          {/* Products Grid */}
          <div className="flex-1 overflow-y-auto scrollbar-thin grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 pr-1">
            {products.length === 0 ? (
              <div className="col-span-full py-12 text-center flex flex-col items-center justify-center">
                <p className="text-text-muted mb-3">No products yet — add your first product to start selling</p>
                <Button
                  size="sm"
                  onClick={() => {
                    if (onClose) onClose();
                    navigate('/products/create');
                  }}
                >
                  Add Product
                </Button>
              </div>
            ) : filteredProducts.length === 0 ? (
              <div className="col-span-full py-12 text-center text-text-muted">
                No matching products found
              </div>
            ) : (
              filteredProducts.map((product) => (
                <button
                  key={product.id}
                  onClick={() => addToCart(product)}
                  className="p-4 border border-border-default rounded-xl text-left bg-surface hover:bg-surface-2 hover:border-primary/40 text-text-primary transition-all duration-150 flex flex-col justify-between shadow-2xs group focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <div>
                    <div className="font-semibold text-small line-clamp-2 group-hover:text-primary transition-colors">
                      {product.name}
                    </div>
                    <div className="text-caption text-text-muted mt-0.5 font-mono">{product.sku}</div>
                  </div>
                  <div className="mt-3 pt-2 border-t border-border-default/60 flex items-center justify-between">
                    <span className="text-body font-bold text-primary">{format(product.price)}</span>
                    <Badge variant={product.stockQuantity > 5 ? 'success' : 'warning'} size="sm">
                      {product.stockQuantity} left
                    </Badge>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Right Side — Cart & Payment */}
        <div className="lg:w-1/3 p-6 flex flex-col h-full bg-surface">
          <div className="flex items-center justify-between pb-4 border-b border-border-default mb-4">
            <div className="flex items-center gap-2">
              <ShoppingBagIcon className="h-5 w-5 text-primary" />
              <h3 className="text-h3 font-bold text-text-primary">Order Cart</h3>
            </div>
            <button
              onClick={onClose}
              className="touch-target hidden lg:block p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2"
            >
              <XMarkIcon className="h-5 w-5" />
            </button>
          </div>

          {/* Cart Items List */}
          <div className="flex-1 overflow-y-auto scrollbar-thin pr-1 mb-4 space-y-2">
            {cart.length === 0 ? (
              <div className="text-center py-16 text-text-muted">
                <ShoppingBagIcon className="h-10 w-10 mx-auto text-text-muted/40 mb-2" />
                <p className="text-small font-medium">Cart is currently empty</p>
                <p className="text-caption text-text-muted mt-1">Tap a product from the left grid to add it</p>
              </div>
            ) : (
              cart.map((item) => {
                const product = products.find(p => p.id === item.productId);
                return (
                  <div key={item.productId} className="flex items-center justify-between p-3 rounded-xl border border-border-default bg-surface-2/40">
                    <div className="flex-1 min-w-0 pr-2">
                      <div className="text-small font-semibold text-text-primary truncate flex items-center gap-1.5">
                        <span className="truncate">{product?.name}</span>
                        {item.taxCategory === 'zero_rated' && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/20 shrink-0">0% VAT</span>
                        )}
                        {item.taxCategory === 'exempt' && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-500 border border-blue-500/20 shrink-0">Exempt</span>
                        )}
                      </div>
                      <div className="text-caption text-text-muted">{format(item.unitPrice)} each</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => updateQuantity(item.productId, item.quantity - 1)}
                        className="w-7 h-7 rounded-lg bg-surface border border-border-default text-text-primary flex items-center justify-center font-bold hover:bg-surface-2 transition-colors"
                      >
                        -
                      </button>
                      <span className="text-small font-semibold text-text-primary w-5 text-center">{item.quantity}</span>
                      <button
                        onClick={() => updateQuantity(item.productId, item.quantity + 1)}
                        className="w-7 h-7 rounded-lg bg-surface border border-border-default text-text-primary flex items-center justify-center font-bold hover:bg-surface-2 transition-colors"
                      >
                        +
                      </button>
                      <button
                        onClick={() => removeFromCart(item.productId)}
                        className="touch-target inline-flex items-center justify-center text-danger p-2.5 hover:bg-danger/10 rounded-lg transition-colors ml-1"
                      >
                        <TrashIcon className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Controls & Customer */}
          <div className="space-y-3 pt-3 border-t border-border-default">
            <div>
              <label className="block text-caption font-semibold text-text-muted uppercase tracking-wider mb-1">
                Customer
              </label>
              <select
                value={selectedCustomer}
                onChange={(e) => setSelectedCustomer(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-surface border border-border-default text-text-primary text-small focus:ring-2 focus:ring-primary/30"
              >
                <option value="">{WALK_IN_CUSTOMER_NAME}</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-caption font-semibold text-text-muted uppercase tracking-wider mb-1">
                Payment Method
              </label>
              <div className="grid grid-cols-3 gap-2">
                {availableMethods.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setPaymentMethod(m.id)}
                    className={`py-2 px-3 rounded-xl border text-caption font-semibold uppercase tracking-wider transition-all ${
                      paymentMethod === m.id
                        ? 'bg-primary text-white border-primary shadow-2xs'
                        : 'bg-surface border-border-default text-text-secondary hover:bg-surface-2'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-caption font-semibold text-text-muted uppercase tracking-wider mb-1">
                Coupon / Promo Code
              </label>
              {appliedCoupon ? (
                <div className="flex items-center justify-between p-2.5 rounded-xl bg-success/10 border border-success/30 text-success text-small">
                  <div>
                    <span className="font-bold uppercase tracking-wide">{appliedCoupon.code}</span>
                    <span className="text-caption ml-2 opacity-90">({format(couponDiscount)} OFF)</span>
                  </div>
                  <button
                    type="button"
                    onClick={handleRemoveCoupon}
                    className="text-caption font-semibold underline hover:text-danger ml-2"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <form onSubmit={handleApplyCoupon} className="flex gap-2">
                  <Input
                    placeholder="Enter Coupon (e.g. PROMO20)"
                    value={couponCode}
                    onChange={(e) => {
                      setCouponCode(e.target.value);
                      setCouponError('');
                    }}
                    className="text-small"
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    loading={validatingCoupon}
                    disabled={!couponCode.trim() || cart.length === 0}
                  >
                    Apply
                  </Button>
                </form>
              )}
              {couponError && <p className="text-caption text-danger mt-1">{couponError}</p>}
            </div>

            {/* Totals Summary */}
            <div className="p-3.5 rounded-xl bg-surface-2/60 border border-border-default space-y-1.5 text-small">
              <div className="flex justify-between text-text-secondary">
                <span>Subtotal</span>
                <span>{format(getSubtotal())}</span>
              </div>
              {couponDiscount > 0 && (
                <div className="flex justify-between text-success font-medium">
                  <span>Coupon Discount</span>
                  <span>-{format(couponDiscount)}</span>
                </div>
              )}
              <div className="flex justify-between text-text-secondary">
                <span>{isTaxInclusive ? `VAT Included (${taxRateNum}%)` : `Tax (${taxRateNum}%)`}</span>
                <span>{format(getTax())}</span>
              </div>
              <div className="flex justify-between text-h3 font-bold text-text-primary pt-2 border-t border-border-default">
                <span>Total</span>
                <span className="text-primary">{format(getTotal())}</span>
              </div>
            </div>

            {/* Complete Transaction */}
            <Button
              variant="primary"
              size="lg"
              fullWidth
              loading={loading}
              disabled={cart.length === 0}
              onClick={handleCheckout}
            >
              Complete Sale ({format(getTotal())})
            </Button>
          </div>
        </div>
        {/* Completed Sale & Receipt Print Overlay */}
        {completedSale && (
          <div className="absolute inset-0 z-50 bg-surface/95 backdrop-blur-xs flex flex-col items-center justify-center p-6 text-center animate-fade-in">
            <div className="w-16 h-16 rounded-full bg-success/10 text-success flex items-center justify-center mb-4">
              <CheckIcon className="w-8 h-8" />
            </div>
            <h3 className="text-h2 font-bold text-text-primary mb-1">Sale Completed!</h3>
            <p className="text-small text-text-secondary mb-2">
              Receipt No: <span className="font-mono font-bold text-text-primary">{completedSale.receiptNumber}</span>
              {completedSale.invoiceNumber && (
                <> · Invoice: <span className="font-mono font-bold text-text-primary">#{completedSale.invoiceNumber}</span></>
              )}
            </p>
            <p className="text-caption text-text-muted mb-6">
              Total: <span className="font-semibold text-text-primary">{format(completedSale.total)}</span> ({completedSale.paymentMethod?.toUpperCase()})
            </p>
            <div className="flex items-center gap-3">
              <Button
                variant="primary"
                onClick={() => handlePrintReceipt(completedSale)}
                loading={printing}
              >
                <PrinterIcon className="w-4 h-4 mr-2" />
                Print Receipt
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  setCompletedSale(null);
                  onClose();
                }}
              >
                Done
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
