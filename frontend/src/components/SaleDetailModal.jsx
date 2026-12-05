import React, { useState, useEffect, useCallback } from 'react';
import {
  PrinterIcon,
  TagIcon,
  ArrowUturnLeftIcon
} from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { formatDateTime } from '../utils/formatters';
import { usePermissions } from '../hooks/usePermissions';
import api from '../services/api';
import { WALK_IN_CUSTOMER_NAME } from '../constants/customer';
import { useSelector } from 'react-redux';
import { selectSettings } from '../store/slices/settingsSlice';
import Modal from './ui/Modal';
import Button from './ui/Button';
import Badge from './ui/Badge';
import { printStoredSale } from '../printing';
import useReceiptSettings from '../hooks/useReceiptSettings';
import { useToast } from './Toast';

const SaleDetailModal = ({ sale, isOpen, onClose, onPrint, shopName, shop }) => {
  const settings = useSelector(selectSettings);
  const authShop = useSelector((state) => state.auth?.shop || state.auth?.user?.shop);
  const shopSliceShop = useSelector((state) => state.shop?.shop);
  const { format: formatCurrency } = useCurrency();
  const { hasPermission } = usePermissions();
  const receiptSettings = useReceiptSettings();
  const { showToast } = useToast();

  const [showRefundModal, setShowRefundModal] = useState(false);
  const [previousRefunds, setPreviousRefunds] = useState([]);
  const [refundQuantities, setRefundQuantities] = useState({});
  const [refundReasons, setRefundReasons] = useState({});
  const [isSubmittingRefund, setIsSubmittingRefund] = useState(false);
  const [refundIdempotencyKey, setRefundIdempotencyKey] = useState(() =>
    (typeof window !== 'undefined' && window.crypto?.randomUUID)
      ? window.crypto.randomUUID()
      : 'ref_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9)
  );

  const fetchRefunds = useCallback(async () => {
    if (!sale || !sale.id) return;
    try {
      const response = await api.get(`/api/sales/${sale.id}/refunds`);
      setPreviousRefunds(response.data || []);
    } catch {
      setPreviousRefunds([]);
    }
  }, [sale]);

  useEffect(() => {
    if (isOpen && sale && sale.id) {
      fetchRefunds();
    } else {
      setPreviousRefunds([]);
    }
  }, [isOpen, sale, fetchRefunds]);

  if (!isOpen || !sale) return null;

  const handlePrint = async () => {
    if (typeof onPrint === 'function') {
      onPrint(sale);
      return;
    }
    const activeShop = (shop && Object.keys(shop).length > 0)
      ? shop
      : (shopSliceShop || authShop);
    const effectiveBusiness = (activeShop && Object.keys(activeShop).length > 0)
      ? activeShop
      : { name: shopName || 'Zabi One' };
    await printStoredSale(sale, {
      business: effectiveBusiness,
      receiptSettings,
      showToast,
      formatMoney: formatCurrency,
    });
  };

  const customerName = sale.Customer?.name || sale.customer?.name || sale.customerName || WALK_IN_CUSTOMER_NAME;
  const employee = sale.Employee || sale.employee || null;
  const user = sale.User || sale.user || null;

  let saleItems = Array.isArray(sale.SaleItems) ? sale.SaleItems :
    Array.isArray(sale.items) ? sale.items : [];

  if (saleItems.length === 0 && Array.isArray(sale.products) && sale.products.length > 0) {
    saleItems = sale.products.map(p => ({
      id: p.id,
      quantity: p.quantity,
      price: p.priceAtSale,
      unitPrice: p.priceAtSale,
      priceAtSale: p.priceAtSale,
      Product: {
        id: p.id,
        name: p.name,
        sku: p.sku,
        price: p.priceAtSale
      }
    }));
  }

  const calculatedItemsGross = saleItems.reduce((sum, item) => {
    const unitPrice = parseFloat(item.price || item.unitPrice || item.priceAtSale || (item.Product && item.Product.price) || 0);
    const quantity = parseInt(item.quantity || 0);
    return sum + (unitPrice * quantity);
  }, 0);

  const totalDiscount = parseFloat(sale.discount || 0);
  const tax = parseFloat(sale.tax || 0);
  const total = parseFloat(sale.total || sale.totalAmount || 0);

  // Derive accurate Gross Subtotal
  const rawSubtotal = parseFloat(sale.subtotal || 0);
  const subtotal = calculatedItemsGross > 0
    ? calculatedItemsGross
    : (rawSubtotal > 0 && Math.abs(rawSubtotal - total) > 0.01 ? rawSubtotal : (total + totalDiscount - tax));

  // Determine effective total discount (from sale.discount or implicit difference)
  const effectiveDiscount = totalDiscount > 0 ? totalDiscount : Math.max(0, subtotal - (total - tax));

  const calculateTotalRefund = () => {
    return saleItems.reduce((sum, item) => {
      const productId = item.productId || item.id || (item.Product && item.Product.id);
      const qty = refundQuantities[productId] || 0;
      const unitPrice = parseFloat(item.price || item.unitPrice || item.priceAtSale || 0);
      return sum + (qty * unitPrice);
    }, 0);
  };

  const handleConfirmRefund = async () => {
    const refundItems = Object.keys(refundQuantities)
      .map(productId => ({
        productId,
        quantity: refundQuantities[productId],
        reason: refundReasons[productId] || 'Customer Return'
      }))
      .filter(item => item.quantity > 0);

    if (refundItems.length === 0) return;

    const currentKey = refundIdempotencyKey || (
      (typeof window !== 'undefined' && window.crypto?.randomUUID)
        ? window.crypto.randomUUID()
        : 'ref_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9)
    );
    if (!refundIdempotencyKey) {
      setRefundIdempotencyKey(currentKey);
    }

    setIsSubmittingRefund(true);
    try {
      const response = await api.post(`/api/sales/${sale.id}/refund`, {
        items: refundItems,
        idempotencyKey: currentKey
      }, {
        headers: {
          'Idempotency-Key': currentKey
        }
      });
      
      if (response.data?.manualPayoutRequired) {
        showToast(
          'warning',
          `Refund processed. Manual payout required (${formatCurrency(response.data.manualPayoutAmount || response.data.returnedToCustomer || 0)}) via original non-cash payment method.`
        );
      } else {
        showToast('success', 'Refund processed successfully.');
      }
      sale.status = response.data.saleStatus.toUpperCase();
      setShowRefundModal(false);
      setRefundQuantities({});
      setRefundReasons({});
      setRefundIdempotencyKey(
        (typeof window !== 'undefined' && window.crypto?.randomUUID)
          ? window.crypto.randomUUID()
          : 'ref_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9)
      );
      fetchRefunds();
      if (onClose) onClose();
    } catch (err) {
      // Keep refundIdempotencyKey unchanged so that user retrying uses the identical idempotency key
      showToast('error', err.response?.data?.error || 'Failed to submit refund.');
    } finally {
      setIsSubmittingRefund(false);
    }
  };

  const modalFooter = (
    <div className="flex gap-3 justify-end w-full">
      {hasPermission('process_refunds') && sale.status?.toUpperCase() !== 'REFUNDED' && (
        <Button variant="danger" size="md" leftIcon={ArrowUturnLeftIcon} onClick={() => setShowRefundModal(true)}>
          Process Refund
        </Button>
      )}
      <Button variant="outline" size="md" leftIcon={PrinterIcon} onClick={handlePrint}>
        Print Receipt
      </Button>
      <Button variant="primary" size="md" onClick={onClose}>
        Close
      </Button>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`Sale #${sale.invoiceNumber || sale.id}`}
      description={sale.createdAt ? formatDateTime(sale.createdAt) : ''}
      size="lg"
      footer={modalFooter}
    >
      <div className="max-h-[calc(85vh-12rem)] overflow-y-auto pr-1.5 space-y-5 scrollbar-thin">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Sale Info */}
          <div className="p-4 rounded-xl border border-border-default bg-surface-2/30 space-y-3">
            <div className="flex justify-between items-center">
              <span className="text-caption font-semibold uppercase tracking-wider text-text-muted">Status</span>
              <Badge variant={sale.status?.toUpperCase() === 'COMPLETED' ? 'success' : 'warning'}>
                {sale.saleStatus || sale.status || 'COMPLETED'}
              </Badge>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-caption font-semibold uppercase tracking-wider text-text-muted">Payment Method</span>
              <span className="text-small font-semibold text-text-primary capitalize">{sale.paymentMethod || 'CASH'}</span>
            </div>
            {(shopName || shop?.name) && (
              <div className="pt-2 border-t border-border-default">
                <p className="text-caption text-text-muted">Shop Location</p>
                <p className="text-small font-semibold text-text-primary">{shop?.name || shopName}</p>
              </div>
            )}
            {(employee || user) && (
              <div className="pt-2 border-t border-border-default">
                <p className="text-caption text-text-muted">Cashier</p>
                <p className="text-small font-semibold text-text-primary">
                  {employee ? `${employee.firstName || ''} ${employee.lastName || ''}`.trim() : user?.name || 'Staff'}
                </p>
              </div>
            )}
            <div className="pt-2 border-t border-border-default">
              <p className="text-caption text-text-muted">Customer</p>
              <p className="text-small font-semibold text-text-primary">{customerName}</p>
            </div>
          </div>

          {/* Payment Info */}
          <div className="p-4 rounded-xl border border-border-default bg-surface-2/30 space-y-2 text-small">
            <h4 className="text-caption font-semibold uppercase tracking-wider text-text-muted mb-2">Payment Summary</h4>
            <div className="flex justify-between text-text-secondary">
              <span>Amount Paid</span>
              <span className="font-semibold text-text-primary">
                {formatCurrency(
                  sale.amountPaid !== null && sale.amountPaid !== undefined
                    ? parseFloat(sale.amountPaid || 0)
                    : total
                )}
              </span>
            </div>
            {sale.amountDue !== null && sale.amountDue !== undefined && parseFloat(sale.amountDue) > 0 && (
              <div className="flex justify-between text-warning font-semibold">
                <span>Balance Due (Credit)</span>
                <span>{formatCurrency(parseFloat(sale.amountDue))}</span>
              </div>
            )}
            {parseFloat(sale.metadata?.writtenOffAmount || 0) > 0 && (
              <div className="flex justify-between text-amber-700 dark:text-amber-300 font-semibold">
                <span>Written Off (Bad Debt)</span>
                <span>{formatCurrency(parseFloat(sale.metadata.writtenOffAmount))}</span>
              </div>
            )}
            {sale.paymentAmount && parseFloat(sale.paymentAmount) !== total && (
              <div className="flex justify-between text-text-secondary">
                <span>Received</span>
                <span>{formatCurrency(parseFloat(sale.paymentAmount))}</span>
              </div>
            )}
            {sale.change && parseFloat(sale.change) > 0 && (
              <div className="flex justify-between text-success">
                <span>Change Returned</span>
                <span className="font-semibold">{formatCurrency(parseFloat(sale.change))}</span>
              </div>
            )}
          </div>
        </div>

        {/* Processed Refunds Breakdown */}
        {Array.isArray(previousRefunds) && previousRefunds.length > 0 && (
          <div className="p-4 rounded-xl border border-border-default bg-surface-2/30 space-y-2.5 text-small">
            <h4 className="text-caption font-semibold uppercase tracking-wider text-text-muted">
              Processed Refunds ({previousRefunds.length})
            </h4>
            <div className="divide-y divide-border-default">
              {previousRefunds.map((rf) => {
                const creditPortion = Number(rf.metadata?.creditPortion || 0);
                const realPortion = Number(rf.metadata?.realPortion || 0);
                const manualPayout = Boolean(rf.metadata?.manualPayoutRequired);
                const methodLabel = rf.refundMethod === 'credit'
                  ? 'Credit Receivable'
                  : (rf.refundMethod === 'mobile_money' ? 'Mobile Money' : (rf.refundMethod || 'cash'));
                return (
                  <div key={rf.id} className="py-2 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2">
                    <div>
                      <div className="font-semibold text-text-primary">
                        {rf.product?.name || `Product #${rf.productId}`} (Qty: {rf.quantity})
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        <Badge variant={rf.refundMethod === 'credit' ? 'info' : 'neutral'}>
                          {methodLabel}
                        </Badge>
                        {creditPortion > 0 && realPortion > 0 && (
                          <span className="text-caption text-text-muted">
                            Credit reduced: {formatCurrency(creditPortion)} • Paid reversed: {formatCurrency(realPortion)}
                          </span>
                        )}
                        {manualPayout && (
                          <Badge variant="warning">Manual payout required</Badge>
                        )}
                      </div>
                    </div>
                    <div className="font-bold text-danger">
                      -{formatCurrency(parseFloat(rf.refundAmount || rf.amount || 0))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Products Table */}
        <div>
          <h4 className="text-caption font-semibold uppercase tracking-wider text-text-muted mb-3">
            Itemized Products ({saleItems.length})
          </h4>
          <div className="border border-border-default rounded-xl overflow-hidden bg-surface-0">
            <table className="w-full text-left text-small">
              <thead className="bg-surface-2/60 text-text-secondary text-caption font-semibold uppercase tracking-wider border-b border-border-default">
                <tr>
                  <th className="p-3">Product</th>
                  <th className="p-3 text-center">Qty</th>
                  <th className="p-3 text-right">Unit Price</th>
                  <th className="p-3 text-right">Subtotal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-default">
                {saleItems.map((item, index) => {
                  const product = item.Product || item.product || null;
                  const productName = product?.name || item.name || 'Product';
                  const unitPrice = parseFloat(item.price || item.unitPrice || item.priceAtSale || 0);
                  const quantity = parseInt(item.quantity || 0);
                  const itemDiscount = parseFloat(item.discount || 0);
                  const lineTotal = (unitPrice * quantity) - itemDiscount;
                  return (
                    <tr key={index} className="hover:bg-surface-2/40 transition-colors">
                      <td className="p-3 font-semibold text-text-primary">
                        <div>{productName}</div>
                        {itemDiscount > 0 && (
                          <div className="text-[11px] font-semibold text-success mt-0.5 flex items-center gap-1">
                            <TagIcon className="h-3 w-3 inline" />
                            <span>-{formatCurrency(itemDiscount)} discount applied</span>
                          </div>
                        )}
                      </td>
                      <td className="p-3 text-center text-text-secondary">{quantity}</td>
                      <td className="p-3 text-right text-text-secondary">{formatCurrency(unitPrice)}</td>
                      <td className="p-3 text-right font-bold text-primary">
                        {formatCurrency(lineTotal > 0 ? lineTotal : unitPrice * quantity)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Receipt Customization Header */}
        {(settings.showLogoOnReceipt !== false && (settings.businessLogo || shop?.logo)) && (
          <div className="flex justify-center my-2">
            <img 
              src={settings.businessLogo || shop?.logo} 
              alt="Business Logo" 
              className="h-16 w-auto object-contain rounded-lg border border-border-default"
            />
          </div>
        )}
        {settings.receiptHeader && (
          <div className="p-3 rounded-xl bg-surface-2/30 border border-border-default text-center text-small text-text-secondary whitespace-pre-line font-medium">
            {settings.receiptHeader}
          </div>
        )}

        {/* Totals Summary */}
        <div className="p-4 rounded-xl bg-surface-2/50 border border-border-default space-y-2 text-small">
          {subtotal > 0 && (
            <div className="flex justify-between text-text-secondary">
              <span>Subtotal</span>
              <span className="font-semibold text-text-primary">{formatCurrency(subtotal)}</span>
            </div>
          )}
          {effectiveDiscount > 0 && (
            <div className="flex justify-between text-success font-semibold">
              <span>
                Discount {sale.discountType === 'percentage' && sale.discountValue ? `(${sale.discountValue}%)` : (sale.discount ? `(${formatCurrency(sale.discount)})` : '')}
              </span>
              <span>-{formatCurrency(effectiveDiscount)}</span>
            </div>
          )}
          {effectiveDiscount > 0 && (sale.metadata?.discountReason || sale.metadata?.discountApprovedBy || sale.discountReason || sale.discountApprovedBy) && (
            <div className="text-caption text-text-muted pl-1 -mt-1 space-y-0.5">
              {(sale.metadata?.discountReason || sale.discountReason) && (
                <div>Reason: <span className="text-text-secondary">{sale.metadata?.discountReason || sale.discountReason}</span></div>
              )}
              {(sale.metadata?.discountApprovedBy || sale.discountApprovedBy) && (
                <div>Approved by: <span className="text-text-secondary">{sale.metadata?.discountApprovedBy || sale.discountApprovedBy}</span></div>
              )}
            </div>
          )}
          {tax > 0 && (
            <div className="flex justify-between text-text-secondary">
              <span>Tax</span>
              <span>{formatCurrency(tax)}</span>
            </div>
          )}
          <div className="flex justify-between text-body font-bold text-text-primary pt-2 border-t border-border-default">
            <span>Grand Total</span>
            <span className="text-primary text-h3 font-bold">{formatCurrency(total)}</span>
          </div>
        </div>

        {/* Receipt Customization Footer */}
        {settings.receiptFooter && (
          <div className="p-3 rounded-xl bg-surface-2/30 border border-border-default text-center text-caption text-text-muted whitespace-pre-line">
            {settings.receiptFooter}
          </div>
        )}
      </div>

      {/* Inline Refund Modal */}
      {showRefundModal && (
        <Modal
          isOpen={showRefundModal}
          onClose={() => setShowRefundModal(false)}
          title={`Refund Sale #${sale.invoiceNumber || sale.id}`}
          description="Select quantities to refund. Credit and split sales reduce open receivable first."
        >
          <div className="space-y-4 text-small">
            {(sale.paymentMethod === 'credit' || sale.paymentMethod === 'split') && (
              <div className="p-3 rounded-xl bg-sky-500/10 border border-sky-500/20 text-text-secondary">
                Credit / Split Sale: Open receivable ({formatCurrency(parseFloat(sale.amountDue || 0))}) is reduced first; any remaining refund reverses to the original paid method(s).
              </div>
            )}
            <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
              {saleItems.map((item, idx) => {
                const product = item.Product || item.product || null;
                const productId = item.productId || item.id || product?.id;
                const maxQty = parseInt(item.quantity || 0, 10);
                return (
                  <div key={productId || idx} className="p-3 rounded-lg border border-border-default flex flex-col gap-2">
                    <div className="flex justify-between items-center">
                      <span className="font-semibold text-text-primary">{product?.name || item.name || `Product #${productId}`}</span>
                      <input
                        type="number"
                        min="0"
                        max={maxQty}
                        value={refundQuantities[productId] || 0}
                        onChange={(e) => {
                          const nextQty = Math.min(maxQty, Math.max(0, parseInt(e.target.value, 10) || 0));
                          setRefundQuantities((prev) => ({ ...prev, [productId]: nextQty }));
                        }}
                        aria-label={`Refund quantity for ${product?.name || item.name || productId}`}
                        className="w-20 px-2 py-1 rounded border border-border-default bg-surface text-right font-bold"
                      />
                    </div>
                    {(refundQuantities[productId] || 0) > 0 && (
                      <input
                        type="text"
                        placeholder="Reason for return..."
                        value={refundReasons[productId] || ''}
                        onChange={(e) => setRefundReasons((prev) => ({ ...prev, [productId]: e.target.value }))}
                        className="w-full px-2.5 py-1.5 rounded border border-border-default bg-surface text-caption"
                      />
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex justify-between items-center pt-2 border-t border-border-default font-bold">
              <span>Estimated Refund</span>
              <span className="text-danger">{formatCurrency(calculateTotalRefund())}</span>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" onClick={() => setShowRefundModal(false)} disabled={isSubmittingRefund}>
                Cancel
              </Button>
              <Button variant="danger" size="sm" onClick={handleConfirmRefund} loading={isSubmittingRefund} disabled={calculateTotalRefund() <= 0 || isSubmittingRefund}>
                Confirm Refund
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  );
};

export default SaleDetailModal;
