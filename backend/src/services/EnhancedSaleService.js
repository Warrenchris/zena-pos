const { Op } = require('sequelize');
const crypto = require('crypto');
const Sale = require('../models/Sale');
const SaleItem = require('../models/SaleItem');
const SalePayment = require('../models/SalePayment');
const SaleRefund = require('../models/SaleRefund');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const Employee = require('../models/Employee');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const sequelize = require('../config/database');
const logger = require('../utils/logger');
const { WALK_IN_CUSTOMER_NAME } = require('../constants/customer');
const { discountRequiresApproval, verifyDiscountApprovalIfNeeded } = require('../utils/discountApproval');
const { invalidateShopProductCache } = require('./productCache');
const { normalizeIdempotencyKey, generateSaleFingerprint, isIdempotencyUniqueError } = require('../utils/idempotencyUtils');
const { generateNextInvoiceNumber } = require('../utils/invoiceSequence');
const { aggregateAndLockInventory, decrementAggregatedInventory } = require('../utils/inventoryHelpers');
const PendingPayment = require('../models/PendingPayment');
const Shop = require('../models/Shop');
const CustomerCreditService = require('./CustomerCreditService');

function splitAmountToCents(value, fieldName = 'Amount') {
  if (value === null || value === undefined || typeof value === 'boolean') {
    const err = new Error(fieldName + ' must be a valid monetary amount.');
    err.statusCode = 400;
    err.code = 'INVALID_SPLIT_AMOUNT';
    throw err;
  }
  const raw = String(value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    const err = new Error(fieldName + ' must be a positive decimal with at most two decimal places.');
    err.statusCode = 400;
    err.code = 'INVALID_SPLIT_AMOUNT';
    throw err;
  }
  const parts = raw.split('.');
  const cents = Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) {
    const err = new Error(fieldName + ' exceeds the supported monetary range.');
    err.statusCode = 400;
    err.code = 'INVALID_SPLIT_AMOUNT';
    throw err;
  }
  return cents;
}

function splitCentsToAmount(cents) {
  return Number((cents / 100).toFixed(2));
}

function splitError(message, statusCode = 400, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function isRetryableSplitTransactionError(error) {
  const code = error?.parent?.code || error?.original?.code || error?.code;
  const errno = Number(error?.parent?.errno || error?.original?.errno || error?.errno);
  return code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT' || errno === 1213 || errno === 1205;
}

class EnhancedSaleService {
  constructor() {
    this.defaultIncludes = [
      {
        model: SaleItem,
        include: [{ model: Product, attributes: ['name', 'sku', 'price'] }]
      },
      {
        model: Customer,
        attributes: ['name', 'email', 'phone', 'location']
      },
      {
        model: Employee,
        as: 'Employee',
        attributes: ['firstName', 'lastName', 'id']
      },
      {
        model: SalePayment,
        as: 'payments'
      }
    ];
  }

  async getSaleById(id) {
    return Sale.findByPk(id, {
      include: this.defaultIncludes
    });
  }

  async updateSaleStatus(saleId, status, userId) {
    const disallowedStatuses = ['refunded', 'partially_refunded', 'partial_refund'];
    if (disallowedStatuses.includes(status)) {
      const err = new Error('Cannot set sale status to refunded directly. Please use the refund endpoint.');
      err.statusCode = 400;
      throw err;
    }

    const sale = await Sale.findByPk(saleId);
    if (!sale) throw new Error('Sale not found');

    if (
      status === 'cancelled' &&
      (
        String(sale.paymentMethod || '').toLowerCase() === 'credit' ||
        Boolean(sale.creditApprovedBy && String(sale.creditApprovedBy).trim()) ||
        ['unpaid', 'partially_paid'].includes(String(sale.paymentStatus || '').toLowerCase()) ||
        (sale.amountDue !== null && sale.amountDue !== undefined && Number(sale.amountDue) > 0)
      )
    ) {
      const err = new Error('Credit-backed sales must be cancelled through the transactional sale cancellation controller so receivables are reversed.');
      err.statusCode = 400;
      err.code = 'CREDIT_SALE_DIRECT_STATUS_BYPASS_FORBIDDEN';
      throw err;
    }

    const statusUpdates = {
      completed: { field: 'completedAt' },
      cancelled: { field: 'cancelledAt' },
      processing: { field: 'processedAt' }
    };

    const update = {
      saleStatus: status,
      lastModifiedBy: userId
    };

    if (statusUpdates[status]) {
      update[statusUpdates[status].field] = new Date();
    }

    return sale.update(update);
  }

  async getSalesByDateRange(startDate, endDate, options = {}) {
    return Sale.findAll({
      where: {
        createdAt: {
          [Op.between]: [startDate, endDate]
        },
        ...options.where
      },
      include: this.defaultIncludes,
      order: options.order || [['createdAt', 'DESC']],
      limit: options.limit,
      offset: options.offset
    });
  }

  _calculateDiscount(type, value, subtotal) {
    if (!type || !value) return 0;
    if (type === 'percentage') {
      return (subtotal * value) / 100;
    }
    return value;
  }


  async _createCreditSplitPaymentSale(body, req) {
    if (req.transaction || req.existingTransaction) {
      throw splitError('Credit split checkout cannot run inside a caller-owned transaction.', 400, 'CALLER_TRANSACTION_UNSUPPORTED');
    }

    const authz = req.authz;
    const organizationId = Number(authz?.tenant?.organizationId);
    const shopId = Number(authz?.scope?.activeShopId);
    const actorId = authz?.identity?.id;
    const actorIsEmployee = Boolean(authz?.identity?.isEmployee);

    if (!Number.isSafeInteger(organizationId) || organizationId <= 0 ||
        !Number.isSafeInteger(shopId) || shopId <= 0 ||
        actorId === null || actorId === undefined ||
        typeof authz?.scope?.hasShopAccess !== 'function' ||
        !authz.scope.hasShopAccess(shopId)) {
      throw splitError('Credit split checkout requires a valid active organization and shop authorization context.', 403, 'CREDIT_SPLIT_TENANT_CONTEXT_INVALID');
    }

    if (typeof authz?.permissions?.has !== 'function' || !authz.permissions.has('credit.sale')) {
      throw splitError('User lacks credit.sale permission to create credit sales.', 403, 'CREDIT_SALE_UNAUTHORIZED');
    }

    const shop = await Shop.findOne({ where: { id: shopId, organizationId, active: true } });
    if (!shop) {
      throw splitError('Active shop not found in the authorized organization.', 404, 'SHOP_NOT_FOUND');
    }

    const rawKey = typeof req.header === 'function'
      ? req.header('Idempotency-Key')
      : req.headers?.['idempotency-key'];
    const cleanIdempotencyKey = normalizeIdempotencyKey(rawKey);
    if (!cleanIdempotencyKey) {
      throw splitError('Idempotency-Key header is required for credit split checkout.', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    }

    const {
      items,
      payments,
      customerId: rawCustomerId,
      discount = 0,
      discountType,
      discountValue,
      discountReason,
      managerApprovalId,
      managerPassword,
      tax = 0,
      total: frontendTotal,
      creditDueDate,
      dueDate
    } = body || {};

    if (!Array.isArray(items) || items.length === 0) {
      throw splitError('Sale must include at least one item.', 400, 'SALE_ITEMS_REQUIRED');
    }
    if (!Array.isArray(payments) || payments.length < 2) {
      throw splitError('Credit split sale must include at least one real payment leg and one credit leg.', 400, 'SPLIT_PAYMENT_LEGS_REQUIRED');
    }
    if (payments.length > 4) {
      throw splitError('Credit split checkout supports at most four payment legs.', 400, 'TOO_MANY_SPLIT_PAYMENT_LEGS');
    }

    const customerId = Number(rawCustomerId);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) {
      throw splitError('A registered customer is required for credit split checkout.', 400, 'CUSTOMER_REQUIRED_FOR_CREDIT');
    }

    if (creditDueDate !== undefined && creditDueDate !== null &&
        dueDate !== undefined && dueDate !== null && creditDueDate !== dueDate) {
      throw splitError('Conflicting credit due date values were supplied.', 400, 'CONFLICTING_CREDIT_DUE_DATE');
    }
    const canonicalDueDate = creditDueDate !== undefined && creditDueDate !== null ? creditDueDate : dueDate;

    const normalizedPayments = payments.map((pay, index) => {
      if (!pay || typeof pay !== 'object' || Array.isArray(pay)) {
        throw splitError('Each payment leg must be a valid object.', 400, 'INVALID_PAYMENT_LEG');
      }
      const paymentMethod = typeof pay.paymentMethod === 'string' ? pay.paymentMethod.trim().toLowerCase() : '';
      if (!['cash', 'mpesa', 'card', 'credit'].includes(paymentMethod)) {
        throw splitError('Invalid payment method in split payment leg.', 400, 'INVALID_PAYMENT_METHOD');
      }
      const amountCents = splitAmountToCents(pay.amount, 'Payment leg ' + (index + 1) + ' amount');
      if (amountCents <= 0) {
        throw splitError('Every split payment leg must have an amount greater than zero.', 400, 'INVALID_PAYMENT_AMOUNT');
      }
      const gatewayRef = pay.gatewayRef === undefined || pay.gatewayRef === null
        ? null
        : (typeof pay.gatewayRef === 'string' ? pay.gatewayRef.trim() : null);
      if (pay.gatewayRef !== undefined && pay.gatewayRef !== null && typeof pay.gatewayRef !== 'string') {
        throw splitError('Payment gateway references must be strings.', 400, 'INVALID_GATEWAY_REFERENCE');
      }
      if ((paymentMethod === 'mpesa' || paymentMethod === 'card') && !gatewayRef) {
        throw splitError('Confirmed M-Pesa and Card payment references are required.', 400, 'GATEWAY_REFERENCE_REQUIRED');
      }
      if (paymentMethod === 'cash' && gatewayRef) {
        throw splitError('Cash payment legs cannot contain gateway references.', 400, 'INVALID_GATEWAY_REFERENCE');
      }
      if (paymentMethod === 'credit' && gatewayRef) {
        throw splitError('Credit payment legs cannot contain gateway references.', 400, 'INVALID_GATEWAY_REFERENCE');
      }
      return { paymentMethod, amountCents, gatewayRef, originalIndex: index };
    });

    const creditLegs = normalizedPayments.filter((pay) => pay.paymentMethod === 'credit');
    const realPaymentLegs = normalizedPayments.filter((pay) => pay.paymentMethod !== 'credit');
    if (creditLegs.length !== 1) {
      throw splitError('A credit split sale must contain exactly one credit leg.', 400, 'INVALID_CREDIT_LEG_COUNT');
    }
    if (realPaymentLegs.length === 0) {
      throw splitError('Credit-only split checkout is not supported. Use the single-payment credit checkout.', 400, 'CREDIT_ONLY_SPLIT_NOT_ALLOWED');
    }
    if (normalizedPayments.some((pay) => pay.paymentMethod === 'cash') &&
        (splitAmountToCents(body.changeAmount || 0, 'Change amount') > 0 ||
         splitAmountToCents(body.change || 0, 'Change') > 0)) {
      throw splitError('Cash change is not supported when a sale includes customer credit.', 400, 'CASH_CHANGE_WITH_CREDIT_NOT_ALLOWED');
    }

    const creditAmountCents = creditLegs[0].amountCents;
    const realPaymentsCents = realPaymentLegs.reduce((sum, pay) => sum + pay.amountCents, 0);
    if (!Number.isSafeInteger(realPaymentsCents) || realPaymentsCents <= 0) {
      throw splitError('At least one positive real payment amount is required.', 400, 'INVALID_REAL_PAYMENT_TOTAL');
    }

    const itemFingerprint = items.map((item) => ({
      productId: String(item?.productId ?? ''),
      quantity: Number(item?.quantity),
      discount: item?.discount === undefined || item?.discount === null ? 0 : String(item.discount),
      discountType: item?.discountType || null,
      discountValue: item?.discountValue === undefined || item?.discountValue === null ? null : String(item.discountValue)
    })).sort((a, b) => a.productId.localeCompare(b.productId));

    const paymentFingerprint = normalizedPayments.map((pay) => ({
      paymentMethod: pay.paymentMethod,
      amountCents: pay.amountCents,
      gatewayRef: pay.gatewayRef
    })).sort((a, b) =>
      a.paymentMethod.localeCompare(b.paymentMethod) ||
      a.amountCents - b.amountCents ||
      String(a.gatewayRef || '').localeCompare(String(b.gatewayRef || ''))
    );

    const receiptTokenHash = body.receiptToken
      ? crypto.createHash('sha256').update(String(body.receiptToken)).digest('hex')
      : null;
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      shopId,
      organizationId,
      customerId,
      dueDate: canonicalDueDate || null,
      items: itemFingerprint,
      discount: String(discount),
      discountType: discountType || null,
      discountValue: discountValue === undefined || discountValue === null ? null : String(discountValue),
      tax: String(tax),
      payments: paymentFingerprint,
      receiptNumber: body.receiptNumber || null,
      receiptTokenHash
    })).digest('hex');

    const existingSale = await Sale.findOne({
      where: { idempotencyKey: cleanIdempotencyKey, shopId },
      include: this.defaultIncludes
    });
    if (existingSale) {
      const existingHash = existingSale.metadata?.requestHash;
      if (!existingHash || existingHash !== requestHash) {
        throw splitError('The idempotency key was already used with a different or unverifiable request.', 409, 'IDEMPOTENCY_KEY_REUSED');
      }
      return existingSale;
    }

    const user = {
      ...(req.user || {}),
      id: actorId,
      isEmployee: actorIsEmployee
    };
    const verifiedApproverName = await verifyDiscountApprovalIfNeeded({
      shopId,
      user,
      cartDiscountType: discountType,
      cartDiscountValue: discountValue,
      items,
      managerApprovalId,
      managerPassword
    });

    const seenGatewayReferences = new Set();
    const gatewayLegs = normalizedPayments.filter((pay) => pay.paymentMethod === 'mpesa' || pay.paymentMethod === 'card');
    for (const leg of gatewayLegs) {
      const refKey = leg.paymentMethod + ':' + leg.gatewayRef;
      if (seenGatewayReferences.has(refKey)) {
        throw splitError('A confirmed gateway payment cannot be applied more than once.', 409, 'DUPLICATE_GATEWAY_REFERENCE');
      }
      seenGatewayReferences.add(refKey);
    }

    let createdSaleId = null;
    let committedInvoiceNumber = null;
    let committedSaleTotal = 0;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const transaction = await sequelize.transaction();
      try {
        const lockedPendingPayments = [];
        const sortedGatewayLegs = gatewayLegs.slice().sort((a, b) =>
          (a.paymentMethod + ':' + a.gatewayRef).localeCompare(b.paymentMethod + ':' + b.gatewayRef)
        );

        for (const leg of sortedGatewayLegs) {
          const pendingWhere = leg.paymentMethod === 'card'
            ? {
                checkoutRequestId: leg.gatewayRef,
                shopId,
                paymentChannel: 'card',
                status: 'confirmed'
              }
            : {
                shopId,
                paymentChannel: 'mpesa',
                status: 'confirmed',
                [Op.and]: [sequelize.where(sequelize.json('saleData.paymentReference'), leg.gatewayRef)]
              };

          const pendingMatches = await PendingPayment.findAll({
            where: pendingWhere,
            transaction,
            lock: transaction.LOCK.UPDATE,
            limit: 2
          });
          if (pendingMatches.length !== 1) {
            throw splitError('A gateway payment reference must resolve to exactly one confirmed payment for this shop.', 409, 'GATEWAY_PAYMENT_NOT_CONFIRMED');
          }
          const pendingPayment = pendingMatches[0];

          if (Number(pendingPayment.shopId) !== shopId || pendingPayment.status !== 'confirmed') {
            throw splitError('A gateway payment reference is not confirmed for this shop.', 409, 'GATEWAY_PAYMENT_NOT_CONFIRMED');
          }

          const pendingData = pendingPayment.saleData || {};
          if ((Array.isArray(pendingData.items) && pendingData.items.length > 0) || pendingData.saleId) {
            throw splitError('This gateway payment is already associated with a standard sale and cannot be reused in split checkout.', 409, 'GATEWAY_PAYMENT_ALREADY_SETTLED');
          }
          if (pendingData.splitPaymentClaim) {
            const existingClaim = pendingData.splitPaymentClaim;
            if (existingClaim.idempotencyKey === cleanIdempotencyKey && existingClaim.saleId) {
              const claimedSale = await Sale.findOne({
                where: { id: existingClaim.saleId, shopId },
                include: this.defaultIncludes,
                transaction
              });
              const claimedHash = claimedSale?.metadata?.requestHash;
              if (claimedSale && claimedHash && claimedHash === requestHash) {
                await transaction.rollback();
                return claimedSale;
              }
              throw splitError('The gateway payment is claimed by an unverifiable or conflicting sale.', 409, 'IDEMPOTENCY_KEY_REUSED');
            }
            throw splitError('This gateway payment has already been applied to another sale.', 409, 'GATEWAY_PAYMENT_ALREADY_CLAIMED');
          }

          let confirmedAmountCents;
          let providerReference;
          if (leg.paymentMethod === 'mpesa') {
            if (String(pendingData.paymentProvider || '').toLowerCase() !== 'mpesa' ||
                pendingData.confirmedAmount === undefined || pendingData.confirmedAmount === null ||
                !pendingData.paymentReference || pendingData.paymentReference !== leg.gatewayRef) {
              throw splitError('M-Pesa confirmation details are incomplete; the payment cannot be applied.', 409, 'MPESA_CONFIRMATION_INCOMPLETE');
            }
            confirmedAmountCents = splitAmountToCents(pendingData.confirmedAmount, 'Confirmed M-Pesa amount');
            const requestedAmountCents = splitAmountToCents(pendingPayment.amount, 'Requested M-Pesa amount');
            if (confirmedAmountCents !== requestedAmountCents) {
              throw splitError('The actual M-Pesa amount does not exactly match the amount requested from the provider.', 409, 'GATEWAY_PAYMENT_AMOUNT_MISMATCH');
            }
            providerReference = pendingData.paymentReference;
          } else {
            if (!pendingPayment.checkoutRequestId) {
              throw splitError('Card verification details are incomplete; the payment cannot be applied.', 409, 'CARD_CONFIRMATION_INCOMPLETE');
            }
            // The card verification endpoint marks a pending payment confirmed only after
            // an exact gateway amount and currency comparison against PendingPayment.amount.
            // Use the stable checkout reference if optional provider metadata was not persisted.
            confirmedAmountCents = splitAmountToCents(pendingPayment.amount, 'Verified card amount');
            providerReference = pendingData.paymentReference || pendingPayment.checkoutRequestId;
          }

          if (confirmedAmountCents !== leg.amountCents) {
            throw splitError('The confirmed gateway amount does not exactly match its split payment leg.', 409, 'GATEWAY_PAYMENT_AMOUNT_MISMATCH');
          }

          lockedPendingPayments.push({ pendingPayment, providerReference, paymentMethod: leg.paymentMethod });
        }

        const customerRecord = await Customer.findOne({
          where: { id: customerId, organizationId },
          transaction
        });
        if (!customerRecord) {
          throw splitError('Customer not found in this organization.', 404, 'CUSTOMER_NOT_FOUND');
        }

        const { lockedProducts, productMap } = await aggregateAndLockInventory({
          shopId,
          organizationId,
          items,
          transaction
        });

        let subtotalCents = 0;
        let totalItemDiscountCents = 0;
        const saleItems = [];

        for (const item of items) {
          const product = productMap.get(Number(item.productId));
          if (!product) {
            throw splitError('A sale product is unavailable in the active shop.', 400, 'INVALID_SALE_PRODUCT');
          }
          const quantity = Number(item.quantity);
          if (!Number.isSafeInteger(quantity) || quantity <= 0) {
            throw splitError('Sale item quantities must be positive whole numbers.', 400, 'INVALID_ITEM_QUANTITY');
          }
          const unitPriceCents = splitAmountToCents(product.price, 'Product price');
          const itemSubtotalCents = unitPriceCents * quantity;
          const itemDiscountCents = splitAmountToCents(item.discount || 0, 'Item discount');
          if (!Number.isSafeInteger(itemSubtotalCents) || itemDiscountCents > itemSubtotalCents) {
            throw splitError('Item discount cannot exceed the item subtotal.', 400, 'INVALID_ITEM_DISCOUNT');
          }
          subtotalCents += itemSubtotalCents;
          totalItemDiscountCents += itemDiscountCents;
          saleItems.push({
            productId: product.id,
            quantity,
            unitPrice: splitCentsToAmount(unitPriceCents),
            price: splitCentsToAmount(unitPriceCents),
            subtotal: splitCentsToAmount(itemSubtotalCents - itemDiscountCents),
            discount: splitCentsToAmount(itemDiscountCents),
            discountType: item.discountType || null,
            discountValue: item.discountValue ? parseFloat(item.discountValue) : null,
            metadata: {
              discountReason: item.discountReason || null,
              discountApprovedBy: discountRequiresApproval(item.discountType, item.discountValue)
                ? verifiedApproverName
                : null
            }
          });
        }

        const cartDiscountCents = splitAmountToCents(discount || 0, 'Cart discount');
        const taxCents = splitAmountToCents(tax || 0, 'Tax');
        const totalDiscountCents = totalItemDiscountCents + cartDiscountCents;
        const serverTotalCents = Math.max(0, subtotalCents + taxCents - totalDiscountCents);
        if (!Number.isSafeInteger(serverTotalCents) || serverTotalCents <= 0) {
          throw splitError('The calculated sale total must be greater than zero.', 400, 'INVALID_SALE_TOTAL');
        }
        if (frontendTotal !== undefined && frontendTotal !== null &&
            splitAmountToCents(frontendTotal, 'Submitted sale total') !== serverTotalCents) {
          throw splitError('Price mismatch. Please refresh and retry.', 400, 'SALE_TOTAL_MISMATCH');
        }

        const totalPaymentCents = normalizedPayments.reduce((sum, pay) => sum + pay.amountCents, 0);
        if (totalPaymentCents !== serverTotalCents ||
            realPaymentsCents + creditAmountCents !== serverTotalCents) {
          throw splitError('Real payments plus customer credit must exactly equal the server-calculated sale total.', 400, 'SPLIT_PAYMENT_TOTAL_MISMATCH');
        }

        const invoiceNumber = await generateNextInvoiceNumber({ shopId, transaction });
        const resolvedUserId = !actorIsEmployee && Number.isSafeInteger(Number(actorId))
          ? Number(actorId)
          : null;

        let hashedReceiptToken = null;
        if (body.receiptToken) {
          if (!new RegExp('^[A-Za-z0-9_-]{22}$').test(body.receiptToken)) {
            throw splitError('Invalid receiptToken format.', 400, 'INVALID_RECEIPT_TOKEN');
          }
          hashedReceiptToken = crypto.createHash('sha256').update(body.receiptToken).digest('hex');
        }
        if (body.receiptNumber) {
          if (!new RegExp('^R-[A-Z0-9]{4}-[0-9]{6}$').test(body.receiptNumber)) {
            throw splitError('Invalid receiptNumber format.', 400, 'INVALID_RECEIPT_NUMBER');
          }
          const existingByReceipt = await Sale.findOne({
            where: { shopId, receiptNumber: body.receiptNumber },
            transaction,
            lock: transaction.LOCK.UPDATE
          });
          if (existingByReceipt && existingByReceipt.idempotencyKey !== cleanIdempotencyKey) {
            throw splitError('Receipt number is already associated with another sale.', 409, 'RECEIPT_NUMBER_ALREADY_EXISTS');
          }
        }
        if (hashedReceiptToken) {
          const existingByToken = await Sale.findOne({
            where: { receiptTokenHash: hashedReceiptToken },
            transaction,
            lock: transaction.LOCK.UPDATE
          });
          if (existingByToken && existingByToken.idempotencyKey !== cleanIdempotencyKey) {
            throw splitError('Receipt token is already associated with another sale.', 409, 'RECEIPT_TOKEN_ALREADY_EXISTS');
          }
        }

        const serverTotal = splitCentsToAmount(serverTotalCents);
        const realPayments = splitCentsToAmount(realPaymentsCents);
        const creditAmount = splitCentsToAmount(creditAmountCents);
        const totalDiscount = splitCentsToAmount(totalDiscountCents);
        const cashierNameSnapshot = body.cashierName || req.user?.name ||
          (req.user?.firstName ? (req.user.firstName + ' ' + (req.user.lastName || '')).trim() : null) ||
          req.user?.username || 'Cashier';

        const sale = await Sale.create({
          status: 'completed',
          saleStatus: 'completed',
          receiptNumber: body.receiptNumber || null,
          receiptTokenHash: hashedReceiptToken,
          cashierName: cashierNameSnapshot,
          taxAmount: splitCentsToAmount(taxCents),
          taxRate: body.taxRate !== undefined && body.taxRate !== null ? parseFloat(body.taxRate) : 0,
          taxInclusive: body.taxInclusive !== undefined && body.taxInclusive !== null ? Boolean(body.taxInclusive) : null,
          changeAmount: 0,
          invoiceNumber,
          idempotencyKey: cleanIdempotencyKey,
          subtotal: splitCentsToAmount(subtotalCents),
          tax: splitCentsToAmount(taxCents),
          discount: totalDiscount,
          discountType: discountType || null,
          discountValue: discountValue ? parseFloat(discountValue) : null,
          total: serverTotal,
          paymentMethod: 'split',
          paymentAmount: realPayments,
          change: 0,
          paymentStatus: 'partially_paid',
          amountPaid: realPayments,
          amountDue: creditAmount,
          creditApprovedBy: String(actorId),
          creditDueDate: null,
          customerName: customerRecord.name,
          customerLocation: customerRecord.location || null,
          customerPhone: customerRecord.phone || null,
          customerEmail: customerRecord.email || null,
          customerId,
          userId: resolvedUserId,
          employeeId: actorIsEmployee ? actorId : null,
          notes: body.notes || null,
          shopId,
          metadata: {
            discountReason: discountReason || null,
            discountApprovedBy: discountRequiresApproval(discountType, discountValue) ? verifiedApproverName : null,
            requestHash,
            splitPaymentBreakdown: normalizedPayments.map((pay) => ({
              paymentMethod: pay.paymentMethod,
              amount: splitCentsToAmount(pay.amountCents)
            }))
          }
        }, { transaction });

        await Promise.all(saleItems.map((item) => SaleItem.create({
          ...item,
          saleId: sale.id,
          shopId
        }, { transaction })));

        await decrementAggregatedInventory({
          lockedProducts,
          shopId,
          organizationId,
          invoiceNumber,
          user,
          transaction
        });

        for (const pay of realPaymentLegs) {
          const verifiedGateway = lockedPendingPayments.find((entry) =>
            entry.paymentMethod === pay.paymentMethod &&
            entry.providerReference &&
            (pay.paymentMethod === 'mpesa'
              ? entry.providerReference === pay.gatewayRef
              : entry.pendingPayment.checkoutRequestId === pay.gatewayRef)
          );
          await SalePayment.create({
            saleId: sale.id,
            shopId,
            paymentMethod: pay.paymentMethod,
            amount: splitCentsToAmount(pay.amountCents),
            gatewayRef: pay.paymentMethod === 'cash' ? null : (verifiedGateway?.providerReference || pay.gatewayRef),
            paymentReference: pay.paymentMethod === 'cash' ? null : (verifiedGateway?.providerReference || pay.gatewayRef),
            paymentProvider: pay.paymentMethod === 'cash' ? null : pay.paymentMethod,
            status: 'completed',
            paidAt: new Date(),
            processedBy: actorIsEmployee ? actorId : null
          }, { transaction });
        }

        const creditResult = await CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount,
          customerId,
          organizationId,
          shopId,
          actor: user,
          dueDate: canonicalDueDate,
          transaction
        });
        await sale.update({ creditDueDate: creditResult.creditDueDate }, { transaction });

        await customerRecord.update({
          totalPurchases: Number(customerRecord.totalPurchases || 0) + serverTotal,
          loyaltyPoints: Number(customerRecord.loyaltyPoints || 0) + Math.floor(serverTotal),
          lastVisit: new Date()
        }, { transaction });

        for (const entry of lockedPendingPayments) {
          const nextSaleData = {
            ...(entry.pendingPayment.saleData || {}),
            splitPaymentClaim: {
              saleId: sale.id,
              idempotencyKey: cleanIdempotencyKey,
              claimedAt: new Date().toISOString()
            }
          };
          await entry.pendingPayment.update({ saleData: nextSaleData }, { transaction });
        }

        await transaction.commit();
        createdSaleId = sale.id;
        committedInvoiceNumber = invoiceNumber;
        committedSaleTotal = serverTotal;
        break;
      } catch (error) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          logger.warn('Credit split transaction rollback failed.', { message: rollbackError.message });
        }

        if (isIdempotencyUniqueError(error)) {
          const concurrentSale = await Sale.findOne({
            where: { idempotencyKey: cleanIdempotencyKey, shopId },
            include: this.defaultIncludes
          });
          if (concurrentSale) {
            const existingHash = concurrentSale.metadata?.requestHash;
            if (!existingHash || existingHash !== requestHash) {
              throw splitError('The idempotency key was already used with a different or unverifiable request.', 409, 'IDEMPOTENCY_KEY_REUSED');
            }
            return concurrentSale;
          }
          throw error;
        }

        if (isRetryableSplitTransactionError(error) && attempt < 2) {
          continue;
        }
        throw error;
      }
    }

    if (!createdSaleId) {
      throw splitError('Credit split checkout could not be completed.', 500, 'CREDIT_SPLIT_CHECKOUT_FAILED');
    }

    try {
      const { invalidateAnalyticsCache } = require('../utils/analyticsCache');
      invalidateAnalyticsCache(shopId);
      await invalidateShopProductCache(shopId);
    } catch (cacheError) {
      logger.warn('Credit split sale cache invalidation failed after commit.', { message: cacheError.message });
    }

    try {
      const { logActivity } = require('../middleware/logger');
      await logActivity({
        shopId,
        performedBy: actorId,
        performedByType: actorIsEmployee ? 'employee' : 'user',
        action: 'SALE_CREATED',
        entity: 'Sale',
        entityId: createdSaleId,
        details: 'Created credit split sale ' + committedInvoiceNumber + ' with total ' + committedSaleTotal
      });
    } catch (logError) {
      logger.warn('Credit split sale activity logging failed after commit.', { message: logError.message });
    }

    return Sale.findByPk(createdSaleId, { include: this.defaultIncludes });
  }

  async createSplitPaymentSale(body, req) {
    if (Array.isArray(body?.payments) && body.payments.some((pay) => String(pay?.paymentMethod || '').trim().toLowerCase() === 'credit')) {
      return this._createCreditSplitPaymentSale(body, req);
    }

    const {
      items,
      payments,
      discount = 0,
      discountType,
      discountValue,
      discountReason,
      managerApprovalId,
      managerPassword,
      tax = 0,
      total: frontendTotal,
      customerId,
      customer,
      idempotencyKey
    } = body;
    const shopId = req.shopId || req.user.shopId;
    const user = req.user;
    let organizationId = req.organizationId || user?.organizationId;
    if (!organizationId && shopId) {
      const { Shop } = require('../models');
      const shop = await Shop.findByPk(shopId, { attributes: ['organizationId'] });
      organizationId = shop?.organizationId;
    }

    if (!Array.isArray(items) || items.length === 0) {
      const err = new Error('Sale must include at least one item');
      err.statusCode = 400;
      throw err;
    }

    if (!Array.isArray(payments) || payments.length < 2) {
      const err = new Error('Split sale must include at least two payment legs');
      err.statusCode = 400;
      throw err;
    }

    const rawIdempotencyKey = req.header('Idempotency-Key') || req.header('idempotency-key') || body.idempotencyKey;
    const cleanIdempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = generateSaleFingerprint({ ...body, payments, paymentMethod: 'split' }, shopId);

    // Idempotency check: if a sale with this key already exists, return it
    // as-is rather than creating a duplicate. Checked before opening a
    // transaction so a retried/duplicate request short-circuits immediately.
    if (cleanIdempotencyKey) {
      const existingSale = await Sale.findOne({
        where: { idempotencyKey: cleanIdempotencyKey, shopId },
        include: this.defaultIncludes
      });
      if (existingSale) {
        const existingHash = existingSale.metadata?.requestHash;
        if (existingHash && existingHash !== requestHash) {
          const err = new Error('The idempotency key was already used with a different request.');
          err.statusCode = 409;
          err.code = 'IDEMPOTENCY_KEY_REUSED';
          throw err;
        }
        return existingSale;
      }
    }

    // Same server-side discount authorization check used by single-payment
    // sales — shared via utils/discountApproval so the two paths can't drift
    // out of sync on this again. Done before opening the transaction since
    // it involves an async password comparison, not a DB write.
    const verifiedApproverName = await verifyDiscountApprovalIfNeeded({
      shopId,
      user,
      cartDiscountType: discountType,
      cartDiscountValue: discountValue,
      items,
      managerApprovalId,
      managerPassword
    });

    const t = await sequelize.transaction();
    try {
      // Calculate serverTotal and verify stock
      const { lockedProducts, productMap } = await aggregateAndLockInventory({
        shopId,
        organizationId,
        items,
        transaction: t
      });

      let subtotal = 0;
      const saleItems = [];

      for (const item of items) {
        const product = productMap.get(Number(item.productId));
        const itemPrice = product.price;
        const itemSubtotal = itemPrice * item.quantity;
        subtotal += itemSubtotal;

        const itemDiscountAmount = parseFloat(item.discount || 0);
        saleItems.push({
          productId: product.id,
          quantity: item.quantity,
          unitPrice: product.price,
          price: itemPrice,
          subtotal: Math.max(0, itemSubtotal - itemDiscountAmount),
          discount: itemDiscountAmount,
          discountType: item.discountType || null,
          discountValue: item.discountValue ? parseFloat(item.discountValue) : null,
          metadata: {
            discountReason: item.discountReason || null,
            // Only trust the approval we ourselves just verified above, and
            // only attach it to items whose discount actually needed it.
            discountApprovedBy: discountRequiresApproval(item.discountType, item.discountValue)
              ? verifiedApproverName
              : null
          }
        });
      }

      const totalItemDiscounts = saleItems.reduce((sum, si) => sum + (parseFloat(si.discount || 0)), 0);
      const cartDiscountAmount = parseFloat(discount || 0);
      const totalDiscount = totalItemDiscounts + cartDiscountAmount;
      const serverTotal = Math.max(0, subtotal + parseFloat(tax || 0) - totalDiscount);

      // Validate pricing
      if (frontendTotal !== undefined && Math.abs(serverTotal - parseFloat(frontendTotal)) > 0.01) {
        const err = new Error('Price mismatch. Please refresh and retry.');
        err.statusCode = 400;
        throw err;
      }

      // Validate payment methods and sum
      let sumPayments = 0;
      const allowedMethods = ['cash', 'mpesa', 'card', 'credit'];
      for (const pay of payments) {
        if (!allowedMethods.includes(pay.paymentMethod)) {
          const err = new Error(`Invalid payment method: ${pay.paymentMethod}`);
          err.statusCode = 400;
          throw err;
        }
        if (pay.paymentMethod === 'mpesa' && !pay.gatewayRef) {
          const err = new Error('Unconfirmed M-Pesa leg in split payment');
          err.statusCode = 400;
          throw err;
        }
        if (pay.paymentMethod === 'card' && !pay.gatewayRef) {
          const err = new Error('Unconfirmed card leg in split payment');
          err.statusCode = 400;
          throw err;
        }
        sumPayments += parseFloat(pay.amount || 0);
      }

      if (sumPayments < serverTotal - 0.01) {
        const err = new Error('Insufficient payment amount.');
        err.statusCode = 400;
        throw err;
      }

      // Generate invoiceNumber using atomic sequence utility
      const invoiceNumber = await generateNextInvoiceNumber({ shopId, transaction: t });

      // Resolve userId
      const jwtId = user?.id;
      const resolvedUserId = (typeof jwtId === 'number')
        ? jwtId
        : (typeof jwtId === 'string' && /^\d+$/.test(jwtId))
          ? parseInt(jwtId, 10)
          : null;

      let receiptTokenHash = null;
      if (body.receiptToken) {
        if (!/^[A-Za-z0-9_-]{22}$/.test(body.receiptToken)) {
          const err = new Error('Invalid receiptToken format');
          err.statusCode = 400;
          throw err;
        }
        receiptTokenHash = crypto.createHash('sha256').update(body.receiptToken).digest('hex');
      }

      if (body.receiptNumber) {
        if (!/^R-[A-Z0-9]{4}-\d{6}$/.test(body.receiptNumber)) {
          const err = new Error(`Invalid receiptNumber format '${body.receiptNumber}'. Expected format: R-XXXX-NNNNNN`);
          err.statusCode = 400;
          throw err;
        }
        const existingByReceipt = await Sale.findOne({ where: { shopId, receiptNumber: body.receiptNumber } });
        if (existingByReceipt && (!cleanIdempotencyKey || existingByReceipt.idempotencyKey !== cleanIdempotencyKey)) {
          const err = new Error(`Receipt number '${body.receiptNumber}' already exists for this shop with a different idempotency key.`);
          err.statusCode = 409;
          err.code = 'RECEIPT_NUMBER_ALREADY_EXISTS';
          throw err;
        }
      }

      if (receiptTokenHash) {
        const existingByToken = await Sale.findOne({ where: { receiptTokenHash } });
        if (existingByToken && (!cleanIdempotencyKey || existingByToken.idempotencyKey !== cleanIdempotencyKey)) {
          const err = new Error('Receipt token already exists with a different idempotency key.');
          err.statusCode = 409;
          err.code = 'RECEIPT_TOKEN_ALREADY_EXISTS';
          throw err;
        }
      }

      const cashierNameSnapshot = body.cashierName || user?.name || (user?.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : null) || user?.username || 'Cashier';

      // Insert Sales row
      const newSale = await Sale.create({
        status: 'completed',
        saleStatus: 'completed',
        receiptNumber: body.receiptNumber || null,
        receiptTokenHash,
        cashierName: cashierNameSnapshot,
        taxAmount: body.taxAmount !== undefined && body.taxAmount !== null ? parseFloat(body.taxAmount) : (parseFloat(tax || 0) || null),
        taxRate: body.taxRate !== undefined && body.taxRate !== null ? parseFloat(body.taxRate) : 0.00,
        taxInclusive: body.taxInclusive !== undefined && body.taxInclusive !== null ? Boolean(body.taxInclusive) : null,
        changeAmount: body.changeAmount !== undefined && body.changeAmount !== null ? parseFloat(body.changeAmount) : (sumPayments > serverTotal ? sumPayments - serverTotal : 0),
        invoiceNumber,
        idempotencyKey: idempotencyKey || null,
        subtotal,
        tax,
        discount: totalDiscount,
        discountType: discountType || null,
        discountValue: discountValue ? parseFloat(discountValue) : null,
        total: serverTotal,
        paymentMethod: 'split',
        paymentAmount: sumPayments,
        change: sumPayments > serverTotal ? sumPayments - serverTotal : 0,
        paymentStatus: 'completed',
        customerName: customer?.name || WALK_IN_CUSTOMER_NAME,
        customerLocation: customer?.location || null,
        customerPhone: customer?.phone || null,
        customerEmail: customer?.email || null,
        customerId,
        userId: !user?.isEmployee ? resolvedUserId : null,
        employeeId: user?.isEmployee ? user.id : null,
        notes: body.notes,
        shopId,
        metadata: {
          discountReason: discountReason || null,
          discountApprovedBy: discountRequiresApproval(discountType, discountValue) ? verifiedApproverName : null,
          requestHash
        }
      }, { transaction: t });

      // Insert SaleItems rows
      await Promise.all(saleItems.map(item =>
        SaleItem.create({
          ...item,
          saleId: newSale.id,
          shopId
        }, { transaction: t })
      ));

      // Decrement stock on Inventory once per aggregated product
      await decrementAggregatedInventory({
        lockedProducts,
        shopId,
        organizationId,
        invoiceNumber,
        user,
        transaction: t
      });

      // Insert SalePayments rows
      await Promise.all(payments.map(pay =>
        SalePayment.create({
          saleId: newSale.id,
          shopId,
          paymentMethod: pay.paymentMethod,
          amount: pay.amount,
          gatewayRef: pay.gatewayRef || null,
          paidAt: new Date(),
          processedBy: user?.isEmployee ? user.id : null,
        }, { transaction: t })
      ));

      const resolvedCustomerId = customerId || customer?.id || null;
      let finalCustomerId = resolvedCustomerId;
      const isWalkIn = !resolvedCustomerId && (!customer?.name || customer.name === WALK_IN_CUSTOMER_NAME);

      if (!isWalkIn) {
        if (resolvedCustomerId) {
          const existingCustomer = await Customer.findOne({
            where: { id: resolvedCustomerId, organizationId },
            transaction: t
          });
          if (existingCustomer) {
            const loyaltyPoints = Math.floor(serverTotal);
            await existingCustomer.update({
              totalPurchases: parseFloat(existingCustomer.totalPurchases || 0) + serverTotal,
              loyaltyPoints: (existingCustomer.loyaltyPoints || 0) + loyaltyPoints,
              lastVisit: new Date(),
              ...(customer?.email && { email: customer.email }),
              ...(customer?.phone && { phone: customer.phone }),
              ...(customer?.location && { location: customer.location })
            }, { transaction: t });
          }
        } else if (customer && customer.name && customer.name !== WALK_IN_CUSTOMER_NAME) {
          let customerRecord = await Customer.findOne({
            where: {
              organizationId,
              [Op.or]: [
                ...(customer.email ? [{ email: customer.email }] : []),
                ...(customer.phone ? [{ phone: customer.phone }] : []),
                { name: customer.name }
              ]
            },
            transaction: t
          });

          if (!customerRecord) {
            customerRecord = await Customer.create({
              name: customer.name,
              email: customer.email || null,
              phone: customer.phone || null,
              location: customer.location || null,
              totalPurchases: serverTotal,
              lastVisit: new Date(),
              organizationId,
              shopId
            }, { transaction: t });
          } else {
            const loyaltyPoints = Math.floor(serverTotal);
            await customerRecord.update({
              totalPurchases: parseFloat(customerRecord.totalPurchases || 0) + serverTotal,
              loyaltyPoints: (customerRecord.loyaltyPoints || 0) + loyaltyPoints,
              lastVisit: new Date(),
              ...(customer.email && { email: customer.email }),
              ...(customer.phone && { phone: customer.phone }),
              ...(customer.location && { location: customer.location })
            }, { transaction: t });
          }

          finalCustomerId = customerRecord.id;
          await newSale.update({ customerId: finalCustomerId }, { transaction: t });
        }
      }

      await t.commit();

      const { invalidateAnalyticsCache } = require('../utils/analyticsCache');
      invalidateAnalyticsCache(shopId);
      await invalidateShopProductCache(shopId);

      const { logActivity } = require('../middleware/logger');
      try {
        await logActivity({
          shopId: shopId,
          performedBy: user?.id,
          performedByType: user?.isEmployee ? 'employee' : 'user',
          action: 'SALE_CREATED',
          entity: 'Sale',
          entityId: newSale.id,
          details: `Created split payment sale ${invoiceNumber} with total ${serverTotal}`
        });
      } catch (logErr) {
        console.warn('Logging activity failed for split sale:', logErr);
      }

      // Fetch the full sale with includes and return it
      const saleWithPayments = await Sale.findByPk(newSale.id, {
        include: this.defaultIncludes
      });
      return saleWithPayments;

    } catch (error) {
      try {
        await t.rollback();
      } catch (rollbackErr) {
        // Ignore rollback failure to let the original error propagate
      }
      if (cleanIdempotencyKey && (isIdempotencyUniqueError(error) || error.name === 'SequelizeUniqueConstraintError' || error.parent?.code === 'ER_DUP_ENTRY' || error.original?.code === 'ER_DUP_ENTRY')) {
        const concurrentSale = await Sale.findOne({
          where: { idempotencyKey: cleanIdempotencyKey, shopId },
          include: this.defaultIncludes
        });
        if (concurrentSale) {
          const existingHash = concurrentSale.metadata?.requestHash;
          if (existingHash && existingHash !== requestHash) {
            const conflictErr = new Error('The idempotency key was already used with a different request.');
            conflictErr.statusCode = 409;
            conflictErr.code = 'IDEMPOTENCY_KEY_REUSED';
            throw conflictErr;
          }
          return concurrentSale;
        }
      }
      throw error;
    }
  }
}

module.exports = new EnhancedSaleService();