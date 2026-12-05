const { validationResult } = require('express-validator');
const crypto = require('crypto');
const { Op } = require('sequelize');
const Sale = require('../models/Sale');
const SaleItem = require('../models/SaleItem');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Customer = require('../models/Customer');
const sequelize = require('../config/database');
const { logActivity } = require('../middleware/logger');
const Employee = require('../models/Employee');
const UuidHelper = require('../utils/uuidHelper');
const User = require('../models/User');
const SaleRefund = require('../models/SaleRefund');
const CreditNote = require('../models/CreditNote');
const { generateNextCreditNoteNumber } = require('../utils/creditNoteSequence');
const SalePayment = require('../models/SalePayment');
const SystemSettings = require('../models/SystemSettings');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const {
  Shop,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation
} = require('../models');
const RefundIdempotency = require('../models/RefundIdempotency');
const logger = require('../utils/logger');
const { parseDate } = require('../utils/dateUtils');
const { WALK_IN_CUSTOMER_NAME } = require('../constants/customer');
const { discountRequiresApproval, verifyDiscountApprovalIfNeeded } = require('../utils/discountApproval');
const { invalidateAnalyticsCache } = require('../utils/analyticsCache');
const { invalidateShopProductCache } = require('../services/productCache');
const { invalidateShopInsightsCache } = require('../services/insightsCacheService');
const CustomerCreditService = require('../services/CustomerCreditService');
const {
  normalizeIdempotencyKey,
  generateSaleFingerprint,
  generateRefundFingerprint,
  isIdempotencyUniqueError,
  isRefundIdempotencyUniqueError
} = require('../utils/idempotencyUtils');
const { isIntegerId } = require('../utils/idKind');
const { REALIZED_SALE_FILTER, withSaleFilter } = require('../constants/saleFilters');
const { summarizeSalesAndCredit, fetchCreditRepayments, fetchCreditWriteOffs } = require('../utils/salesCashCreditSummary');
const { generateNextInvoiceNumber } = require('../utils/invoiceSequence');
const { aggregateAndLockInventory, decrementAggregatedInventory } = require('../utils/inventoryHelpers');

const round2 = (num) => Math.round((parseFloat(num || 0) + Number.EPSILON) * 100) / 100;

// Helper to classify retryable MySQL concurrency errors (1213 deadlock & 1205 timeout)
// Explicitly excludes duplicate-key collisions (handled via idempotency recovery, never retried)
const isRetryableConcurrencyError = (err) => {
  if (!err) return false;
  if (isIdempotencyUniqueError(err)) return false;

  const code = err.code || err.original?.code || err.parent?.code;
  const errno = err.errno || err.original?.errno || err.parent?.errno;
  const sqlState = err.sqlState || err.original?.sqlState || err.parent?.sqlState;

  if (code === 'ER_LOCK_DEADLOCK' || errno === 1213 || sqlState === '40001') return true;
  if (code === 'ER_LOCK_WAIT_TIMEOUT' || errno === 1205) return true;
  if (err.name === 'SequelizeTimeoutError' || err.name === 'SequelizeConnectionTimedOutError') return true;

  return false;
};

// Bounded retry wrapper for checkout-owned transactions
const executeWithBoundedRetry = async (fn, maxAttempts = 3) => {
  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await sequelize.transaction(fn);
    } catch (err) {
      if (attempt < maxAttempts && isRetryableConcurrencyError(err)) {
        const backoffMs = Math.min(50 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 50), 500);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
        continue;
      }
      throw err;
    }
  }
};

const fetchCompleteSaleByIdempotencyKey = async (idempotencyKey, shopId) => {
  return Sale.findOne({
    where: {
      idempotencyKey,
      shopId
    },
    attributes: {
      exclude: ['UserId', 'CustomerId']
    },
    include: [
      {
        model: SaleItem,
        include: [{
          model: Product,
          attributes: ['id', 'name', 'sku', 'price']
        }]
      },
      {
        model: Customer,
        attributes: ['id', 'name', 'email', 'phone', 'location', 'loyaltyPoints']
      },
      {
        model: Employee,
        attributes: ['id', 'firstName', 'lastName', 'email'],
        as: 'Employee'
      }
    ]
  });
};

// Get all sales with pagination
exports.getAllSales = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    // Lean count query separated from eager-loaded page query (H-05 optimization)
    const where = { shopId: req.user.shopId };
    const [total, rows] = await Promise.all([
      Sale.count({ where }),
      Sale.findAll({
        where,
        attributes: {
          exclude: ['UserId', 'CustomerId']
        },
        include: [
          {
            model: SaleItem,
            required: false,
            include: [{
              model: Product,
              required: false,
              attributes: ['id', 'name', 'sku', 'price']
            }]
          },
          {
            model: Customer,
            required: false,
            attributes: ['id', 'name', 'email', 'phone']
          },
          {
            model: Employee,
            attributes: ['id', 'firstName', 'lastName', 'email'],
            required: false
          },
          {
            model: User,
            attributes: ['id', 'name', 'email'],
            required: false
          }
        ],
        order: [['createdAt', 'DESC'], ['id', 'DESC']],
        limit,
        offset
      })
    ]);

    res.json({
      sales: rows,
      total,
      totalPages: Math.ceil(total / limit),
      currentPage: page
    });
  } catch (error) {
    console.error('Error fetching sales:', error);
    res.status(500).json({ error: 'Failed to fetch sales' });
  }
};

const centsToCurrency = (cents) => CustomerCreditService.toCurrency(cents);
const amountToCents = (val, label = 'Amount') => CustomerCreditService.parseMonetaryToCents(val, label);

const createDomainError = (message, statusCode = 400, code = null, details = null) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (details) err.details = details;
  return err;
};

const resolveAuthorizedScope = async (req, transaction = null) => {
  const authzOrgId = req?.authz?.tenant?.organizationId;
  const authzShopId = req?.authz?.scope?.activeShopId;

  const shopId = authzShopId || req?.shopId || req?.user?.shopId || null;
  let organizationId = authzOrgId || req?.organizationId || req?.user?.organizationId || null;

  if (!organizationId && shopId) {
    const shop = await Shop.findByPk(shopId, {
      attributes: ['organizationId'],
      ...(transaction ? { transaction } : {})
    });
    organizationId = shop?.organizationId || null;
  }

  return {
    shopId: shopId !== null && shopId !== undefined ? Number(shopId) : null,
    organizationId: organizationId !== null && organizationId !== undefined ? Number(organizationId) : null
  };
};

const hasCreditSaleMarkers = (sale) => {
  if (!sale) return false;
  const pm = String(sale.paymentMethod || '').trim().toLowerCase();
  if (pm === 'credit') return true;
  if (sale.creditApprovedBy !== null && sale.creditApprovedBy !== undefined && String(sale.creditApprovedBy).trim() !== '') {
    return true;
  }
  if (['unpaid', 'partially_paid'].includes(String(sale.paymentStatus || '').trim().toLowerCase())) {
    return true;
  }
  if (sale.amountDue !== null && sale.amountDue !== undefined && Number(sale.amountDue) > 0) {
    return true;
  }
  if (pm === 'split' && Array.isArray(sale.metadata?.splitPaymentBreakdown)) {
    if (sale.metadata.splitPaymentBreakdown.some((leg) => String(leg?.paymentMethod || '').trim().toLowerCase() === 'credit')) {
      return true;
    }
  }
  return false;
};

const detectCreditBackedSale = async (sale, transaction = null) => {
  if (!sale) return false;
  if (hasCreditSaleMarkers(sale)) return true;
  if (!sale.id || !sale.customerId) return false;
  const ledgerCount = await CustomerCreditLedgerEntry.count({
    where: { saleId: sale.id, entryType: 'CREDIT_SALE' },
    ...(transaction ? { transaction } : {})
  });
  return ledgerCount > 0;
};

const mapRealMethodInfo = (rawMethod) => {
  const m = String(rawMethod || '').trim().toLowerCase();
  if (m === 'cash') {
    return {
      rawMethod: 'cash',
      salePaymentMethod: 'cash',
      refundEnumMethod: 'cash',
      manualPayoutRequired: false
    };
  }
  if (m === 'card' || m === 'bank') {
    return {
      rawMethod: 'card',
      salePaymentMethod: 'card',
      refundEnumMethod: 'card',
      manualPayoutRequired: true
    };
  }
  if (m === 'mpesa') {
    return {
      rawMethod: 'mpesa',
      salePaymentMethod: 'mpesa',
      refundEnumMethod: 'mobile_money',
      manualPayoutRequired: true
    };
  }
  if (m === 'mobile' || m === 'mobile_money') {
    return {
      rawMethod: 'mobile_money',
      salePaymentMethod: 'mobile_money',
      refundEnumMethod: 'mobile_money',
      manualPayoutRequired: true
    };
  }
  if (m === 'store_credit') {
    return {
      rawMethod: 'store_credit',
      salePaymentMethod: 'store_credit',
      refundEnumMethod: 'store_credit',
      manualPayoutRequired: false
    };
  }
  throw createDomainError(
    `Unsupported or non-real payment method '${rawMethod}' encountered while reversing paid funds. Fallback to cash is forbidden.`,
    409,
    'INVALID_REAL_REFUND_METHOD'
  );
};

/**
 * Deterministic LIFO funding planner for Part 2 (genuinely paid money) on
 * credit and credit-split sales:
 *   1. Allocated repayments ordered by payment.paidAt DESC, allocation.createdAt DESC, allocation.id DESC
 *   2. Initial real SalePayment checkout legs ordered by paidAt DESC, id DESC
 *
 * Tracks already-reversed cents per (sale, source) so no source can ever be
 * refunded more than once or above its paid/allocated amount.
 */
const collectAndPlanRealPaymentReversals = async ({
  sale,
  shopId,
  organizationId,
  allocations = [],
  part2Cents,
  transaction
}) => {
  const allSalePayments = await SalePayment.findAll({
    where: { saleId: sale.id, shopId },
    order: [['id', 'ASC']],
    lock: transaction.LOCK.UPDATE,
    transaction
  });

  const paymentIds = [...new Set(
    allocations
      .map((a) => Number(a.paymentId))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
  )].sort((a, b) => a - b);

  const lockedCreditPayments = paymentIds.length > 0
    ? await CustomerCreditPayment.findAll({
      where: { id: { [Op.in]: paymentIds }, organizationId },
      order: [['id', 'ASC']],
      lock: transaction.LOCK.UPDATE,
      transaction
    })
    : [];
  const creditPaymentById = new Map(lockedCreditPayments.map((p) => [Number(p.id), p]));

  for (const alloc of allocations) {
    const cp = creditPaymentById.get(Number(alloc.paymentId));
    if (!cp || cp.status !== 'completed') {
      throw createDomainError(
        `Originating credit repayment ${alloc.paymentId} for allocation ${alloc.id} is missing or not completed.`,
        409,
        'CREDIT_LEDGER_SALE_DISCREPANCY'
      );
    }
  }

  const reversedByAllocId = new Map();
  const reversedBySalePaymentId = new Map();
  const unattributedBySaleMethod = new Map();

  for (const sp of allSalePayments) {
    if (sp.status !== 'completed') continue;
    const spCents = amountToCents(sp.amount, 'SalePayment amount');
    if (spCents >= 0) continue;

    const absCents = Number.isSafeInteger(sp.metadata?.reversedCents)
      ? sp.metadata.reversedCents
      : Math.abs(spCents);
    const srcAllocId = sp.metadata?.sourceAllocationId ? Number(sp.metadata.sourceAllocationId) : null;
    const srcSpId = sp.metadata?.sourceSalePaymentId ? Number(sp.metadata.sourceSalePaymentId) : null;

    if (srcAllocId) {
      reversedByAllocId.set(srcAllocId, (reversedByAllocId.get(srcAllocId) || 0) + absCents);
    } else if (srcSpId) {
      reversedBySalePaymentId.set(srcSpId, (reversedBySalePaymentId.get(srcSpId) || 0) + absCents);
    } else {
      const mKey = String(sp.paymentMethod || '').trim().toLowerCase();
      if (mKey && mKey !== 'credit') {
        unattributedBySaleMethod.set(mKey, (unattributedBySaleMethod.get(mKey) || 0) + absCents);
      }
    }
  }

  // Cross-check originating CustomerCreditPayment.metadata.refundReversals
  for (const alloc of allocations) {
    const cp = creditPaymentById.get(Number(alloc.paymentId));
    const revList = Array.isArray(cp?.metadata?.refundReversals) ? cp.metadata.refundReversals : [];
    const metaReversedCents = revList
      .filter((r) => Number(r.saleId) === Number(sale.id) && Number(r.allocationId) === Number(alloc.id))
      .reduce((sum, r) => sum + (
        Number.isSafeInteger(r.refundedAmountCents)
          ? r.refundedAmountCents
          : amountToCents(r.refundedAmount ?? r.amount ?? 0, 'Recorded payment refund reversal')
      ), 0);
    const spRecorded = reversedByAllocId.get(Number(alloc.id)) || 0;
    if (metaReversedCents > spRecorded) {
      reversedByAllocId.set(Number(alloc.id), metaReversedCents);
    }
  }

  const allocationSources = [...allocations]
    .map((alloc) => {
      const cp = creditPaymentById.get(Number(alloc.paymentId));
      const methodInfo = mapRealMethodInfo(cp.paymentMethod);
      const capacityCents = amountToCents(alloc.allocatedAmount, 'Allocation amount');
      const alreadyReversedCents = reversedByAllocId.get(Number(alloc.id)) || 0;
      const availableCents = Math.max(0, capacityCents - alreadyReversedCents);
      const paidAtMs = cp.paidAt ? new Date(cp.paidAt).getTime() : 0;
      const allocCreatedMs = alloc.createdAt ? new Date(alloc.createdAt).getTime() : 0;
      return {
        sourceType: 'credit_payment_allocation',
        sourceKey: `alloc_${alloc.id}`,
        allocationId: Number(alloc.id),
        paymentId: Number(cp.id),
        salePaymentId: null,
        paymentRecord: cp,
        gatewayRef: cp.paymentMethod === 'mpesa' ? (cp.paymentReference || null) : null,
        methodInfo,
        capacityCents,
        alreadyReversedCents,
        availableCents,
        paidAtMs: Number.isFinite(paidAtMs) ? paidAtMs : 0,
        createdMs: Number.isFinite(allocCreatedMs) ? allocCreatedMs : 0,
        sortId: Number(alloc.id)
      };
    })
    .sort((a, b) => (b.paidAtMs - a.paidAtMs) || (b.createdMs - a.createdMs) || (b.sortId - a.sortId));

  const salePaymentSources = allSalePayments
    .filter((sp) => {
      if (sp.status !== 'completed') return false;
      const c = amountToCents(sp.amount, 'SalePayment amount');
      if (c <= 0) return false;
      return String(sp.paymentMethod || '').trim().toLowerCase() !== 'credit';
    })
    .map((sp) => {
      const methodInfo = mapRealMethodInfo(sp.paymentMethod);
      const capacityCents = amountToCents(sp.amount, 'SalePayment amount');
      const alreadyReversedCents = reversedBySalePaymentId.get(Number(sp.id)) || 0;
      const availableCents = Math.max(0, capacityCents - alreadyReversedCents);
      const paidAtMs = sp.paidAt
        ? new Date(sp.paidAt).getTime()
        : (sp.createdAt ? new Date(sp.createdAt).getTime() : 0);
      return {
        sourceType: 'sale_payment',
        sourceKey: `sp_${sp.id}`,
        allocationId: null,
        paymentId: null,
        salePaymentId: Number(sp.id),
        paymentRecord: null,
        gatewayRef: sp.gatewayRef || sp.paymentReference || null,
        methodInfo,
        capacityCents,
        alreadyReversedCents,
        availableCents,
        paidAtMs: Number.isFinite(paidAtMs) ? paidAtMs : 0,
        sortId: Number(sp.id)
      };
    })
    .sort((a, b) => (b.paidAtMs - a.paidAtMs) || (b.sortId - a.sortId));

  const sources = [...allocationSources, ...salePaymentSources];

  // Deduct any legacy unattributed negative SalePayment rows conservatively
  for (const [mKey, unattrCents] of unattributedBySaleMethod.entries()) {
    let rem = unattrCents;
    for (const src of sources) {
      if (rem <= 0) break;
      if (src.methodInfo.salePaymentMethod === mKey || src.methodInfo.rawMethod === mKey) {
        const deduct = Math.min(rem, src.availableCents);
        src.availableCents -= deduct;
        rem -= deduct;
      }
    }
    for (const src of sources) {
      if (rem <= 0) break;
      const deduct = Math.min(rem, src.availableCents);
      src.availableCents -= deduct;
      rem -= deduct;
    }
  }

  const totalAvailableRealCents = sources.reduce((sum, s) => sum + s.availableCents, 0);
  const saleAmountPaidCents = amountToCents(sale.amountPaid ?? 0, 'Sale amountPaid');
  const effectivePaidCeilingCents = Math.min(totalAvailableRealCents, saleAmountPaidCents);

  if (part2Cents > effectivePaidCeilingCents) {
    throw createDomainError(
      `Refund real-money portion (${centsToCurrency(part2Cents).toFixed(2)}) exceeds amount actually paid and refundable (${centsToCurrency(effectivePaidCeilingCents).toFixed(2)}).`,
      409,
      'REFUND_EXCEEDS_PAID_AMOUNT',
      {
        requestedRealRefund: centsToCurrency(part2Cents),
        refundablePaidAmount: centsToCurrency(effectivePaidCeilingCents),
        saleAmountPaid: centsToCurrency(saleAmountPaidCents),
        sourceAvailableAmount: centsToCurrency(totalAvailableRealCents)
      }
    );
  }

  let remainingPart2Cents = part2Cents;
  const draws = [];
  for (const src of sources) {
    if (remainingPart2Cents <= 0) break;
    if (src.availableCents <= 0) continue;
    const drawCents = Math.min(remainingPart2Cents, src.availableCents);
    draws.push({
      ...src,
      drawCents
    });
    remainingPart2Cents -= drawCents;
  }

  if (remainingPart2Cents > 0) {
    throw createDomainError(
      'Unable to fund real-money refund portion from verified payment sources.',
      409,
      'REFUND_EXCEEDS_PAID_AMOUNT'
    );
  }

  return {
    allSalePayments,
    sources,
    draws,
    totalAvailableRealCents,
    saleAmountPaidCents
  };
};

const executeRealPaymentDraws = async ({
  draws,
  sale,
  shopId,
  processedBy,
  refundedBy,
  managerApprovalId = null,
  creditNoteNumber = null,
  refundIds = [],
  isCancellation = false,
  transaction
}) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const dirtyPayments = new Map();
  const createdReversalPayments = [];

  for (const draw of draws) {
    if (draw.drawCents <= 0) continue;

    const refSuffix = creditNoteNumber || (refundIds.length > 0 ? `RF${refundIds.join('_')}` : `${now.getTime()}`);
    const paymentRef = isCancellation
      ? `CANCEL-${sale.invoiceNumber || sale.id}-${draw.sourceKey}`
      : `REFUND-${sale.id}-${refSuffix}-${draw.sourceKey}`;

    const negPayment = await SalePayment.create({
      saleId: sale.id,
      shopId,
      amount: centsToCurrency(-draw.drawCents),
      paymentMethod: draw.methodInfo.salePaymentMethod,
      gatewayRef: draw.gatewayRef || null,
      paymentReference: String(paymentRef).slice(0, 255),
      paymentProvider: draw.methodInfo.manualPayoutRequired
        ? 'Manual Payout Required'
        : (isCancellation ? 'System Cancellation Reversal' : 'System Refund Reversal'),
      status: 'completed',
      processedBy,
      paidAt: now,
      metadata: {
        isRefundReversal: !isCancellation,
        isCancelReversal: Boolean(isCancellation),
        sourceType: draw.sourceType,
        sourceKey: draw.sourceKey,
        sourceSalePaymentId: draw.sourceType === 'sale_payment' ? draw.salePaymentId : null,
        sourceCreditPaymentId: draw.sourceType === 'credit_payment_allocation' ? draw.paymentId : null,
        sourceAllocationId: draw.sourceType === 'credit_payment_allocation' ? draw.allocationId : null,
        reversedCents: draw.drawCents,
        manualPayoutRequired: draw.methodInfo.manualPayoutRequired,
        ...(draw.methodInfo.manualPayoutRequired ? {
          manualPayoutMethod: draw.methodInfo.rawMethod,
          manualPayoutAmountCents: draw.drawCents,
          manualPayoutAmount: centsToCurrency(draw.drawCents),
          manualPayoutStatus: 'pending'
        } : {}),
        refundedBy: String(refundedBy || ''),
        ...(isCancellation ? { cancelledBy: String(refundedBy || '') } : {}),
        managerApprovalId: managerApprovalId || null,
        creditNoteNumber: creditNoteNumber || null,
        refundIds
      }
    }, { transaction });

    createdReversalPayments.push(negPayment);

    if (draw.sourceType === 'credit_payment_allocation' && draw.paymentRecord) {
      const cp = draw.paymentRecord;
      const prevMeta = cp.metadata || {};
      const prevReversals = Array.isArray(prevMeta.refundReversals) ? [...prevMeta.refundReversals] : [];
      const prevTotalCents = Number.isSafeInteger(prevMeta.totalRefundedFromPaymentCents)
        ? prevMeta.totalRefundedFromPaymentCents
        : prevReversals.reduce((sum, r) => sum + (
          Number.isSafeInteger(r.refundedAmountCents)
            ? r.refundedAmountCents
            : amountToCents(r.refundedAmount ?? r.amount ?? 0, 'Previous payment refund reversal')
        ), 0);
      const nextTotalCents = prevTotalCents + draw.drawCents;

      prevReversals.push({
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber || null,
        allocationId: draw.allocationId,
        refundIds,
        creditNoteNumber: creditNoteNumber || null,
        reversalType: isCancellation ? 'sale_cancellation' : 'sale_refund',
        refundedAmountCents: draw.drawCents,
        refundedAmount: centsToCurrency(draw.drawCents),
        paymentMethod: draw.methodInfo.rawMethod,
        manualPayoutRequired: draw.methodInfo.manualPayoutRequired,
        refundedAt: nowIso
      });

      cp.metadata = {
        ...prevMeta,
        refundReversals: prevReversals,
        totalRefundedFromPaymentCents: nextTotalCents,
        totalRefundedFromPayment: centsToCurrency(nextTotalCents)
      };
      dirtyPayments.set(Number(cp.id), cp);
    }
  }

  for (const cp of dirtyPayments.values()) {
    await cp.save({ transaction });
  }

  return createdReversalPayments;
};

const reverseSaleFinancialsIfNeeded = async (sale, processedRefunds, reqUser, shopId, resolvedOrgId, t, preLockedCreditAccount = null) => {
  if (
    sale.saleStatus === 'cancelled' ||
    sale.status === 'cancelled' ||
    sale.saleStatus === 'refunded' ||
    sale.metadata?.financialsReversed === true ||
    sale.metadata?.stockReversed === true ||
    sale.metadata?.isDeleted === true
  ) {
    return;
  }

  const isCreditBacked = Boolean(preLockedCreditAccount) || await detectCreditBackedSale(sale, t);

  if (!isCreditBacked) {
    const isUnfulfilledStatus =
      ['pending', 'confirmed', 'processing'].includes(sale.saleStatus) ||
      sale.status === 'pending' ||
      sale.fulfillmentStatus === 'failed';

    if (isUnfulfilledStatus && sale.paymentStatus !== 'completed') {
      return;
    }

    const saleTotal = round2(Math.max(0, parseFloat(sale.total || 0)));
    if (saleTotal <= 0) {
      return;
    }

    const refundsList = Array.isArray(processedRefunds)
      ? processedRefunds
      : await SaleRefund.findAll({
          where: { saleId: sale.id, status: 'processed' },
          lock: t.LOCK.UPDATE,
          transaction: t
        });

    const alreadyRefundedAmount = round2(
      refundsList.reduce((sum, sr) => sum + parseFloat(sr.amount || 0), 0)
    );

    const existingPayments = await SalePayment.findAll({
      where: { saleId: sale.id, shopId },
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    const alreadyCancelReversedAmount = round2(
      existingPayments
        .filter(p => p.metadata?.isCancelReversal === true || String(p.paymentReference || '').startsWith('CANCEL-'))
        .reduce((sum, p) => sum + Math.abs(parseFloat(p.amount || 0)), 0)
    );

    const remainingAmountToReverse = round2(
      Math.max(0, saleTotal - alreadyRefundedAmount - alreadyCancelReversedAmount)
    );

    if (remainingAmountToReverse <= 0) {
      return;
    }

    const paymentMethod = (sale.paymentMethod === 'mobile' || sale.paymentMethod === 'mobile_money')
      ? 'mobile_money'
      : (sale.paymentMethod || 'cash');

    const rawPerformerId = String(reqUser?.id || '');
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawPerformerId);
    const processedBy = (reqUser?.isEmployee && isUuid) ? rawPerformerId : null;

    await SalePayment.create({
      saleId: sale.id,
      shopId,
      amount: -remainingAmountToReverse,
      paymentMethod,
      paymentReference: `CANCEL-${sale.invoiceNumber || sale.id}`,
      paymentProvider: 'System Cancellation Reversal',
      status: 'completed',
      processedBy,
      paidAt: new Date(),
      metadata: {
        isCancelReversal: true,
        cancelledBy: rawPerformerId
      }
    }, { transaction: t });

    if (sale.customerId) {
      const customerWhere = resolvedOrgId
        ? { id: sale.customerId, [Op.or]: [{ organizationId: resolvedOrgId }, { shopId }] }
        : { id: sale.customerId };

      const customerRecord = await Customer.findOne({
        where: customerWhere,
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (customerRecord) {
        const refundPaymentReversals = existingPayments.filter(p => p.metadata?.isRefundReversal === true);
        const pointsDeductedByPaymentRows = refundPaymentReversals.reduce(
          (sum, p) => sum + Math.floor(Math.abs(parseFloat(p.amount || 0))),
          0
        );
        const alreadyDeductedPoints =
          Math.max(pointsDeductedByPaymentRows, Math.floor(alreadyRefundedAmount)) +
          Math.floor(alreadyCancelReversedAmount);
        const pointsToReverse = Math.max(0, Math.floor(saleTotal) - alreadyDeductedPoints);

        const newTotalPurchases = round2(
          Math.max(0, parseFloat(customerRecord.totalPurchases || 0) - remainingAmountToReverse)
        );
        const newLoyaltyPoints = Math.max(
          0,
          (parseInt(customerRecord.loyaltyPoints || 0, 10) || 0) - pointsToReverse
        );

        await customerRecord.update({
          totalPurchases: newTotalPurchases,
          loyaltyPoints: newLoyaltyPoints
        }, { transaction: t });
      }
    }
    return;
  }

  // Credit-backed / split-credit sale cancellation financial reversal (D1)
  if (!resolvedOrgId) {
    throw createDomainError(
      'Organization context is required to cancel a credit-backed sale.',
      403,
      'AUTHZ_CONTEXT_REQUIRED'
    );
  }
  if (!sale.customerId) {
    throw createDomainError(
      'Credit-backed sale is missing customer attribution; cancellation refused.',
      409,
      'CREDIT_LEDGER_SALE_DISCREPANCY'
    );
  }

  const lockedAccount = preLockedCreditAccount || await CustomerCreditAccount.findOne({
    where: { customerId: sale.customerId, organizationId: resolvedOrgId },
    lock: t.LOCK.UPDATE,
    transaction: t
  });
  if (!lockedAccount) {
    throw createDomainError(
      'Credit account not found for credit-backed sale; cancellation refused.',
      409,
      'CREDIT_LEDGER_ENTRY_MISSING'
    );
  }
  if (
    Number(sale.customerId) !== Number(lockedAccount.customerId) ||
    Number(lockedAccount.organizationId) !== Number(resolvedOrgId)
  ) {
    throw createDomainError(
      'Concurrent customer or organization modification detected during cancellation.',
      409,
      'CONCURRENT_MODIFICATION_DETECTED'
    );
  }

  const consistency = await CustomerCreditService.verifySaleCreditLedgerConsistency({
    sale,
    account: lockedAccount,
    organizationId: resolvedOrgId,
    transaction: t
  });

  await CustomerCreditService.assertNoBlockingUnallocatedRepayments({
    account: lockedAccount,
    organizationId: resolvedOrgId,
    hasOpenSaleAmountDue: consistency.saleAmountDueCents > 0,
    transaction: t
  });

  const saleTotalCents = amountToCents(sale.total || 0, 'Sale total');
  const refundsList = Array.isArray(processedRefunds)
    ? processedRefunds
    : await SaleRefund.findAll({
        where: { saleId: sale.id, status: 'processed' },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

  const alreadyRefundedCents = refundsList.reduce(
    (sum, sr) => sum + amountToCents(sr.amount || 0, 'Processed refund amount'),
    0
  );
  const remainingToReverseCents = Math.max(0, saleTotalCents - alreadyRefundedCents);

  const accountBalanceCents = amountToCents(lockedAccount.currentBalance, 'Account currentBalance');
  const part1Cents = Math.min(
    remainingToReverseCents,
    consistency.saleAmountDueCents,
    Math.max(0, accountBalanceCents)
  );
  const part2Cents = remainingToReverseCents - part1Cents;

  const reversalPlan = await collectAndPlanRealPaymentReversals({
    sale,
    shopId,
    organizationId: resolvedOrgId,
    allocations: consistency.allocations,
    part2Cents,
    transaction: t
  });

  const rawPerformerId = String(reqUser?.id || '');
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawPerformerId);
  const processedBy = (reqUser?.isEmployee && isUuid) ? rawPerformerId : null;

  let creditRefundResult = null;
  if (part1Cents > 0) {
    creditRefundResult = await CustomerCreditService.recordCreditRefund({
      account: lockedAccount,
      sale,
      creditRefundCents: part1Cents,
      organizationId: resolvedOrgId,
      shopId,
      refundIdempotencyKey: null,
      refundIds: [],
      creditNoteNumber: null,
      reason: `Credit receivable reversed on sale cancellation (${sale.invoiceNumber || sale.id})`,
      isCancellation: true,
      actor: reqUser,
      transaction: t
    });
  }

  if (part2Cents > 0) {
    await executeRealPaymentDraws({
      draws: reversalPlan.draws,
      sale,
      shopId,
      processedBy,
      refundedBy: rawPerformerId,
      managerApprovalId: null,
      creditNoteNumber: null,
      refundIds: [],
      isCancellation: true,
      transaction: t
    });
  }

  const nextAmountDueCents = consistency.saleAmountDueCents - part1Cents;
  // Requirement 7: Cancellation preserves historical sale.amountPaid (never zeroes it);
  // real payments are reversed via negative SalePayment rows. When nextAmountDueCents == 0,
  // paymentStatus becomes 'completed' alongside saleStatus = 'cancelled'.
  const preservedPaidCents = amountToCents(sale.amountPaid, 'Sale amountPaid');
  const nextPaymentStatus = nextAmountDueCents === 0
    ? 'completed'
    : (preservedPaidCents > 0 ? 'partially_paid' : 'unpaid');

  const manualPayoutCents = reversalPlan.draws
    .filter((d) => d.methodInfo.manualPayoutRequired)
    .reduce((sum, d) => sum + d.drawCents, 0);

  await sale.update({
    amountDue: centsToCurrency(nextAmountDueCents),
    paymentStatus: nextPaymentStatus,
    metadata: {
      ...(sale.metadata || {}),
      creditReceivableReversal: {
        reversedAt: new Date().toISOString(),
        creditReversedCents: part1Cents,
        creditReversed: centsToCurrency(part1Cents),
        realPaymentsReversedCents: part2Cents,
        realPaymentsReversed: centsToCurrency(part2Cents),
        ledgerEntryId: creditRefundResult?.ledgerEntry?.id || null,
        manualPayoutRequired: manualPayoutCents > 0,
        manualPayoutAmountCents: manualPayoutCents,
        manualPayoutAmount: centsToCurrency(manualPayoutCents)
      }
    }
  }, { transaction: t });

  if (sale.customerId && remainingToReverseCents > 0) {
    const customerRecord = await Customer.findOne({
      where: { id: sale.customerId, organizationId: resolvedOrgId },
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (customerRecord) {
      const alreadyDeductedPoints = Math.floor(alreadyRefundedCents / 100);
      const pointsToReverse = Math.max(0, Math.floor(saleTotalCents / 100) - alreadyDeductedPoints);
      const currentPurchasesCents = Math.max(
        0,
        Math.round(parseFloat(customerRecord.totalPurchases || 0) * 100) - remainingToReverseCents
      );
      const newLoyaltyPoints = Math.max(
        0,
        (parseInt(customerRecord.loyaltyPoints || 0, 10) || 0) - pointsToReverse
      );

      await customerRecord.update({
        totalPurchases: centsToCurrency(currentPurchasesCents),
        loyaltyPoints: newLoyaltyPoints
      }, { transaction: t });
    }
  }
};

const restoreSaleInventoryIfNeeded = async (sale, reqUser, shopId, organizationId, t, preLockedCreditAccount = null) => {
  if (
    sale.saleStatus === 'cancelled' ||
    sale.status === 'cancelled' ||
    sale.saleStatus === 'refunded' ||
    sale.metadata?.stockReversed === true ||
    sale.metadata?.isDeleted === true
  ) {
    return;
  }

  let resolvedOrgId = organizationId || reqUser?.organizationId;
  if (!resolvedOrgId && shopId) {
    const shopRecord = await Shop.findByPk(shopId, { attributes: ['organizationId'], transaction: t });
    resolvedOrgId = shopRecord?.organizationId;
  }

  const isCreditBacked = Boolean(preLockedCreditAccount) || await detectCreditBackedSale(sale, t);

  const isUnfulfilledStatus =
    ['pending', 'confirmed', 'processing'].includes(sale.saleStatus) ||
    sale.status === 'pending' ||
    sale.fulfillmentStatus === 'failed';

  let shouldRestoreStock = true;
  if (isUnfulfilledStatus) {
    const saleRefs = [sale.invoiceNumber, String(sale.id)].filter(Boolean);
    const saleDeductionCount = await StockMovement.count({
      where: {
        shopId,
        type: 'SALE',
        reference: { [Op.in]: saleRefs }
      },
      transaction: t
    });
    if (saleDeductionCount === 0) {
      if (!isCreditBacked) {
        return;
      }
      shouldRestoreStock = false;
    }
  }

  const processedRefunds = await SaleRefund.findAll({
    where: { saleId: sale.id, status: 'processed' },
    lock: t.LOCK.UPDATE,
    transaction: t
  });

  const saleItems = shouldRestoreStock
    ? await SaleItem.findAll({
        where: { saleId: sale.id },
        lock: t.LOCK.SHARE,
        transaction: t
      })
    : [];

  if (shouldRestoreStock && saleItems && saleItems.length > 0) {
    const soldByProduct = new Map();
    for (const si of saleItems) {
      const prev = soldByProduct.get(si.productId) || 0;
      soldByProduct.set(si.productId, prev + Number(si.quantity || 0));
    }

    const refundedByProduct = new Map();
    for (const sr of processedRefunds) {
      const prev = refundedByProduct.get(sr.productId) || 0;
      refundedByProduct.set(sr.productId, prev + Number(sr.quantity || 0));
    }

    const cancelRefs = [
      sale.invoiceNumber ? `CANCEL-${sale.invoiceNumber}` : null,
      `CANCEL-${sale.id}`
    ].filter(Boolean);

    const existingCancelMovements = await StockMovement.findAll({
      where: {
        shopId,
        type: 'SALE_REFUND',
        reference: { [Op.in]: cancelRefs }
      },
      lock: t.LOCK.UPDATE,
      transaction: t
    });
    const alreadyCancelledByProduct = new Map();
    for (const sm of existingCancelMovements) {
      const prev = alreadyCancelledByProduct.get(sm.productId) || 0;
      alreadyCancelledByProduct.set(sm.productId, prev + Math.abs(Number(sm.quantity || 0)));
    }

    const jwtId = reqUser?.id;
    const resolvedUserId = (typeof jwtId === 'number')
      ? jwtId
      : (typeof jwtId === 'string' && /^\d+$/.test(jwtId))
        ? parseInt(jwtId, 10)
        : null;

    // Sort product IDs in ascending order for deterministic lock acquisition
    const sortedProductEntries = [...soldByProduct.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));

    for (const [productId, soldQty] of sortedProductEntries) {
      const refundedQty = refundedByProduct.get(productId) || 0;
      const alreadyCancelledQty = alreadyCancelledByProduct.get(productId) || 0;
      const qtyToRestore = Math.max(0, soldQty - refundedQty - alreadyCancelledQty);
      if (qtyToRestore <= 0) {
        continue;
      }

      let inventory = await Inventory.findOne({
        where: { productId, shopId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      const productWhere = resolvedOrgId
        ? { id: productId, [Op.or]: [{ shopId }, { organizationId: resolvedOrgId }] }
        : { id: productId, shopId };
      const product = await Product.findOne({
        where: productWhere,
        transaction: t
      });

      if (!inventory && product) {
        inventory = await Inventory.create({
          productId: product.id,
          shopId,
          stockQuantity: 0,
          reorderPoint: 10
        }, { transaction: t });
      }

      if (inventory) {
        const prevStock = parseFloat(inventory.stockQuantity || 0);
        const newStock = prevStock + qtyToRestore;
        await inventory.update({ stockQuantity: newStock }, { transaction: t });

        await StockMovement.create({
          shopId,
          organizationId: resolvedOrgId || product?.organizationId,
          productId,
          quantity: qtyToRestore,
          previousStock: prevStock,
          newStock,
          type: 'SALE_REFUND',
          reference: `CANCEL-${sale.invoiceNumber || sale.id}`,
          userId: !reqUser?.isEmployee ? resolvedUserId : null,
          employeeId: reqUser?.isEmployee ? reqUser.id : null
        }, { transaction: t });
      }
    }
  }

  await reverseSaleFinancialsIfNeeded(sale, processedRefunds, reqUser, shopId, resolvedOrgId, t, preLockedCreditAccount);
};

// Update sale status and notes
exports.updateSale = async (req, res) => {
  let t = null;
  try {
    const { id } = req.params;
    const { status, saleStatus: requestedSaleStatus, notes } = req.body;
    const { shopId, organizationId } = await resolveAuthorizedScope(req);

    const disallowedDirectRefundStatuses = ['refunded', 'partially_refunded', 'partial_refund'];
    if (
      disallowedDirectRefundStatuses.includes(status) ||
      disallowedDirectRefundStatuses.includes(requestedSaleStatus)
    ) {
      return res.status(400).json({
        error: 'Cannot set sale status to refunded directly. Please use the refund endpoint.'
      });
    }

    const effectiveRequestedStatus = requestedSaleStatus || status;
    const isCancelling = effectiveRequestedStatus === 'cancelled';

    // Unlocked pre-read so credit-backed cancellations lock CustomerCreditAccount BEFORE Sale
    const preReadSale = await Sale.findOne({
      where: { id, shopId }
    });
    if (!preReadSale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const isCreditBacked = isCancelling ? await detectCreditBackedSale(preReadSale) : false;

    if (isCancelling && isCreditBacked) {
      if (!organizationId) {
        return res.status(403).json({
          error: 'Organization context is required to cancel a credit-backed sale.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }
      if (!preReadSale.customerId) {
        return res.status(409).json({
          error: 'Credit-backed sale is missing customer attribution; cancellation refused.',
          code: 'CREDIT_LEDGER_SALE_DISCREPANCY'
        });
      }
      const shopCheck = await Shop.findOne({
        where: { id: shopId, organizationId },
        attributes: ['id']
      });
      if (!shopCheck) {
        return res.status(404).json({ error: 'Sale not found' });
      }
    }

    t = await sequelize.transaction();

    let lockedCreditAccount = null;
    if (isCancelling && isCreditBacked) {
      lockedCreditAccount = await CustomerCreditAccount.findOne({
        where: { customerId: preReadSale.customerId, organizationId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });
      if (!lockedCreditAccount) {
        await t.rollback();
        return res.status(409).json({
          error: 'Credit account not found for credit-backed sale; cancellation refused.',
          code: 'CREDIT_LEDGER_ENTRY_MISSING'
        });
      }
    }

    // Find and lock the sale (AFTER CustomerCreditAccount when cancelling a credit-backed sale)
    const sale = await Sale.findOne({
      where: {
        id,
        shopId
      },
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (!sale) {
      await t.rollback();
      return res.status(404).json({ error: 'Sale not found' });
    }

    if (isCancelling) {
      if (isCreditBacked) {
        if (
          Number(sale.customerId) !== Number(lockedCreditAccount.customerId) ||
          Number(lockedCreditAccount.organizationId) !== Number(organizationId)
        ) {
          await t.rollback();
          return res.status(409).json({
            error: 'Sale customer or organization changed concurrently.',
            code: 'CONCURRENT_MODIFICATION_DETECTED'
          });
        }
      } else if (await detectCreditBackedSale(sale, t)) {
        await t.rollback();
        return res.status(409).json({
          error: 'Sale transitioned to credit concurrently; retry cancellation.',
          code: 'CONCURRENT_MODIFICATION_DETECTED'
        });
      }
    }

    if (
      (sale.saleStatus === 'cancelled' || sale.status === 'cancelled' || sale.metadata?.isDeleted === true) &&
      effectiveRequestedStatus &&
      effectiveRequestedStatus !== 'cancelled'
    ) {
      await t.rollback();
      return res.status(400).json({
        error: 'Cannot transition a cancelled or deleted sale to another status'
      });
    }

    if (isCancelling) {
      await restoreSaleInventoryIfNeeded(sale, req.user, shopId, organizationId, t, lockedCreditAccount);
    }

    const validLegacyStatuses = ['pending', 'completed', 'cancelled'];
    const nextLegacyStatus = isCancelling
      ? 'cancelled'
      : (validLegacyStatuses.includes(status) ? status : sale.status);

    const validSaleStatuses = ['pending', 'confirmed', 'processing', 'completed', 'cancelled'];
    const nextSaleStatus = isCancelling
      ? 'cancelled'
      : (validSaleStatuses.includes(effectiveRequestedStatus) ? effectiveRequestedStatus : sale.saleStatus);

    const updatedMetadata = {
      ...(sale.metadata || {}),
      ...(isCancelling
        ? {
            stockReversed: true,
            financialsReversed: true,
            cancelledBy: String(req.user.id)
          }
        : {})
    };

    // Update the sale
    const updatedSale = await sale.update({
      ...(nextLegacyStatus ? { status: nextLegacyStatus } : {}),
      ...(nextSaleStatus ? { saleStatus: nextSaleStatus } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(isCancelling && !sale.cancelledAt ? { cancelledAt: new Date() } : {}),
      lastModifiedBy: String(req.user.id),
      metadata: updatedMetadata
    }, { transaction: t });

    // Log the activity
    await logActivity({
      shopId,
      performedBy: req.user.id,
      performedByType: req.user.isEmployee ? 'employee' : 'user',
      action: 'UPDATE_SALE',
      entity: 'Sale',
      entityId: sale.id,
      details: `Updated sale ${sale.invoiceNumber} status to ${effectiveRequestedStatus || sale.saleStatus}`
    }, t);

    await t.commit();

    // Invalidate analytics and product caches for the shop
    invalidateAnalyticsCache(sale.shopId || shopId);
    if (isCancelling) {
      await invalidateShopProductCache(sale.shopId || shopId);
    }

    res.json(updatedSale);
  } catch (error) {
    if (t && !t.finished) {
      await t.rollback();
    }
    console.error('Error updating sale:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      error: statusCode >= 500 ? 'Failed to update sale' : error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {})
    });
  }
};

// Delete a sale (soft delete)
exports.deleteSale = async (req, res) => {
  let t = null;

  try {
    const { id } = req.params;
    const { shopId, organizationId } = await resolveAuthorizedScope(req);

    // Unlocked pre-read so credit-backed deletions lock CustomerCreditAccount BEFORE Sale
    const preReadSale = await Sale.findOne({
      where: { id, shopId }
    });
    if (!preReadSale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const isCreditBacked = await detectCreditBackedSale(preReadSale);

    if (isCreditBacked) {
      if (!organizationId) {
        return res.status(403).json({
          error: 'Organization context is required to delete a credit-backed sale.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }
      if (!preReadSale.customerId) {
        return res.status(409).json({
          error: 'Credit-backed sale is missing customer attribution; deletion refused.',
          code: 'CREDIT_LEDGER_SALE_DISCREPANCY'
        });
      }
      const shopCheck = await Shop.findOne({
        where: { id: shopId, organizationId },
        attributes: ['id']
      });
      if (!shopCheck) {
        return res.status(404).json({ error: 'Sale not found' });
      }
    }

    t = await sequelize.transaction();

    let lockedCreditAccount = null;
    if (isCreditBacked) {
      lockedCreditAccount = await CustomerCreditAccount.findOne({
        where: { customerId: preReadSale.customerId, organizationId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });
      if (!lockedCreditAccount) {
        await t.rollback();
        return res.status(409).json({
          error: 'Credit account not found for credit-backed sale; deletion refused.',
          code: 'CREDIT_LEDGER_ENTRY_MISSING'
        });
      }
    }

    // Find and lock the sale (AFTER CustomerCreditAccount when credit-backed)
    const sale = await Sale.findOne({
      where: {
        id,
        shopId
      },
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (!sale) {
      await t.rollback();
      return res.status(404).json({ error: 'Sale not found' });
    }

    if (isCreditBacked) {
      if (
        Number(sale.customerId) !== Number(lockedCreditAccount.customerId) ||
        Number(lockedCreditAccount.organizationId) !== Number(organizationId)
      ) {
        await t.rollback();
        return res.status(409).json({
          error: 'Sale customer or organization changed concurrently.',
          code: 'CONCURRENT_MODIFICATION_DETECTED'
        });
      }
    } else if (await detectCreditBackedSale(sale, t)) {
      await t.rollback();
      return res.status(409).json({
        error: 'Sale transitioned to credit concurrently; retry deletion.',
        code: 'CONCURRENT_MODIFICATION_DETECTED'
      });
    }

    await restoreSaleInventoryIfNeeded(sale, req.user, shopId, organizationId, t, lockedCreditAccount);

    const now = new Date();
    // Mark sale as cancelled/deleted using valid ENUM values and store audit metadata
    await sale.update({
      status: 'cancelled',
      saleStatus: 'cancelled',
      cancelledAt: sale.cancelledAt || now,
      lastModifiedBy: String(req.user.id),
      metadata: {
        ...(sale.metadata || {}),
        isDeleted: true,
        deletedAt: sale.metadata?.deletedAt || now.toISOString(),
        deletedBy: String(req.user.id),
        stockReversed: true,
        financialsReversed: true
      }
    }, { transaction: t });

    // Log the activity
    await logActivity({
      shopId,
      performedBy: req.user.id,
      performedByType: req.user.isEmployee ? 'employee' : 'user',
      action: 'DELETE_SALE',
      entity: 'Sale',
      entityId: sale.id,
      details: `Deleted sale ${sale.invoiceNumber}`
    }, t);

    await t.commit();
    invalidateAnalyticsCache(sale.shopId || shopId);
    await invalidateShopProductCache(sale.shopId || shopId);
    res.json({ message: 'Sale deleted successfully' });
  } catch (error) {
    if (t && !t.finished) {
      await t.rollback();
    }
    console.error('Error deleting sale:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      error: statusCode >= 500 ? 'Failed to delete sale' : error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {})
    });
  }
};


// Get sale by ID
exports.getSaleById = async (req, res) => {
  try {
    const shopId = req.shopId || req.user?.shopId;
    const sale = await Sale.findOne({
      where: { id: req.params.id, shopId },
      attributes: {
        exclude: ['UserId', 'CustomerId'] // Explicitly exclude any duplicate columns
      },
      include: [
        {
          model: SaleItem,
          required: false,
          include: [{
            model: Product,
            attributes: ['id', 'name', 'sku', 'price'],
            required: false
          }]
        },
        {
          model: Customer,
          attributes: ['id', 'name', 'email', 'phone', 'loyaltyPoints'],
          required: false
        },
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email'],
          required: false
        },
        {
          model: User,
          attributes: ['id', 'name', 'email'],
          required: false
        }
      ],
    });

    if (!sale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    res.json(sale);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch sale' });
  }
};

// Get all payments for a specific sale
exports.getSalePayments = async (req, res) => {
  try {
    const { saleId } = req.params;
    const shopId = req.shopId || req.user.shopId;

    const sale = await Sale.findOne({
      where: { id: saleId, shopId }
    });

    if (!sale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const SalePayment = require('../models/SalePayment');
    const payments = await SalePayment.findAll({
      where: { saleId, shopId }
    });

    res.json(payments);
  } catch (error) {
    console.error('Failed to get sale payments:', error);
    res.status(500).json({ error: 'Failed to fetch sale payments' });
  }
};

// Create new sale
exports.createSale = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    if (req.isOfflineSync) {
      const rawMethod = req.body?.paymentMethod;
      const paymentMethod = typeof rawMethod === 'string' ? rawMethod.trim().toLowerCase() : null;
      const payments = req.body?.payments;

      const isSingleCash = paymentMethod === 'cash' && (!payments || (Array.isArray(payments) && payments.length === 0));

      if (!isSingleCash) {
        return res.status(400).json({
          error: 'Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.',
          code: 'OFFLINE_PAYMENT_METHOD_UNSUPPORTED'
        });
      }

      req.body.paymentMethod = 'cash';
    }

    const rawPaymentMethod = req.body?.paymentMethod;
    const paymentMethod = typeof rawPaymentMethod === 'string' ? rawPaymentMethod.trim().toLowerCase() : 'cash';
    const isCredit = paymentMethod === 'credit';

    let idempotencyKey = null;
    let shopId;
    let organizationId;

    if (isCredit) {
      const rawHeaderKey = req.header('Idempotency-Key') || req.header('idempotency-key');
      if (!rawHeaderKey || typeof rawHeaderKey !== 'string' || rawHeaderKey.trim().length === 0) {
        return res.status(400).json({
          error: 'Idempotency-Key header is required for credit sales.',
          code: 'IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT'
        });
      }
      idempotencyKey = normalizeIdempotencyKey(rawHeaderKey);

      organizationId = req.authz?.tenant?.organizationId;
      shopId = req.authz?.scope?.activeShopId;

      if (!organizationId || !shopId) {
        return res.status(403).json({
          error: 'Authoritative tenant authorization context is required for credit sales.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }

      if (!req.authz?.permissions?.has || !req.authz.permissions.has('credit.sale')) {
        return res.status(403).json({
          error: 'User lacks credit.sale permission to create credit sales.',
          code: 'CREDIT_SALE_UNAUTHORIZED'
        });
      }

      const reqCustomerId = req.body?.customerId;
      if (!reqCustomerId || !isIntegerId(reqCustomerId)) {
        return res.status(400).json({
          error: 'A registered customer is required for credit sales.',
          code: 'CUSTOMER_REQUIRED_FOR_CREDIT'
        });
      }

      const dueDate = req.body?.dueDate;
      const creditDueDate = req.body?.creditDueDate;
      if (dueDate !== undefined && creditDueDate !== undefined && dueDate !== creditDueDate) {
        return res.status(400).json({
          error: 'Conflicting due date aliases: dueDate and creditDueDate must match if both are provided.',
          code: 'CONFLICTING_DUE_DATE_ALIASES'
        });
      }
    } else {
      const rawKey = req.header('Idempotency-Key') || req.header('idempotency-key') || req.body?.idempotencyKey;
      idempotencyKey = normalizeIdempotencyKey(rawKey);

      shopId = req.shopId || req.user?.shopId;
      organizationId = req.organizationId || req.user?.organizationId;

      let methodKey = null;
      if (paymentMethod === 'cash') {
        methodKey = 'cash';
      } else if (paymentMethod === 'mobile' || paymentMethod === 'mobile_money') {
        methodKey = 'mobile';
      } else if (paymentMethod === 'card' || paymentMethod === 'bank') {
        methodKey = 'bank';
      }

      if (shopId && methodKey) {
        const settings = await SystemSettings.findOne({
          where: { shopId },
          attributes: ['enabledPaymentMethods']
        });
        const enabledPaymentMethods = settings?.enabledPaymentMethods;
        if (enabledPaymentMethods && enabledPaymentMethods[methodKey] === false) {
          return res.status(400).json({
            error: `Payment method '${paymentMethod}' is disabled for this shop`
          });
        }
      }
    }

    const salePayload = {
      ...req.body,
      paymentMethod,
      idempotencyKey,
      organizationId,
      shopId,
      isCredit
    };

    const completeSale = await exports.createSaleInternal(salePayload, shopId, req.user, organizationId);

    res.status(201).json(completeSale);
  } catch (error) {
    if (error.code === 'IDEMPOTENCY_KEY_REUSED' || error.statusCode === 409) {
      return res.status(409).json({
        code: error.code || 'IDEMPOTENCY_KEY_REUSED',
        message: error.message || 'The idempotency key was already used with a different request.',
        error: error.message || 'The idempotency key was already used with a different request.'
      });
    }
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ error: 'Invoice number conflict. Please retry the sale.' });
    }
    console.error('Sale creation error:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      error: statusCode === 500 ? 'Failed to create sale' : error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {})
    });
  }
};

exports.createSaleInternal = async (saleData, shopId, user, orgId = null, existingTransaction = null) => {
  const rawMethod = saleData.paymentMethod;
  const isCredit = (typeof rawMethod === 'string' && rawMethod.trim().toLowerCase() === 'credit') || Boolean(saleData.isCredit);

  // Blocker 1: External-transaction guard placed FIRST, before early replay detection
  if (isCredit && existingTransaction) {
    const err = new Error('External transactions are forbidden for credit sales.');
    err.statusCode = 400;
    err.code = 'CREDIT_SALE_EXTERNAL_TRANSACTION_FORBIDDEN';
    throw err;
  }

  let organizationId;
  if (isCredit) {
    organizationId = orgId || saleData.organizationId;
    if (!organizationId || !shopId) {
      const err = new Error('Authoritative tenant context is required for credit sales.');
      err.statusCode = 403;
      err.code = 'AUTHZ_CONTEXT_REQUIRED';
      throw err;
    }
  } else {
    organizationId = orgId || user?.organizationId || saleData.organizationId;
    if (!organizationId && shopId) {
      const Shop = require('../models/Shop');
      const shop = await Shop.findByPk(shopId, { attributes: ['organizationId'] });
      organizationId = shop?.organizationId;
    }
  }

  const {
    items,
    customer,
    customerId,
    paymentMethod,
    paymentAmount,
    discount = 0,
    discountType,
    discountValue,
    discountReason,
    managerApprovalId,
    managerPassword,
    tax,
    notes,
    total: frontendTotal,
    change: frontendChange,
    paymentReference,
    paymentProvider,
    paymentNotes,
    idempotencyKey,
    receiptNumber,
    receiptToken,
    cashierName: clientCashierName
  } = saleData;

  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Sale must include at least one item');
    err.statusCode = 400;
    throw err;
  }

  const cleanIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);

  if (isCredit) {
    if (!cleanIdempotencyKey) {
      const err = new Error('Idempotency-Key header is required for credit sales.');
      err.statusCode = 400;
      err.code = 'IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT';
      throw err;
    }
    if (!customerId || !isIntegerId(customerId)) {
      const err = new Error('A registered customer is required for credit sales.');
      err.statusCode = 400;
      err.code = 'CUSTOMER_REQUIRED_FOR_CREDIT';
      throw err;
    }
    const dueDate = saleData.dueDate;
    const creditDueDate = saleData.creditDueDate;
    if (dueDate !== undefined && creditDueDate !== undefined && dueDate !== creditDueDate) {
      const err = new Error('Conflicting due date aliases: dueDate and creditDueDate must match if both are provided.');
      err.statusCode = 400;
      err.code = 'CONFLICTING_DUE_DATE_ALIASES';
      throw err;
    }
  }
  const canonicalDueDate = isCredit ? (saleData.dueDate || saleData.creditDueDate || null) : null;

  // Server-side discount authorization check. The client (DiscountModal.jsx)
  // already gates this in the UI, but that is only a UX convenience — it does
  // not stop a request built by hand or a compromised client from submitting
  // an above-threshold discount with a fabricated approver. Re-check here
  // against the real, hashed credential, exactly like the refund flow does.
  const verifiedApproverName = await verifyDiscountApprovalIfNeeded({
    shopId,
    user,
    cartDiscountType: discountType,
    cartDiscountValue: discountValue,
    items,
    managerApprovalId,
    managerPassword
  });
  const cartDiscountNeedsApproval = discountRequiresApproval(discountType, discountValue);

  const requestHash = generateSaleFingerprint(saleData, shopId);

  const RECEIPT_NUMBER_REGEX = /^R-[A-Za-z0-9]{4}-\d{6}$/;
  if (receiptNumber) {
    if (!RECEIPT_NUMBER_REGEX.test(receiptNumber)) {
      const err = new Error("Invalid receiptNumber format '" + receiptNumber + "'. Expected format: R-XXXX-NNNNNN");
      err.statusCode = 400;
      throw err;
    }
    const existingByReceipt = await Sale.findOne({ where: { shopId, receiptNumber } });
    if (existingByReceipt) {
      if (cleanIdempotencyKey && existingByReceipt.idempotencyKey === cleanIdempotencyKey) {
        const existingHash = existingByReceipt.metadata?.requestHash;
        if (!existingHash || existingHash !== requestHash) {
          const err = new Error('The idempotency key was already used with a different request.');
          err.statusCode = 409;
          err.code = 'IDEMPOTENCY_KEY_REUSED';
          throw err;
        }
        return existingByReceipt;
      }
      const err = new Error("Receipt number '" + receiptNumber + "' already exists for this shop with a different idempotency key.");
      err.statusCode = 409;
      err.code = 'RECEIPT_NUMBER_ALREADY_EXISTS';
      throw err;
    }
  }

  const RECEIPT_TOKEN_REGEX = /^[A-Za-z0-9_-]{22}$/;
  let receiptTokenHash = null;
  if (receiptToken) {
    if (typeof receiptToken !== 'string' || !RECEIPT_TOKEN_REGEX.test(receiptToken)) {
      const err = new Error("Invalid receiptToken format. Expected 22 base64url characters.");
      err.statusCode = 400;
      throw err;
    }
    receiptTokenHash = crypto.createHash('sha256').update(receiptToken).digest('hex');
    const existingByToken = await Sale.findOne({ where: { receiptTokenHash } });
    if (existingByToken) {
      if (cleanIdempotencyKey && existingByToken.idempotencyKey === cleanIdempotencyKey) {
        const existingHash = existingByToken.metadata?.requestHash;
        if (!existingHash || existingHash !== requestHash) {
          const err = new Error('The idempotency key was already used with a different request.');
          err.statusCode = 409;
          err.code = 'IDEMPOTENCY_KEY_REUSED';
          throw err;
        }
        return existingByToken;
      }
      const err = new Error("Receipt token already exists with a different idempotency key.");
      err.statusCode = 409;
      err.code = 'RECEIPT_TOKEN_ALREADY_EXISTS';
      throw err;
    }
  }

  // Idempotency check: if sale with this idempotencyKey already exists, verify fingerprint and return immediately
  if (cleanIdempotencyKey) {
    const existingSale = await fetchCompleteSaleByIdempotencyKey(cleanIdempotencyKey, shopId);

    if (existingSale) {
      const existingHash = existingSale.metadata?.requestHash;
      if (!existingHash || existingHash !== requestHash) {
        const err = new Error('The idempotency key was already used with a different request.');
        err.statusCode = 409;
        err.code = 'IDEMPOTENCY_KEY_REUSED';
        throw err;
      }
      return existingSale;
    }
  }

  // Retrieve shop settings for tax rate and tax-inclusive setting
  const shopSettings = await SystemSettings.findOne({ where: { shopId } });
  const shopTaxRate = parseFloat(shopSettings?.taxRate !== undefined && shopSettings?.taxRate !== null ? shopSettings.taxRate : 0);
  const isTaxInclusive = Boolean(shopSettings?.taxInclusive);

  const executeSaleCreation = async (t) => {
    let grossSubtotal = 0;
    const intermediateItems = [];

    const { lockedProducts, productMap } = await aggregateAndLockInventory({
      shopId,
      organizationId,
      items,
      transaction: t
    });

    for (const item of items) {
      const product = productMap.get(Number(item.productId));
      const itemPrice = parseFloat(product.price);
      const itemQuantity = parseInt(item.quantity, 10);
      const itemGross = itemPrice * itemQuantity;
      const itemDiscount = parseFloat(item.discount || 0);
      const itemNet = Math.max(0, itemGross - itemDiscount);
      grossSubtotal += itemGross;

      // Determine effective tax category and tax rate (Product -> Category -> 'standard')
      const effectiveTaxCategory = product.taxCategory || product.Category?.taxCategory || 'standard';
      const itemTaxRate = effectiveTaxCategory === 'standard' ? shopTaxRate : 0.00;

      intermediateItems.push({
        product,
        item,
        itemPrice,
        itemQuantity,
        itemGross,
        itemDiscount,
        itemNet,
        effectiveTaxCategory,
        itemTaxRate,
        discountApprovedBy: discountRequiresApproval(item.discountType, item.discountValue)
          ? verifiedApproverName
          : null
      });
    }

    const totalItemDiscounts = intermediateItems.reduce((sum, si) => sum + si.itemDiscount, 0);
    const cartDiscountAmount = parseFloat(discount || 0);
    const totalDiscount = round2(totalItemDiscounts + cartDiscountAmount);
    const totalItemsNet = intermediateItems.reduce((sum, si) => sum + si.itemNet, 0);

    // Compute line-item tax and build saleItems
    let totalServerTax = 0;
    const saleItems = [];

    for (const d of intermediateItems) {
      // Allocate cart discount proportionally across items based on net share
      const itemCartDiscount = totalItemsNet > 0 ? (d.itemNet / totalItemsNet) * cartDiscountAmount : 0;
      const taxableBase = Math.max(0, d.itemNet - itemCartDiscount);

      let lineTaxAmount = 0;
      if (d.itemTaxRate > 0) {
        if (isTaxInclusive) {
          // Inclusive: shelf price includes tax -> Tax = TaxableBase * (Rate / (100 + Rate))
          lineTaxAmount = round2(taxableBase * (d.itemTaxRate / (100 + d.itemTaxRate)));
        } else {
          // Exclusive: shelf price is net -> Tax = TaxableBase * (Rate / 100)
          lineTaxAmount = round2(taxableBase * (d.itemTaxRate / 100));
        }
      }

      totalServerTax += lineTaxAmount;

      saleItems.push({
        productId: d.product.id,
        quantity: d.itemQuantity,
        unitPrice: d.itemPrice,
        price: d.itemPrice,
        subtotal: d.itemNet,
        discount: d.itemDiscount,
        discountType: d.item.discountType || null,
        discountValue: d.item.discountValue ? parseFloat(d.item.discountValue) : null,
        discountReason: d.item.discountReason || null,
        discountApprovedBy: d.discountApprovedBy,
        taxRate: d.itemTaxRate,
        taxAmount: lineTaxAmount,
        taxCategory: d.effectiveTaxCategory
      });
    }

    totalServerTax = round2(totalServerTax);

    let serverTotal;
    let finalSaleSubtotal;

    if (isTaxInclusive) {
      serverTotal = round2(Math.max(0, grossSubtotal - totalDiscount));
      finalSaleSubtotal = round2(grossSubtotal - totalServerTax);
    } else {
      serverTotal = round2(Math.max(0, grossSubtotal - totalDiscount + totalServerTax));
      finalSaleSubtotal = round2(grossSubtotal);
    }

    // Verify client total within ±0.02 tolerance
    if (frontendTotal !== undefined && Math.abs(serverTotal - parseFloat(frontendTotal)) > 0.02) {
      const err = new Error(`Price mismatch. Expected ${serverTotal.toFixed(2)}, received ${parseFloat(frontendTotal).toFixed(2)}.`);
      err.statusCode = 400;
      throw err;
    }

    // Reject client tax tampering exceeding ±0.02 tolerance
    if (tax !== undefined && tax !== null && Math.abs(totalServerTax - parseFloat(tax)) > 0.02) {
      const err = new Error(`Tax mismatch. Expected ${totalServerTax.toFixed(2)}, received ${parseFloat(tax).toFixed(2)}.`);
      err.statusCode = 400;
      throw err;
    }

    if (!isCredit && paymentAmount !== undefined && parseFloat(paymentAmount) < serverTotal) {
      const err = new Error('Insufficient payment amount.');
      err.statusCode = 400;
      throw err;
    }

    const total = serverTotal;
    const change = (!isCredit && paymentAmount) ? parseFloat(paymentAmount) - total : 0;

    const invoiceNumber = await generateNextInvoiceNumber({
      shopId,
      transaction: t
    });

    const jwtId = user?.id;
    const resolvedUserId = (typeof jwtId === 'number')
      ? jwtId
      : (typeof jwtId === 'string' && /^\d+$/.test(jwtId))
        ? parseInt(jwtId, 10)
        : null;

    const sale = await Sale.create({
      status: 'completed',
      saleStatus: 'completed',
      invoiceNumber,
      receiptNumber: receiptNumber || null,
      receiptTokenHash: receiptTokenHash || null,
      cashierName: clientCashierName || (user?.name || (user?.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : null)),
      taxAmount: totalServerTax,
      taxInclusive: isTaxInclusive,
      changeAmount: change > 0 ? change : 0,
      idempotencyKey: cleanIdempotencyKey || null,
      subtotal: finalSaleSubtotal,
      tax: totalServerTax,
      taxRate: shopTaxRate,
      discount: totalDiscount,
      discountType: discountType || null,
      discountValue: discountValue ? parseFloat(discountValue) : null,
      total,
      paymentMethod: isCredit ? 'credit' : paymentMethod,
      paymentAmount: isCredit ? 0.00 : (paymentAmount ? parseFloat(paymentAmount) : null),
      change: change > 0 ? change : 0,
      paymentStatus: isCredit ? 'unpaid' : 'completed',
      amountPaid: isCredit ? 0.00 : total,
      amountDue: isCredit ? total : 0.00,
      creditApprovedBy: isCredit ? String(user?.id || '') : null,
      creditDueDate: null,
      customerName: customer?.name || WALK_IN_CUSTOMER_NAME,
      customerLocation: customer?.location || null,
      customerPhone: customer?.phone || null,
      customerEmail: customer?.email || null,
      customerId,
      userId: !user?.isEmployee ? resolvedUserId : null,
      employeeId: user?.isEmployee ? user.id : null,
      notes,
      shopId,
      paymentReference,
      paymentProvider,
      paymentNotes,
      metadata: {
        discountReason: discountReason || null,
        discountApprovedBy: cartDiscountNeedsApproval ? verifiedApproverName : null,
        managerApprovalId: verifiedApproverName ? managerApprovalId : null,
        requestHash,
        taxInclusive: isTaxInclusive,
        ...(saleData.metadata || {})
      }
    }, { transaction: t });

    await Promise.all(saleItems.map(item =>
      SaleItem.create({
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        price: item.price,
        subtotal: item.subtotal,
        discount: item.discount,
        discountType: item.discountType,
        discountValue: item.discountValue,
        taxRate: item.taxRate,
        taxAmount: item.taxAmount,
        metadata: {
          discountReason: item.discountReason,
          discountApprovedBy: item.discountApprovedBy,
          taxCategory: item.taxCategory
        },
        saleId: sale.id,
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

    if (!isCredit) {
      const SalePayment = require('../models/SalePayment');
      await SalePayment.create({
        saleId:        sale.id,
        shopId:        shopId,
        paymentMethod: paymentMethod,
        amount:        total,
        gatewayRef:    saleData.gatewayRef || paymentReference || null,
        paidAt:        new Date(),
        processedBy:   user?.isEmployee ? user.id : null,
      }, { transaction: t });
    }

    if (isCredit) {
      const creditResult = await CustomerCreditService.applyCreditSaleTransaction({
        sale,
        creditAmount: total,
        customerId,
        organizationId,
        shopId,
        actor: user,
        dueDate: canonicalDueDate,
        transaction: t
      });

      await sale.update({
        creditDueDate: creditResult.creditDueDate
      }, { transaction: t });
    }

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
          const loyaltyPoints = Math.floor(total);
          await existingCustomer.update({
            totalPurchases: parseFloat(existingCustomer.totalPurchases || 0) + total,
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
            totalPurchases: total,
            lastVisit: new Date(),
            organizationId,
            shopId
          }, { transaction: t });
        } else {
          const loyaltyPoints = Math.floor(total);
          await customerRecord.update({
            totalPurchases: parseFloat(customerRecord.totalPurchases || 0) + total,
            loyaltyPoints: (customerRecord.loyaltyPoints || 0) + loyaltyPoints,
            lastVisit: new Date(),
            ...(customer.email && { email: customer.email }),
            ...(customer.phone && { phone: customer.phone }),
            ...(customer.location && { location: customer.location })
          }, { transaction: t });
        }

        finalCustomerId = customerRecord.id;
        await sale.update({ customerId: finalCustomerId }, { transaction: t });
      }
    }

    return { sale, invoiceNumber, total };
  };

  let saleResult = null;
  try {
    saleResult = existingTransaction
      ? await executeSaleCreation(existingTransaction)
      : await executeWithBoundedRetry(executeSaleCreation, 3);
  } catch (err) {
    // If unique constraint collision happened on (shopId, idempotencyKey) due to concurrent duplicate
    if (cleanIdempotencyKey && isIdempotencyUniqueError(err)) {
      let concurrentSale = await fetchCompleteSaleByIdempotencyKey(cleanIdempotencyKey, shopId);
      if (!concurrentSale) {
        await new Promise(resolve => setTimeout(resolve, 50));
        concurrentSale = await fetchCompleteSaleByIdempotencyKey(cleanIdempotencyKey, shopId);
      }
      if (concurrentSale) {
        const existingHash = concurrentSale.metadata?.requestHash;
        if (!existingHash || existingHash !== requestHash) {
          const conflictErr = new Error('The idempotency key was already used with a different request.');
          conflictErr.statusCode = 409;
          conflictErr.code = 'IDEMPOTENCY_KEY_REUSED';
          throw conflictErr;
        }
        return concurrentSale;
      }
    }
    throw err;
  }

  const { sale, invoiceNumber, total } = saleResult;

  // Invalidate analytics and dashboard cache so new sale reflects immediately
  invalidateAnalyticsCache(shopId);
  await invalidateShopProductCache(shopId);

  try {
    await logActivity({
      shopId: shopId,
      performedBy: user?.id,
      performedByType: user?.isEmployee ? 'employee' : 'user',
      action: 'SALE_CREATED',
      entity: 'Sale',
      entityId: sale.id,
      details: `Created sale ${invoiceNumber} with total ${total}`
    });
  } catch (error) {
    console.warn('Failed to log sale activity:', error);
  }

  const completeSale = await Sale.findOne({
    where: { id: sale.id, shopId: shopId },
    attributes: {
      exclude: ['UserId', 'CustomerId']
    },
    include: [
      {
        model: SaleItem,
        include: [{
          model: Product,
          attributes: ['id', 'name', 'sku', 'price']
        }]
      },
      {
        model: Customer,
        attributes: ['id', 'name', 'email', 'phone', 'location', 'loyaltyPoints']
      },
      {
        model: Employee,
        attributes: ['id', 'firstName', 'lastName', 'email'],
        as: 'Employee'
      }
    ]
  });

  return completeSale;
};

// Get cashier-specific sales statistics
exports.getCashierStats = async (req, res) => {
  try {
    const { employeeId, startDate, endDate } = req.query;

    // Default start date to start of current week if not provided
    const now = new Date();
    const defaultWeekStart = new Date(now);
    defaultWeekStart.setDate(now.getDate() - now.getDay());
    defaultWeekStart.setHours(0, 0, 0, 0);

    const start = parseDate(startDate, defaultWeekStart);
    const end = parseDate(endDate, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999)));

    // Build where clause
    const baseWhere = {
      shopId: req.user.shopId,
      createdAt: {
        [Op.between]: [start, end]
      }
    };

    // For cashiers and employees, include both userId and employeeId matching
    if (req.user.role === 'cashier' || req.user.role === 'employee') {
      baseWhere[Op.or] = [
        { userId: req.user.id },
        { employeeId: req.user.id }
      ];
    }
    else if (employeeId) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employeeId);
      if (isUuid) {
        baseWhere.employeeId = employeeId;
      } else {
        baseWhere.userId = employeeId;
      }
    }

    const whereClause = withSaleFilter(baseWhere, REALIZED_SALE_FILTER);

    // Get sales data with SaleItems and processed SaleRefunds for net totals and items count
    const sales = await Sale.findAll({
      where: whereClause,
      attributes: [
        'id',
        'total',
        'paymentMethod',
        'createdAt',
        'employeeId',
        'userId'
      ],
      include: [
        {
          model: SaleItem,
          attributes: ['quantity'],
          required: false
        },
        {
          model: SaleRefund,
          as: 'refunds',
          where: { status: 'processed' },
          attributes: ['amount', 'quantity'],
          required: false
        }
      ],
      order: [['createdAt', 'DESC']]
    });

    const getNetSaleTotal = (sale) => {
      const gross = parseFloat(sale.total || 0) || 0;
      const refunds = Array.isArray(sale.refunds) ? sale.refunds : [];
      const refundedAmt = refunds.reduce((s, r) => s + (parseFloat(r.amount || 0) || 0), 0);
      return Math.max(0, gross - refundedAmt);
    };

    const getNetSaleItemsCount = (sale) => {
      const items = Array.isArray(sale.SaleItems) ? sale.SaleItems : [];
      const soldQty = items.reduce((iSum, item) => iSum + (parseInt(item.quantity || 0, 10) || 0), 0);
      const refunds = Array.isArray(sale.refunds) ? sale.refunds : [];
      const refundedQty = refunds.reduce((rSum, r) => rSum + (parseInt(r.quantity || 0, 10) || 0), 0);
      return Math.max(0, soldQty - refundedQty);
    };

    const totalSales = sales.reduce((sum, sale) => sum + getNetSaleTotal(sale), 0);
    const orderCount = sales.length;

    // Today's stats
    const today = new Date();
    const todayStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 0, 0, 0, 0));
    const todayEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 23, 59, 59, 999));

    const todaySales = sales.filter(sale => {
      const saleDate = new Date(sale.createdAt);
      return saleDate >= todayStart && saleDate <= todayEnd;
    });

    const todayTotal = todaySales.reduce((sum, sale) => sum + getNetSaleTotal(sale), 0);
    const todayCount = todaySales.length;
    const todayItemCount = todaySales.reduce((sum, sale) => sum + getNetSaleItemsCount(sale), 0);

    // Week stats
    const weekStart = new Date();
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    weekStart.setHours(0, 0, 0, 0);

    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);

    const weekSales = sales.filter(sale => {
      const saleDate = new Date(sale.createdAt);
      return saleDate >= weekStart && saleDate <= weekEnd;
    });

    const weekTotal = weekSales.reduce((sum, sale) => sum + getNetSaleTotal(sale), 0);
    const weekCount = weekSales.length;

    const actorScopeId = (req.user.role === 'cashier' || req.user.role === 'employee')
      ? req.user.id
      : (employeeId || null);
    const repaymentStart = start < weekStart ? start : weekStart;
    const repaymentEnd = end > todayEnd ? end : todayEnd;
    const [allRepayments, allWriteOffs] = await Promise.all([
      fetchCreditRepayments({
        shopId: req.user.shopId,
        startDate: repaymentStart,
        endDate: repaymentEnd,
        actorId: actorScopeId
      }),
      fetchCreditWriteOffs({
        shopId: req.user.shopId,
        startDate: repaymentStart,
        endDate: repaymentEnd
      })
    ]);
    const filterRepayments = (winStart, winEnd) => allRepayments.filter((r) => {
      const paidAt = new Date(r.paidAt);
      return paidAt >= winStart && paidAt <= winEnd;
    });
    const filterWriteOffs = (winStart, winEnd) => allWriteOffs.filter((w) => {
      const created = new Date(w.createdAt);
      return created >= winStart && created <= winEnd;
    });

    const [periodSplit, todaySplit, weekSplit] = await Promise.all([
      summarizeSalesAndCredit({ sales, repayments: filterRepayments(start, end), writeOffs: filterWriteOffs(start, end) }),
      summarizeSalesAndCredit({ sales: todaySales, repayments: filterRepayments(todayStart, todayEnd), writeOffs: filterWriteOffs(todayStart, todayEnd) }),
      summarizeSalesAndCredit({ sales: weekSales, repayments: filterRepayments(weekStart, weekEnd), writeOffs: filterWriteOffs(weekStart, weekEnd) })
    ]);

    res.json({
      today: {
        totalSales: todayTotal,
        orderCount: todayCount,
        itemCount: todayItemCount,
        salesIssued: todaySplit.salesIssued,
        creditIssued: todaySplit.creditIssued,
        badDebtWrittenOff: todaySplit.badDebtWrittenOff,
        cashCollectedFromSales: todaySplit.cashCollectedFromSales,
        collectedFromSales: todaySplit.collectedFromSales,
        creditRepaymentsCollected: todaySplit.creditRepaymentsCollected,
        totalCashCollected: todaySplit.totalCashCollected,
        totalCollected: todaySplit.totalCollected
      },
      week: {
        totalSales: weekTotal,
        orderCount: weekCount,
        salesIssued: weekSplit.salesIssued,
        creditIssued: weekSplit.creditIssued,
        badDebtWrittenOff: weekSplit.badDebtWrittenOff,
        cashCollectedFromSales: weekSplit.cashCollectedFromSales,
        collectedFromSales: weekSplit.collectedFromSales,
        creditRepaymentsCollected: weekSplit.creditRepaymentsCollected,
        totalCashCollected: weekSplit.totalCashCollected,
        totalCollected: weekSplit.totalCollected
      },
      period: {
        totalSales,
        orderCount,
        startDate: start,
        endDate: end,
        salesIssued: periodSplit.salesIssued,
        creditIssued: periodSplit.creditIssued,
        badDebtWrittenOff: periodSplit.badDebtWrittenOff,
        cashCollectedFromSales: periodSplit.cashCollectedFromSales,
        collectedFromSales: periodSplit.collectedFromSales,
        creditRepaymentsCollected: periodSplit.creditRepaymentsCollected,
        totalCashCollected: periodSplit.totalCashCollected,
        totalCollected: periodSplit.totalCollected
      },
      sales: sales.slice(0, 10)
    });

  } catch (error) {
    console.error('Error fetching cashier stats:', error);

    // More descriptive error response
    let errorMessage = 'Failed to fetch cashier statistics';
    let statusCode = 500;

    if (error.name === 'SequelizeDatabaseError' && error.message.includes('invalid input syntax')) {
      errorMessage = 'Invalid employee ID format';
      statusCode = 400;
    } else if (error.name === 'SequelizeValidationError') {
      errorMessage = error.message;
      statusCode = 400;
    }

    res.status(statusCode).json({
      error: errorMessage,
      details: error.message
    });
  }
};

// Get sales statistics
exports.getSalesStatistics = async (req, res) => {
  try {
    const { startDate, endDate, cashierId, paymentStatus, paymentMethod, search, includePaymentBreakdown, includeCreditSplit } = req.query;

    const baseWhere = {
      shopId: req.user.shopId
    };

    // Add date range filter with proper end-of-day boundary
    if (startDate || endDate) {
      const start = parseDate(startDate, new Date(new Date().setHours(0, 0, 0, 0)));
      const end = parseDate(endDate, new Date());
      if (end && typeof end.setHours === 'function') {
        end.setHours(23, 59, 59, 999);
      }
      if (start && typeof start.setHours === 'function' && (!startDate || startDate === '')) {
        start.setHours(0, 0, 0, 0);
      }
      baseWhere.createdAt = {
        [Op.between]: [start, end]
      };
    }

    // Add cashier filter
    if (cashierId) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cashierId);
      if (isUuid) {
        baseWhere.employeeId = cashierId;
      } else {
        baseWhere.userId = cashierId;
      }
    }

    // Add payment status filter
    if (paymentStatus) {
      const statusUpper = String(paymentStatus).toUpperCase();
      baseWhere[Op.and] = baseWhere[Op.and] || [];
      if (statusUpper === 'PAID' || statusUpper === 'COMPLETED') {
        baseWhere[Op.and].push({
          [Op.or]: [
            { saleStatus: { [Op.in]: ['completed', 'confirmed'] } },
            { status: 'completed' }
          ]
        });
      } else if (statusUpper === 'PENDING') {
        baseWhere[Op.and].push({
          [Op.or]: [
            { saleStatus: 'pending' },
            { status: 'pending' }
          ]
        });
      } else if (statusUpper === 'FAILED' || statusUpper === 'CANCELLED') {
        baseWhere[Op.and].push({
          [Op.or]: [
            { saleStatus: 'cancelled' },
            { status: 'cancelled' },
            { fulfillmentStatus: 'failed' }
          ]
        });
      } else if (statusUpper === 'REFUNDED') {
        baseWhere[Op.and].push({
          saleStatus: { [Op.in]: ['refunded', 'partial_refund', 'partially_refunded'] }
        });
      }
    }

    // Add payment method filter
    if (paymentMethod) {
      const methodUpper = String(paymentMethod).toUpperCase();
      baseWhere[Op.and] = baseWhere[Op.and] || [];
      if (methodUpper.includes('MOBILE') || methodUpper.includes('MPESA')) {
        baseWhere[Op.and].push({
          [Op.or]: [
            { paymentMethod: { [Op.like]: '%mobile%' } },
            { paymentMethod: { [Op.like]: '%mpesa%' } },
            { paymentMethod: { [Op.like]: '%m-pesa%' } }
          ]
        });
      } else {
        baseWhere[Op.and].push({
          paymentMethod: { [Op.like]: `%${paymentMethod}%` }
        });
      }
    }

    // Add search filter (matching invoiceNumber, customerName, cashierName)
    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim()}%`;
      baseWhere[Op.and] = baseWhere[Op.and] || [];
      baseWhere[Op.and].push({
        [Op.or]: [
          { invoiceNumber: { [Op.like]: q } },
          { customerName: { [Op.like]: q } },
          { cashierName: { [Op.like]: q } }
        ]
      });
    }

    const whereClause = withSaleFilter(baseWhere, REALIZED_SALE_FILTER);
    const netTotalExpr = `GREATEST(0, total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`;

    const statsPromise = Sale.findOne({
      where: whereClause,
      attributes: [
        [sequelize.fn('COUNT', sequelize.col('id')), 'totalSales'],
        [sequelize.literal(`COALESCE(SUM(${netTotalExpr}), 0)`), 'totalRevenue'],
        [sequelize.literal(`COALESCE(AVG(${netTotalExpr}), 0)`), 'averageTicket']
      ],
      raw: true
    });

    const shouldIncludeBreakdown = includePaymentBreakdown === 'true' || includePaymentBreakdown === true;
    const shouldIncludeCreditSplit = shouldIncludeBreakdown || includeCreditSplit === 'true' || includeCreditSplit === true;

    let statsResult;
    let totalOrders;
    let paymentRows;

    if (shouldIncludeBreakdown) {
      [statsResult, totalOrders, paymentRows] = await Promise.all([
        statsPromise,
        Sale.count({ where: baseWhere }),
        Sale.findAll({
          where: baseWhere,
          attributes: [
            'paymentMethod',
            'saleStatus',
            'status',
            [sequelize.fn('COUNT', sequelize.col('id')), 'count']
          ],
          group: ['paymentMethod', 'saleStatus', 'status'],
          raw: true
        })
      ]);
    } else {
      statsResult = await statsPromise;
    }

    const totalSales = parseInt(statsResult?.totalSales || 0, 10);
    const totalRevenue = parseFloat(statsResult?.totalRevenue || 0);
    const averageTicket = parseFloat(statsResult?.averageTicket || 0);

    const response = {
      totalSales,
      totalRevenue,
      averageTicket
    };

    if (shouldIncludeCreditSplit) {
      const statsStart = baseWhere.createdAt ? baseWhere.createdAt[Op.between]?.[0] : null;
      const statsEnd = baseWhere.createdAt ? baseWhere.createdAt[Op.between]?.[1] : null;
      const [realizedSalesForSplit, statsRepayments, statsWriteOffs] = await Promise.all([
        Sale.findAll({
          where: whereClause,
          attributes: ['id', 'total', 'paymentMethod'],
          raw: true
        }),
        fetchCreditRepayments({
          shopId: req.user.shopId,
          startDate: statsStart,
          endDate: statsEnd,
          actorId: cashierId || null
        }),
        fetchCreditWriteOffs({
          shopId: req.user.shopId,
          startDate: statsStart,
          endDate: statsEnd
        })
      ]);
      const creditSplitSummary = await summarizeSalesAndCredit({
        sales: realizedSalesForSplit,
        repayments: statsRepayments,
        writeOffs: statsWriteOffs
      });

      response.salesIssued = creditSplitSummary.salesIssued;
      response.creditIssued = creditSplitSummary.creditIssued;
      response.badDebtWrittenOff = creditSplitSummary.badDebtWrittenOff;
      response.cashCollectedFromSales = creditSplitSummary.cashCollectedFromSales;
      response.collectedFromSales = creditSplitSummary.collectedFromSales;
      response.collectedRevenue = creditSplitSummary.collectedRevenue;
      response.collectedSalesByMethod = creditSplitSummary.collectedSalesByMethod;
      response.creditRepaymentsCollected = creditSplitSummary.creditRepaymentsCollected;
      response.totalCashCollected = creditSplitSummary.totalCashCollected;
      response.totalCollected = creditSplitSummary.totalCollected;
    }

    if (shouldIncludeBreakdown) {
      response.totalOrders = totalOrders;
      const paymentBreakdown = {
        cash: 0,
        mobile: 0,
        card: 0,
        credit: 0,
        split: 0,
        completed: 0,
        pending: 0,
        refunded: 0
      };

      if (Array.isArray(paymentRows)) {
        paymentRows.forEach((row) => {
          const count = parseInt(row.count || 0, 10);
          const method = (row.paymentMethod || '').toUpperCase();
          const saleStatus = (row.saleStatus || '').toLowerCase();
          const status = (row.status || '').toLowerCase();

          if (method === 'CREDIT') {
            paymentBreakdown.credit += count;
          } else if (method === 'SPLIT') {
            paymentBreakdown.split += count;
          } else if (method.includes('CASH')) {
            paymentBreakdown.cash += count;
          } else if (method.includes('CARD')) {
            paymentBreakdown.card += count;
          } else {
            paymentBreakdown.mobile += count;
          }

          if (saleStatus === 'completed' || status === 'completed') {
            paymentBreakdown.completed += count;
          } else if (saleStatus === 'pending' || status === 'pending') {
            paymentBreakdown.pending += count;
          } else if (saleStatus.includes('refund') || status.includes('refund')) {
            paymentBreakdown.refunded += count;
          }
        });
      }
      response.paymentBreakdown = paymentBreakdown;
    }

    res.json(response);
  } catch (error) {
    console.error('Sales statistics error:', error);
    res.status(500).json({ error: 'Failed to fetch sales statistics' });
  }
};

// Get all sales for admin with filtering by cashier and date range
exports.getAllSalesForAdmin = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    const { startDate, endDate, cashierId, paymentStatus, paymentMethod, search, sortBy = 'createdAt', sortOrder = 'DESC' } = req.query;

    // Build where clause
    const whereClause = {
      shopId: req.user.shopId
    };

    // Add date range filter with proper end-of-day boundary
    if (startDate || endDate) {
      const start = parseDate(startDate, new Date(new Date().setHours(0, 0, 0, 0)));
      const end = parseDate(endDate, new Date());
      if (end && typeof end.setHours === 'function') {
        end.setHours(23, 59, 59, 999);
      }
      if (start && typeof start.setHours === 'function' && (!startDate || startDate === '')) {
        start.setHours(0, 0, 0, 0);
      }
      whereClause.createdAt = {
        [Op.between]: [start, end]
      };
    }

    // Add cashier filter
    if (cashierId) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cashierId);
      if (isUuid) {
        whereClause.employeeId = cashierId;
      } else {
        whereClause.userId = cashierId;
      }
    }

    // Add payment status filter
    if (paymentStatus) {
      const statusUpper = String(paymentStatus).toUpperCase();
      whereClause[Op.and] = whereClause[Op.and] || [];
      if (statusUpper === 'PAID' || statusUpper === 'COMPLETED') {
        whereClause[Op.and].push({
          [Op.or]: [
            { saleStatus: { [Op.in]: ['completed', 'confirmed'] } },
            { status: 'completed' }
          ]
        });
      } else if (statusUpper === 'PENDING') {
        whereClause[Op.and].push({
          [Op.or]: [
            { saleStatus: 'pending' },
            { status: 'pending' }
          ]
        });
      } else if (statusUpper === 'FAILED' || statusUpper === 'CANCELLED') {
        whereClause[Op.and].push({
          [Op.or]: [
            { saleStatus: 'cancelled' },
            { status: 'cancelled' },
            { fulfillmentStatus: 'failed' }
          ]
        });
      } else if (statusUpper === 'REFUNDED') {
        whereClause[Op.and].push({
          saleStatus: { [Op.in]: ['refunded', 'partial_refund', 'partially_refunded'] }
        });
      }
    }

    // Add payment method filter
    if (paymentMethod) {
      const methodUpper = String(paymentMethod).toUpperCase();
      whereClause[Op.and] = whereClause[Op.and] || [];
      if (methodUpper.includes('MOBILE') || methodUpper.includes('MPESA')) {
        whereClause[Op.and].push({
          [Op.or]: [
            { paymentMethod: { [Op.like]: '%mobile%' } },
            { paymentMethod: { [Op.like]: '%mpesa%' } },
            { paymentMethod: { [Op.like]: '%m-pesa%' } }
          ]
        });
      } else {
        whereClause[Op.and].push({
          paymentMethod: { [Op.like]: `%${paymentMethod}%` }
        });
      }
    }

    // Add search filter (matching invoiceNumber, customerName, cashierName)
    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim()}%`;
      whereClause[Op.and] = whereClause[Op.and] || [];
      whereClause[Op.and].push({
        [Op.or]: [
          { invoiceNumber: { [Op.like]: q } },
          { customerName: { [Op.like]: q } },
          { cashierName: { [Op.like]: q } }
        ]
      });
    }

    // Whitelist sortBy column to prevent SQL errors
    const allowedSortColumns = ['id', 'createdAt', 'total', 'subtotal', 'invoiceNumber', 'saleStatus', 'paymentMethod'];
    const safeSortBy = allowedSortColumns.includes(sortBy) ? sortBy : 'createdAt';
    const safeSortOrder = String(sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const [total, rows] = await Promise.all([
      Sale.count({ where: whereClause }),
      Sale.findAll({
        where: whereClause,
        attributes: {
          exclude: ['UserId', 'CustomerId']
        },
        include: [
          {
            model: SaleItem,
            required: false,
            as: 'SaleItems',
            include: [{
              model: Product,
              as: 'Product',
              attributes: ['id', 'name', 'sku', 'price'],
              required: false
            }]
          },
          {
            model: Customer,
            as: 'Customer',
            attributes: ['id', 'name', 'email', 'phone'],
            required: false
          },
          {
            model: Employee,
            attributes: ['id', 'firstName', 'lastName', 'email'],
            as: 'Employee',
            required: false
          },
          {
            model: User,
            attributes: ['id', 'name', 'email'],
            required: false
          }
        ],
        order: [[safeSortBy, safeSortOrder], ['id', 'DESC']],
        limit,
        offset
      })
    ]);
    const sales = { count: total, rows };

    // Log for debugging
    console.log('Fetched sales:', {
      total: sales.count,
      returned: sales.rows.length,
      sample: sales.rows.length > 0 ? {
        id: sales.rows[0].id,
        saleItemsCount: sales.rows[0].SaleItems?.length || 0,
        customer: sales.rows[0].Customer?.name || 'No customer',
        employee: sales.rows[0].Employee?.firstName || sales.rows[0].User?.name || 'No employee/user'
      } : null
    });

    const normalizedRows = sales.rows.map((row) => {
      const sale = row.get ? row.get({ plain: true }) : row;

      const saleItems = Array.isArray(sale.SaleItems) ? sale.SaleItems : [];
      const products = saleItems.map((si) => ({
        id: si.Product?.id ?? si.productId ?? null,
        name: si.Product?.name ?? 'Unknown',
        quantity: si.quantity ?? 0,
        priceAtSale: parseFloat(
          (si.price ?? si.unitPrice ?? si.originalPrice ?? 0)
        ),
        Product: si.Product
      }));

      const itemsText = saleItems.map(item =>
        `${item.quantity}x ${item.Product?.name || 'Unknown Product'}`
      ).join(', ');

      const employeeName = sale.Employee
        ? `${sale.Employee.firstName || ''} ${sale.Employee.lastName || ''}`.trim()
        : (sale.User?.name || null);

      return {
        ...sale,
        products,
        SaleItems: saleItems,
        items: saleItems.length > 0 ? itemsText : '0 items',
        itemCount: `${saleItems.length} items`,
        employee: employeeName,
        cashierName: employeeName || 'Walk-in Cashier',
        customer: sale.Customer ? {
          id: sale.Customer.id,
          name: sale.Customer.name,
          email: sale.Customer.email,
          phone: sale.Customer.phone
        } : null,
        Customer: sale.Customer,
        subtotal: parseFloat(sale.subtotal ?? (products.reduce((acc, p) => acc + (p.priceAtSale * p.quantity), 0))),
        discount: parseFloat(sale.discount ?? 0),
        discountType: sale.discountType || null,
        discountValue: sale.discountValue ? parseFloat(sale.discountValue) : null,
        tax: parseFloat(sale.tax ?? 0),
        taxRate: parseFloat(sale.taxRate ?? 0),
        totalAmount: parseFloat(sale.total ?? 0),
        total: parseFloat(sale.total ?? 0),
        paymentAmount: sale.paymentAmount ? parseFloat(sale.paymentAmount) : null,
        change: sale.change ? parseFloat(sale.change) : null,
        paymentMethod: (sale.paymentMethod || 'cash').toUpperCase(),
        paymentStatus: (sale.saleStatus || 'completed').toUpperCase(),
        status: (sale.saleStatus || 'completed').toUpperCase(),
        totalUnits: saleItems.reduce((acc, si) => acc + (Number(si.quantity) || 0), 0),
        saleStatus: sale.saleStatus || 'completed',
        metadata: sale.metadata || {}
      };
    });

    res.json({
      sales: normalizedRows,
      total: sales.count,
      totalPages: Math.ceil(sales.count / limit),
      currentPage: page
    });
  } catch (error) {
    console.error('Error fetching admin sales:', error);
    res.status(500).json({ error: 'Failed to fetch sales' });
  }
};

// Get cashier's own sales only
exports.getMySales = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    const { startDate, endDate, sortBy = 'createdAt', sortOrder = 'DESC' } = req.query;

    // Build where clause - only show sales made by this cashier
    // Use OR to check both userId and employeeId to handle legacy sales
    const whereClause = {
      shopId: req.user.shopId,
      [Op.or]: [
        { userId: req.user.id },
        { employeeId: req.user.id }
      ]
    };

    // Add date range filter
    if (startDate || endDate) {
      whereClause.createdAt = {
        [Op.between]: [
          parseDate(startDate, new Date(new Date().setHours(0, 0, 0, 0))),
          parseDate(endDate, new Date(new Date().setHours(23, 59, 59, 999)))
        ]
      };
    }

    const sales = await Sale.findAndCountAll({
      where: whereClause,
      attributes: {
        exclude: ['UserId', 'CustomerId'] // Explicitly exclude any duplicate columns
      },
      include: [
        {
          model: SaleItem,
          required: false,
          include: [{
            model: Product,
            attributes: ['id', 'name', 'sku'],
            required: false
          }]
        },
        {
          model: Customer,
          attributes: ['id', 'name', 'email', 'phone'],
          required: false
        }
      ],
      distinct: true,
      order: [[sortBy, sortOrder.toUpperCase()]],
      limit,
      offset
    });

    // Normalize response to match frontend expectations
    const normalizedRows = sales.rows.map((row) => {
      const sale = row.get ? row.get({ plain: true }) : row;

      const saleItems = Array.isArray(sale.SaleItems) ? sale.SaleItems : [];
      const products = saleItems.map((si) => ({
        id: si.Product?.id ?? si.ProductId ?? null,
        name: si.Product?.name ?? 'Unknown',
        quantity: si.quantity ?? 0,
        priceAtSale: parseFloat(
          (si.price ?? si.unitPrice ?? si.originalPrice ?? 0)
        )
      }));

      const itemsText = saleItems.map(item =>
        `${item.quantity}x ${item.Product?.name || 'Unknown Product'}`
      ).join(', ');

      return {
        id: sale.id,
        createdAt: sale.createdAt,
        invoiceNumber: sale.invoiceNumber,
        customer: sale.Customer ? {
          id: sale.Customer.id,
          name: sale.Customer.name,
          email: sale.Customer.email,
          phone: sale.Customer.phone
        } : null,
        Customer: sale.Customer,
        products,
        SaleItems: saleItems,
        items: saleItems.length > 0 ? itemsText : '0 items',
        itemCount: `${saleItems.length} items`,
        subtotal: parseFloat(sale.subtotal ?? (products.reduce((acc, p) => acc + (p.priceAtSale * p.quantity), 0))),
        discount: parseFloat(sale.discount ?? 0),
        discountType: sale.discountType || null,
        discountValue: sale.discountValue ? parseFloat(sale.discountValue) : null,
        tax: parseFloat(sale.tax ?? 0),
        taxRate: parseFloat(sale.taxRate ?? 0),
        totalAmount: parseFloat(sale.total ?? 0),
        total: parseFloat(sale.total ?? 0),
        paymentAmount: sale.paymentAmount ? parseFloat(sale.paymentAmount) : null,
        change: sale.change ? parseFloat(sale.change) : null,
        paymentMethod: (sale.paymentMethod || 'cash').toUpperCase(),
        paymentStatus: (sale.saleStatus || 'completed').toUpperCase(),
        status: (sale.saleStatus || 'completed').toUpperCase(),
        totalUnits: saleItems.reduce((acc, si) => acc + (Number(si.quantity) || 0), 0),
        saleStatus: sale.saleStatus || 'completed',
        metadata: sale.metadata || {}
      };
    });

    res.json({
      sales: normalizedRows,
      total: sales.count,
      totalPages: Math.ceil(sales.count / limit),
      currentPage: page
    });
  } catch (error) {
    console.error('Error fetching my sales:', error);
    res.status(500).json({ error: 'Failed to fetch sales' });
  }
};

exports.processRefund = async (req, res) => {
  const { saleId } = req.params;
  const { items, managerApprovalId, managerPassword, adminOverride } = req.body || {};
  const refundedBy = String(req.user.id);
  const resolvedScope = await resolveAuthorizedScope(req);
  const shopId = resolvedScope.shopId;
  let organizationId = resolvedScope.organizationId;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Refund items are required' });
  }

  // Filter out items with quantity <= 0
  const itemsToRefund = items.filter(item => item && Number(item.quantity) > 0);
  if (itemsToRefund.length === 0) {
    return res.status(400).json({ error: 'No items with quantity > 0 specified for refund' });
  }

  // Server-side enforcement: Only admin/manager can pass adminOverride
  if (adminOverride && !['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Admin or Manager role is strictly required to execute policy overrides.' });
  }

  const rawIdempotencyKey =
    req.headers?.['idempotency-key'] ||
    req.headers?.['x-idempotency-key'] ||
    (typeof req.header === 'function' ? (req.header('Idempotency-Key') || req.header('idempotency-key')) : null) ||
    req.body?.idempotencyKey;
  let cleanIdempotencyKey;
  try {
    cleanIdempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }

  // H-03: Warn when the caller omits the idempotency key.
  // Without a key, concurrent or duplicate refund requests cannot be deduplicated.
  // Each distinct refund action MUST supply a unique key; retries MUST reuse the same key.
  // See generateRefundFingerprint in idempotencyUtils.js for the full contract.
  if (!cleanIdempotencyKey) {
    logger.warn(
      `[processRefund] No idempotency key supplied for saleId=${saleId} shopId=${shopId} userId=${refundedBy}. ` +
      'Deduplication is disabled for this request. Callers should supply a unique Idempotency-Key header per refund action.'
    );
  }
  const refundFingerprint = cleanIdempotencyKey
    ? generateRefundFingerprint(saleId, shopId, itemsToRefund)
    : null;

  try {
    // Unlocked pre-read of Sale to determine if credit-backed before opening transaction
    const preReadSale = await Sale.findOne({ where: { id: saleId, shopId } });
    if (!preReadSale) {
      return res.status(404).json({ error: 'Sale not found' });
    }
    const isCreditBacked = await detectCreditBackedSale(preReadSale);

    if (isCreditBacked) {
      if (!organizationId) {
        return res.status(403).json({
          error: 'Organization context is required to refund a credit-backed sale.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }
      if (!preReadSale.customerId) {
        return res.status(409).json({
          error: 'Credit-backed sale is missing customer attribution; refund refused.',
          code: 'CREDIT_LEDGER_SALE_DISCREPANCY'
        });
      }
      const shopCheck = await Shop.findOne({
        where: { id: shopId, organizationId },
        attributes: ['id']
      });
      if (!shopCheck) {
        return res.status(404).json({ error: 'Sale not found' });
      }
    }

    // Fetch system settings for return policy & approval thresholds
    const systemSettings = await SystemSettings.findOne({ where: { shopId } });
    const returnWindowDays = systemSettings?.returnWindowDays !== undefined ? systemSettings.returnWindowDays : 30;
    const maxUnapproved = parseFloat(systemSettings?.maxUnapprovedRefundAmount !== undefined ? systemSettings.maxUnapprovedRefundAmount : 5000);

    const t = await sequelize.transaction();

    try {
      // 1. Lock order: for credit-backed sales, lock CustomerCreditAccount FIRST, then Sale,
      //    then re-verify customerId/organizationId unchanged. Non-credit sales keep current lock order.
      //    No non-locking SELECT runs inside `t` prior to these FOR UPDATE locks so InnoDB
      //    REPEATABLE READ opens its consistent snapshot strictly after acquiring the mutex.
      let lockedCreditAccount = null;
      if (isCreditBacked) {
        lockedCreditAccount = await CustomerCreditAccount.findOne({
          where: { customerId: preReadSale.customerId, organizationId },
          lock: t.LOCK.UPDATE,
          transaction: t
        });
        if (!lockedCreditAccount) {
          await t.rollback();
          return res.status(409).json({
            error: 'Credit account not found for credit-backed sale; refund refused.',
            code: 'CREDIT_LEDGER_ENTRY_MISSING'
          });
        }
      }

      const sale = await Sale.findOne({
        where: { id: saleId, shopId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (!sale) {
        await t.rollback();
        return res.status(404).json({ error: 'Sale not found' });
      }

      if (isCreditBacked) {
        if (
          Number(sale.customerId) !== Number(lockedCreditAccount.customerId) ||
          Number(lockedCreditAccount.organizationId) !== Number(organizationId)
        ) {
          await t.rollback();
          return res.status(409).json({
            error: 'Sale customer or organization changed concurrently.',
            code: 'CONCURRENT_MODIFICATION_DETECTED'
          });
        }
      } else if (await detectCreditBackedSale(sale, t)) {
        await t.rollback();
        return res.status(409).json({
          error: 'Sale transitioned to credit concurrently; retry refund.',
          code: 'CONCURRENT_MODIFICATION_DETECTED'
        });
      }

      // 2. Idempotency check under the locks
      if (cleanIdempotencyKey) {
        // Primary check: dedicated database-level RefundIdempotency table
        const existingTableRecord = await RefundIdempotency.findOne({
          where: { shopId, idempotencyKey: cleanIdempotencyKey },
          lock: t.LOCK.UPDATE,
          transaction: t
        });

        if (existingTableRecord) {
          // Cross-sale protection: prevent replaying or exposing a different sale's refund
          if (Number(existingTableRecord.saleId) !== Number(sale.id)) {
            await t.rollback();
            return res.status(409).json({
              error: 'Idempotency key has already been used for a different sale',
              code: 'IDEMPOTENCY_KEY_REUSED'
            });
          }

          if (existingTableRecord.requestFingerprint && existingTableRecord.requestFingerprint !== refundFingerprint) {
            await t.rollback();
            return res.status(409).json({
              error: 'Idempotency key has already been used with a different refund payload',
              code: 'IDEMPOTENCY_KEY_REUSED'
            });
          }

          let duplicateRefunds = [];
          if (Array.isArray(existingTableRecord.refundIds) && existingTableRecord.refundIds.length > 0) {
            duplicateRefunds = await SaleRefund.findAll({
              where: { id: existingTableRecord.refundIds, saleId: sale.id, shopId },
              transaction: t
            });
          }

          const cachedPayload = existingTableRecord.responsePayload || {};

          await t.commit();
          return res.status(200).json({
            ...cachedPayload,
            refunds: duplicateRefunds.length > 0 ? duplicateRefunds : (cachedPayload.refunds || []),
            saleStatus: existingTableRecord.saleStatus || sale.saleStatus,
            totalRefundAmount: parseFloat(existingTableRecord.totalRefundAmount || cachedPayload.totalRefundAmount || 0),
            totalTaxRefunded: parseFloat(existingTableRecord.totalTaxRefunded || cachedPayload.totalTaxRefunded || 0),
            taxRefunded: parseFloat(existingTableRecord.totalTaxRefunded || cachedPayload.totalTaxRefunded || 0),
            isDuplicate: true
          });
        }

        // Secondary fallback for legacy refunds stored in Sale.metadata
        const existingIdempotencyMap = sale.metadata?.refundIdempotency || {};
        if (existingIdempotencyMap[cleanIdempotencyKey]) {
          const entry = existingIdempotencyMap[cleanIdempotencyKey];
          if (entry.fingerprint && entry.fingerprint !== refundFingerprint) {
            await t.rollback();
            return res.status(409).json({
              error: 'Idempotency key has already been used with a different refund payload',
              code: 'IDEMPOTENCY_KEY_REUSED'
            });
          }

          const duplicateRefunds = Array.isArray(entry.refundIds) && entry.refundIds.length > 0
            ? await SaleRefund.findAll({
                where: { id: entry.refundIds, saleId: sale.id, shopId },
                transaction: t
              })
            : [];

          await t.commit();
          return res.status(200).json({
            refunds: duplicateRefunds,
            saleStatus: entry.saleStatus || sale.saleStatus,
            totalRefundAmount: entry.totalRefundAmount,
            totalTaxRefunded: entry.totalTaxRefunded,
            taxRefunded: entry.totalTaxRefunded,
            isDuplicate: true
          });
        }
      }

      // 3. Validate sale lifecycle state inside the transaction
      if (
        sale.saleStatus === 'cancelled' ||
        sale.status === 'cancelled' ||
        sale.metadata?.isDeleted === true
      ) {
        await t.rollback();
        return res.status(400).json({ error: 'Cannot process refund for a cancelled or deleted sale' });
      }

      if (
        ['pending', 'confirmed', 'processing'].includes(sale.saleStatus) ||
        sale.status === 'pending' ||
        sale.fulfillmentStatus === 'failed'
      ) {
        await t.rollback();
        return res.status(400).json({ error: 'Cannot process refund for an uncompleted or failed sale' });
      }

      // 3b. Credit-backed consistency & unallocated-repayment guard (after account + sale lock)
      let creditConsistency = null;
      if (isCreditBacked) {
        creditConsistency = await CustomerCreditService.verifySaleCreditLedgerConsistency({
          sale,
          account: lockedCreditAccount,
          organizationId,
          transaction: t
        });
        await CustomerCreditService.assertNoBlockingUnallocatedRepayments({
          account: lockedCreditAccount,
          organizationId,
          hasOpenSaleAmountDue: creditConsistency.saleAmountDueCents > 0,
          transaction: t
        });
      }

      // Return Window Eligibility Check
      const daysSinceSale = (new Date() - new Date(sale.createdAt)) / (1000 * 60 * 60 * 24);
      if (daysSinceSale > returnWindowDays && !adminOverride && req.user.role !== 'admin') {
        await t.rollback();
        return res.status(400).json({
          error: `Return window expired. Sales older than ${returnWindowDays} days require administrator override.`
        });
      }

      // 4. Current-read SaleItems and processed SaleRefunds inside transaction t
      const saleItems = await SaleItem.findAll({
        where: { saleId: sale.id },
        lock: t.LOCK.SHARE,
        transaction: t
      });

      // Aggregate duplicate SaleItem lines for the same productId within a sale
      const saleItemsMap = new Map();
      for (const si of saleItems) {
        const pid = si.productId;
        const lineQty = Number(si.quantity || 0);
        const unitPrice = parseFloat(si.unitPrice || si.price || si.originalPrice || 0);
        const grossLine = lineQty * unitPrice;
        const recordedSub = parseFloat(si.subtotal !== undefined && si.subtotal !== null ? si.subtotal : grossLine);
        const lineDisc = parseFloat(si.discount || 0);
        const lineTaxAmt = parseFloat(si.taxAmount || 0);
        const lineTaxRt = parseFloat(si.taxRate || 0);

        if (!saleItemsMap.has(pid)) {
          saleItemsMap.set(pid, {
            productId: pid,
            quantity: lineQty,
            unitPrice,
            price: parseFloat(si.price || unitPrice || 0),
            originalPrice: parseFloat(si.originalPrice || unitPrice || 0),
            subtotal: recordedSub,
            discount: lineDisc,
            taxAmount: lineTaxAmt,
            taxRate: lineTaxRt,
            metadata: si.metadata || {}
          });
        } else {
          const existing = saleItemsMap.get(pid);
          const prevQty = existing.quantity;
          const newQty = prevQty + lineQty;
          existing.quantity = newQty;
          existing.subtotal = existing.subtotal + recordedSub;
          existing.discount = existing.discount + lineDisc;
          existing.taxAmount = existing.taxAmount + lineTaxAmt;
          existing.unitPrice = newQty > 0 ? ((existing.unitPrice * prevQty) + grossLine) / newQty : unitPrice;
          existing.price = existing.unitPrice;
        }
      }

      // Find all previous refunds for this sale using locking current read
      const previousRefunds = await SaleRefund.findAll({
        where: { saleId: sale.id, status: 'processed' },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      // Map of productId -> sum of previously refunded quantity
      const previouslyRefundedMap = new Map();
      previousRefunds.forEach(pr => {
        const qty = previouslyRefundedMap.get(pr.productId) || 0;
        previouslyRefundedMap.set(pr.productId, qty + (pr.quantity || 0));
      });

      // Validate each item, non-returnable status, and available quantity inside transaction t
      const requestedQtyByProduct = new Map();
      const productRecordsMap = new Map();
      for (const item of itemsToRefund) {
        const saleItem = saleItemsMap.get(item.productId);
        if (!saleItem) {
          await t.rollback();
          return res.status(400).json({ error: `Product ${item.productId} was not part of this sale` });
        }

        const prevQty = previouslyRefundedMap.get(item.productId) || 0;
        const alreadyRequestedQty = requestedQtyByProduct.get(item.productId) || 0;
        const availableQty = saleItem.quantity - prevQty - alreadyRequestedQty;

        if (item.quantity > availableQty) {
          await t.rollback();
          return res.status(400).json({
            error: `Cannot refund ${item.quantity} units of product ${item.productId}. Only ${Math.max(0, availableQty)} units available for refund.`
          });
        }
        requestedQtyByProduct.set(item.productId, alreadyRequestedQty + item.quantity);

        const productWhere = organizationId
          ? { id: item.productId, [Op.or]: [{ shopId }, { organizationId }] }
          : { id: item.productId, shopId };
        const productRecord = await Product.findOne({ where: productWhere, transaction: t });
        if (productRecord) {
          productRecordsMap.set(item.productId, productRecord);
        }
        const canBypassNonReturnable = adminOverride && ['admin', 'manager'].includes(req.user.role);
        if (productRecord && productRecord.nonReturnable && !canBypassNonReturnable && req.user.role !== 'admin') {
          await t.rollback();
          return res.status(400).json({ error: `Product "${productRecord.name}" is marked as non-returnable.` });
        }
      }

      // Retrieve whether sale was tax-inclusive
      const isTaxInclusive = Boolean(sale.metadata?.taxInclusive);

      // Calculate total net refund amount across all requested items (net price accounting for discounts and tax)
      let calculatedTotalRefund = 0;
      const runningRefundedByProduct = new Map(previouslyRefundedMap);
      const runningRefundedTaxByProduct = new Map();
      previousRefunds.forEach(r => {
        const prevTax = runningRefundedTaxByProduct.get(r.productId) || 0;
        runningRefundedTaxByProduct.set(r.productId, prevTax + parseFloat(r.metadata?.taxAmount || 0));
      });

      const itemsWithNetPrice = itemsToRefund.map(item => {
        const saleItem = saleItemsMap.get(item.productId);
        const lineQuantity = saleItem.quantity || 1;
        const unitPrice = parseFloat(saleItem.unitPrice || saleItem.price || saleItem.originalPrice || 0);
        const grossLineAmount = lineQuantity * unitPrice;
        const recordedSubtotal = parseFloat(saleItem.subtotal !== undefined && saleItem.subtotal !== null ? saleItem.subtotal : grossLineAmount);
        const lineDiscount = parseFloat(saleItem.discount || 0);

        // If recordedSubtotal is already net of discount, avoid double-subtracting
        let netLineAmount;
        if (recordedSubtotal <= grossLineAmount - lineDiscount && grossLineAmount > 0 && lineDiscount > 0) {
          netLineAmount = recordedSubtotal;
        } else {
          netLineAmount = Math.max(0, recordedSubtotal - lineDiscount);
        }

        const netUnitPrice = lineQuantity > 0 ? netLineAmount / lineQuantity : 0;
        const lineNetRefund = round2(item.quantity * netUnitPrice);

        // Proportional tax allocation
        const lineTaxAmount = parseFloat(saleItem.taxAmount || 0);
        const lineTaxRate = parseFloat(saleItem.taxRate || 0);
        const effectiveTaxCategory = saleItem.metadata?.taxCategory || (lineTaxRate > 0 ? 'standard' : 'exempt');

        const prevQty = runningRefundedByProduct.get(item.productId) || 0;
        const isFinalItemRefund = (prevQty + item.quantity) >= lineQuantity;

        let lineRefundTax = 0;
        if (lineTaxAmount > 0) {
          if (isFinalItemRefund) {
            const prevRefundedTaxOnItem = runningRefundedTaxByProduct.get(item.productId) || 0;
            lineRefundTax = Math.max(0, round2(lineTaxAmount - prevRefundedTaxOnItem));
          } else {
            lineRefundTax = round2(lineTaxAmount * (item.quantity / lineQuantity));
          }
        }

        runningRefundedByProduct.set(item.productId, prevQty + item.quantity);
        runningRefundedTaxByProduct.set(
          item.productId,
          (runningRefundedTaxByProduct.get(item.productId) || 0) + lineRefundTax
        );

        // Total refund for line: in inclusive mode, shelf price includes tax; in exclusive mode, tax is refunded on top
        let lineRefundAmount;
        let linePreTaxNetRefund;
        if (isTaxInclusive) {
          lineRefundAmount = lineNetRefund;
          linePreTaxNetRefund = round2(Math.max(0, lineRefundAmount - lineRefundTax));
        } else {
          lineRefundAmount = round2(lineNetRefund + lineRefundTax);
          linePreTaxNetRefund = lineNetRefund;
        }

        calculatedTotalRefund += lineRefundAmount;

        return {
          ...item,
          netUnitPrice,
          lineNetRefund,
          linePreTaxNetRefund,
          lineRefundTax,
          lineTaxRate,
          effectiveTaxCategory,
          lineRefundAmount
        };
      });

      const totalRefundAmount = round2(calculatedTotalRefund);
      const totalRefundTax = round2(itemsWithNetPrice.reduce((sum, it) => sum + it.lineRefundTax, 0));

      // Approval Threshold & Credential Check
      let verifiedManagerId = null;

      if (totalRefundAmount > maxUnapproved && req.user.role !== 'admin') {
        if (!managerApprovalId) {
          await t.rollback();
          return res.status(403).json({
            error: `Refund total (${totalRefundAmount} KSh) exceeds unapproved threshold (${maxUnapproved} KSh). Manager approval & password credentials are required.`
          });
        }

        if (!managerPassword || typeof managerPassword !== 'string' || managerPassword.trim() === '') {
          await t.rollback();
          return res.status(401).json({ error: 'Manager password credential is strictly required for threshold approval.' });
        }

        if (!isIntegerId(managerApprovalId)) {
          await t.rollback();
          return res.status(403).json({ error: 'Selected approving user is not an active Manager or Admin.' });
        }

        const approvingManager = await User.findOne({
          where: { id: parseInt(managerApprovalId, 10), shopId, active: true },
          transaction: t
        });

        if (!approvingManager || !['manager', 'admin'].includes(approvingManager.role)) {
          await t.rollback();
          return res.status(403).json({ error: 'Selected approving user is not an active Manager or Admin.' });
        }

        const isValidPassword = await approvingManager.validatePassword(managerPassword);
        if (!isValidPassword) {
          await t.rollback();
          return res.status(401).json({ error: `Invalid password for approving manager ${approvingManager.name || approvingManager.email}.` });
        }

        verifiedManagerId = String(approvingManager.id);
      } else if (managerApprovalId) {
        if (req.user.role !== 'admin') {
          if (!managerPassword || typeof managerPassword !== 'string' || managerPassword.trim() === '') {
            await t.rollback();
            return res.status(401).json({ error: 'Manager password credential is strictly required when submitting manager approval.' });
          }

          if (!isIntegerId(managerApprovalId)) {
            await t.rollback();
            return res.status(403).json({ error: 'Selected approving user is not an active Manager or Admin.' });
          }

          const approvingManager = await User.findOne({
            where: { id: parseInt(managerApprovalId, 10), shopId, active: true },
            transaction: t
          });

          if (!approvingManager || !['manager', 'admin'].includes(approvingManager.role)) {
            await t.rollback();
            return res.status(403).json({ error: 'Selected approving user is not an active Manager or Admin.' });
          }

          const isValidPassword = await approvingManager.validatePassword(managerPassword);
          if (!isValidPassword) {
            await t.rollback();
            return res.status(401).json({ error: `Invalid password for approving manager ${approvingManager.name || approvingManager.email}.` });
          }
        }

        verifiedManagerId = String(managerApprovalId);
      }

      // Determine refund method & credit/real split (D1)
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(refundedBy);
      const processedBy = isUuid ? refundedBy : null;

      let legacyRefundMethod = null;
      let creditPart1Cents = 0;
      let creditPart2Cents = 0;
      let creditTotalRefundCents = 0;
      let creditReversalPlan = null;
      let perItemSplitPlans = null;
      let effectiveTotalRefundAmount = totalRefundAmount;

      if (!isCreditBacked) {
        legacyRefundMethod = (sale.paymentMethod === 'mobile' || sale.paymentMethod === 'mobile_money')
          ? 'mobile_money'
          : (['cash', 'card', 'store_credit'].includes(sale.paymentMethod) ? sale.paymentMethod : 'cash');
      } else {
        for (const it of itemsWithNetPrice) {
          it.lineRefundCents = amountToCents(Number(it.lineRefundAmount).toFixed(2), 'Line refund amount');
        }
        creditTotalRefundCents = itemsWithNetPrice.reduce((sum, it) => sum + it.lineRefundCents, 0);
        effectiveTotalRefundAmount = centsToCurrency(creditTotalRefundCents);

        const saleTotalCents = amountToCents(sale.total, 'Sale total');
        const previousRefundedCents = previousRefunds.reduce(
          (sum, pr) => sum + amountToCents(pr.amount, 'Previous refund amount'),
          0
        );
        const maxRemainingSaleCents = Math.max(0, saleTotalCents - previousRefundedCents);
        if (creditTotalRefundCents > maxRemainingSaleCents) {
          throw createDomainError(
            `Refund total (${centsToCurrency(creditTotalRefundCents).toFixed(2)}) exceeds remaining unrefunded sale total (${centsToCurrency(maxRemainingSaleCents).toFixed(2)}).`,
            400,
            'REFUND_EXCEEDS_SALE_TOTAL'
          );
        }

        const accountBalanceCents = amountToCents(lockedCreditAccount.currentBalance, 'Account currentBalance');
        creditPart1Cents = Math.min(
          creditTotalRefundCents,
          creditConsistency.saleAmountDueCents,
          Math.max(0, accountBalanceCents)
        );
        creditPart2Cents = creditTotalRefundCents - creditPart1Cents;

        creditReversalPlan = await collectAndPlanRealPaymentReversals({
          sale,
          shopId,
          organizationId,
          allocations: creditConsistency.allocations,
          part2Cents: creditPart2Cents,
          transaction: t
        });

        let remCreditCents = creditPart1Cents;
        const drawCursors = creditReversalPlan.draws.map((d) => ({
          ...d,
          remCents: d.drawCents
        }));

        perItemSplitPlans = itemsWithNetPrice.map((it) => {
          const rowCreditCents = Math.min(it.lineRefundCents, remCreditCents);
          remCreditCents -= rowCreditCents;
          const rowRealCents = it.lineRefundCents - rowCreditCents;

          const rowRealBreakdowns = [];
          let needRealCents = rowRealCents;
          for (const dc of drawCursors) {
            if (needRealCents <= 0) break;
            if (dc.remCents <= 0) continue;
            const takeCents = Math.min(needRealCents, dc.remCents);
            dc.remCents -= takeCents;
            needRealCents -= takeCents;
            rowRealBreakdowns.push({
              method: dc.methodInfo.rawMethod,
              refundMethod: dc.methodInfo.refundEnumMethod,
              amountCents: takeCents,
              amount: centsToCurrency(takeCents),
              manualPayoutRequired: dc.methodInfo.manualPayoutRequired,
              sourceType: dc.sourceType
            });
          }

          if (rowRealCents === 0) {
            return {
              rowRefundMethod: 'credit',
              rowMethodMeta: 'credit',
              rowCreditCents,
              rowRealCents: 0,
              rowRealBreakdowns: [],
              manualPayoutRequired: false,
              manualPayoutCents: 0
            };
          }

          const byEnum = new Map();
          for (const b of rowRealBreakdowns) {
            const existing = byEnum.get(b.refundMethod) || {
              refundMethod: b.refundMethod,
              rawMethod: b.method,
              cents: 0
            };
            existing.cents += b.amountCents;
            byEnum.set(b.refundMethod, existing);
          }
          let dominant = null;
          for (const candidate of byEnum.values()) {
            if (!dominant || candidate.cents > dominant.cents) {
              dominant = candidate;
            }
          }

          const rowManualPayoutCents = rowRealBreakdowns
            .filter((b) => b.manualPayoutRequired)
            .reduce((sum, b) => sum + b.amountCents, 0);

          return {
            rowRefundMethod: dominant.refundMethod,
            rowMethodMeta: dominant.rawMethod,
            rowCreditCents,
            rowRealCents,
            rowRealBreakdowns,
            manualPayoutRequired: rowManualPayoutCents > 0,
            manualPayoutCents: rowManualPayoutCents
          };
        });
      }

      // Pre-lock Inventory rows in deterministic ascending productId order for restock items
      const restockProductIds = [...new Set(
        itemsWithNetPrice
          .filter(it => {
            const disp = ['restock', 'damaged_writeoff', 'return_to_supplier'].includes(it.disposition)
              ? it.disposition
              : 'restock';
            return disp === 'restock';
          })
          .map(it => it.productId)
      )].sort((a, b) => Number(a) - Number(b));

      const lockedInventoryMap = new Map();
      for (const pid of restockProductIds) {
        const inv = await Inventory.findOne({
          where: { productId: pid, shopId },
          lock: t.LOCK.UPDATE,
          transaction: t
        });
        if (inv) {
          lockedInventoryMap.set(pid, inv);
        }
      }

      const creditNoteNumber = await generateNextCreditNoteNumber({ shopId, transaction: t });

      const createdRefunds = [];

      for (let itemIdx = 0; itemIdx < itemsWithNetPrice.length; itemIdx += 1) {
        const item = itemsWithNetPrice[itemIdx];
        const rowPlan = isCreditBacked ? perItemSplitPlans[itemIdx] : null;
        const disposition = ['restock', 'damaged_writeoff', 'return_to_supplier'].includes(item.disposition)
          ? item.disposition
          : 'restock';

        const validReasonCodes = ['DEFECTIVE', 'WRONG_ITEM', 'EXPIRED', 'CHANGED_MIND', 'OTHER'];
        const reasonCode = validReasonCodes.includes(item.reasonCode)
          ? item.reasonCode
          : (validReasonCodes.includes(item.reason) ? item.reason : 'OTHER');

        const baseReasonNotes = item.reasonNotes || item.reason || 'Customer Return';
        const reasonNotes = (rowPlan && rowPlan.manualPayoutRequired)
          ? `${baseReasonNotes} [Manual payout required: ${centsToCurrency(rowPlan.manualPayoutCents).toFixed(2)}]`
          : baseReasonNotes;

        const rowRefundMethod = isCreditBacked ? rowPlan.rowRefundMethod : legacyRefundMethod;
        const rowAmount = isCreditBacked ? centsToCurrency(item.lineRefundCents) : item.lineRefundAmount;

        // a. Insert row into SaleRefunds
        const refundRow = await SaleRefund.create({
          saleId: parseInt(saleId, 10),
          productId: item.productId,
          quantity: item.quantity,
          amount: rowAmount,
          refundAmount: rowAmount,
          reason: reasonNotes,
          reasonCode,
          reasonNotes,
          disposition,
          managerApprovalId: verifiedManagerId || managerApprovalId || null,
          refundMethod: rowRefundMethod,
          processedBy,
          refundedBy,
          status: 'processed',
          shopId,
          refundedAt: new Date(),
          creditNoteNumber,
          metadata: {
            disposition,
            isWriteOff: disposition === 'damaged_writeoff',
            taxAmount: item.lineRefundTax,
            taxRate: item.lineTaxRate,
            taxCategory: item.effectiveTaxCategory,
            netAmount: item.linePreTaxNetRefund,
            ...(isCreditBacked ? {
              creditPortionCents: rowPlan.rowCreditCents,
              creditPortion: centsToCurrency(rowPlan.rowCreditCents),
              realPortionCents: rowPlan.rowRealCents,
              realPortion: centsToCurrency(rowPlan.rowRealCents),
              method: rowPlan.rowMethodMeta,
              realMethods: rowPlan.rowRealBreakdowns,
              manualPayoutRequired: rowPlan.manualPayoutRequired,
              ...(rowPlan.manualPayoutRequired ? {
                manualPayoutAmountCents: rowPlan.manualPayoutCents,
                manualPayoutAmount: centsToCurrency(rowPlan.manualPayoutCents),
                manualPayoutStatus: 'pending'
              } : {})
            } : {}),
            ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {})
          }
        }, { transaction: t });

        createdRefunds.push(refundRow);

        // b. Update inventory ONLY if disposition is 'restock'
        if (disposition === 'restock') {
          let inventory = lockedInventoryMap.get(item.productId) || await Inventory.findOne({
            where: { productId: item.productId, shopId },
            lock: t.LOCK.UPDATE,
            transaction: t
          });

          let product = productRecordsMap.get(item.productId);
          if (!product) {
            const productWhere = organizationId
              ? { id: item.productId, [Op.or]: [{ shopId }, { organizationId }] }
              : { id: item.productId, shopId };
            product = await Product.findOne({
              where: productWhere,
              transaction: t
            });
          }

          if (!inventory && product) {
            logger.warn(`[processRefund] No inventory row found for productId ${product.id} and shopId ${shopId}. Creating explicit default.`);
            inventory = await Inventory.create({
              productId: product.id,
              shopId,
              stockQuantity: 0,
              reorderPoint: 10
            }, { transaction: t });
            lockedInventoryMap.set(item.productId, inventory);
          }

          if (inventory) {
            const prevStock = parseFloat(inventory.stockQuantity || 0);
            const newStock = prevStock + item.quantity;
            await inventory.update({ stockQuantity: newStock }, { transaction: t });
            await StockMovement.create({
              shopId,
              organizationId: organizationId || product?.organizationId,
              productId: item.productId,
              quantity: item.quantity,
              previousStock: prevStock,
              newStock: newStock,
              type: 'SALE_REFUND',
              reference: `REFUND-${sale.invoiceNumber || sale.id}`,
              userId: (!req.user?.isEmployee && typeof req.user?.id === 'number') ? req.user.id : null,
              employeeId: req.user?.isEmployee ? req.user.id : null
            }, { transaction: t });
          }
        } else if (disposition === 'damaged_writeoff') {
          // Log damaged write-off loss in ActivityLogs
          await logActivity({
            shopId,
            performedBy: req.user.id,
            performedByType: req.user.isEmployee ? 'employee' : 'user',
            action: 'inventory_writeoff',
            entity: 'product',
            entityId: item.productId,
            details: `Wrote off ${item.quantity} units of product ${item.productId} as damaged/defective from refund #${refundRow.id}`
          }, t);
        }
      }

      // c. Post REFUND_CREDIT ledger entry for Part 1 and/or negative SalePayment row(s) for Part 2
      if (!isCreditBacked) {
        await SalePayment.create({
          saleId: parseInt(saleId, 10),
          amount: -effectiveTotalRefundAmount,
          paymentMethod: legacyRefundMethod,
          paymentReference: `REFUND-${saleId}-${Date.now()}`,
          paymentProvider: 'System Refund Reversal',
          status: 'completed',
          processedBy,
          shopId,
          paidAt: new Date(),
          metadata: {
            isRefundReversal: true,
            refundedBy,
            managerApprovalId: managerApprovalId || null
          }
        }, { transaction: t });
      } else {
        const createdRefundIds = createdRefunds.map((r) => r.id);
        if (creditPart1Cents > 0) {
          await CustomerCreditService.recordCreditRefund({
            account: lockedCreditAccount,
            sale,
            creditRefundCents: creditPart1Cents,
            organizationId,
            shopId,
            refundIdempotencyKey: cleanIdempotencyKey || null,
            refundIds: createdRefundIds,
            creditNoteNumber,
            reason: itemsWithNetPrice[0]?.reasonNotes || itemsWithNetPrice[0]?.reason || 'Customer Return',
            isCancellation: false,
            actor: req.user,
            transaction: t
          });
        }
        if (creditPart2Cents > 0) {
          await executeRealPaymentDraws({
            draws: creditReversalPlan.draws,
            sale,
            shopId,
            processedBy,
            refundedBy,
            managerApprovalId: verifiedManagerId || managerApprovalId || null,
            creditNoteNumber,
            refundIds: createdRefundIds,
            isCancellation: false,
            transaction: t
          });
        }
      }

      // d. Determine if all items in the sale are fully refunded
      const updatedRefundedMap = new Map(previouslyRefundedMap);
      itemsToRefund.forEach(item => {
        const qty = updatedRefundedMap.get(item.productId) || 0;
        updatedRefundedMap.set(item.productId, qty + item.quantity);
      });

      let allFullyRefunded = true;
      for (const saleItem of saleItemsMap.values()) {
        const totalRefunded = updatedRefundedMap.get(saleItem.productId) || 0;
        if (totalRefunded < saleItem.quantity) {
          allFullyRefunded = false;
          break;
        }
      }

      const saleStatus = allFullyRefunded ? 'refunded' : 'partial_refund';

      // Update Sales.saleStatus, credit receivable fields, cumulative metadata.refundedTax, and refundIdempotency
      const previousRefundedTax = parseFloat(sale.metadata?.refundedTax || 0);
      const newTotalRefundedTax = round2(previousRefundedTax + totalRefundTax);
      const updatedMetadata = {
        ...(sale.metadata || {}),
        refundedTax: newTotalRefundedTax
      };
      if (cleanIdempotencyKey) {
        updatedMetadata.refundIdempotency = {
          ...(sale.metadata?.refundIdempotency || {}),
          [cleanIdempotencyKey]: {
            fingerprint: refundFingerprint,
            refundIds: createdRefunds.map(r => r.id),
            saleStatus,
            totalRefundAmount: effectiveTotalRefundAmount,
            totalTaxRefunded: totalRefundTax,
            processedAt: new Date().toISOString()
          }
        };
      }

      if (!isCreditBacked) {
        await sale.update({
          saleStatus,
          metadata: updatedMetadata
        }, { transaction: t });
      } else {
        const nextAmountDueCents = creditConsistency.saleAmountDueCents - creditPart1Cents;
        const nextAmountPaidCents = creditReversalPlan.saleAmountPaidCents - creditPart2Cents;
        const nextPaymentStatus = nextAmountDueCents === 0
          ? 'completed'
          : (nextAmountPaidCents > 0 ? 'partially_paid' : 'unpaid');

        await sale.update({
          saleStatus,
          amountDue: centsToCurrency(nextAmountDueCents),
          amountPaid: centsToCurrency(nextAmountPaidCents),
          paymentStatus: nextPaymentStatus,
          metadata: updatedMetadata
        }, { transaction: t });
      }

      // e. Decrement customer totalPurchases and loyaltyPoints if sale was for a registered customer
      if (sale.customerId) {
        const pointsToDeduct = Math.floor(effectiveTotalRefundAmount);
        const customerWhere = organizationId
          ? { id: sale.customerId, [Op.or]: [{ organizationId }, { shopId }] }
          : { id: sale.customerId };
        const customerRecord = await Customer.findOne({
          where: customerWhere,
          lock: t.LOCK.UPDATE,
          transaction: t
        });
        if (customerRecord) {
          const newTotalPurchases = isCreditBacked
            ? centsToCurrency(Math.max(0, Math.round(parseFloat(customerRecord.totalPurchases || 0) * 100) - creditTotalRefundCents))
            : Math.max(0, parseFloat(customerRecord.totalPurchases || 0) - effectiveTotalRefundAmount);
          const newLoyaltyPoints = Math.max(0, (customerRecord.loyaltyPoints || 0) - pointsToDeduct);
          await customerRecord.update({
            totalPurchases: newTotalPurchases,
            loyaltyPoints: newLoyaltyPoints
          }, { transaction: t });
        }
      }

      // f. Log activity
      await logActivity({
        shopId,
        performedBy: req.user.id,
        performedByType: req.user.isEmployee ? 'employee' : 'user',
        action: 'refund',
        entity: 'sale',
        entityId: parseInt(saleId, 10),
        details: `Processed ${allFullyRefunded ? 'full' : 'partial'} refund for sale ${sale.invoiceNumber} (Total: ${effectiveTotalRefundAmount} KSh)`
      }, t);

      let creditBreakdownSummary = null;
      let creditNoteRefundMethod = legacyRefundMethod;
      if (isCreditBacked) {
        const byRealMethod = new Map();
        for (const draw of creditReversalPlan.draws) {
          const key = draw.methodInfo.rawMethod;
          const prev = byRealMethod.get(key) || {
            method: draw.methodInfo.rawMethod,
            refundMethod: draw.methodInfo.refundEnumMethod,
            amountCents: 0,
            manualPayoutRequired: draw.methodInfo.manualPayoutRequired
          };
          prev.amountCents += draw.drawCents;
          byRealMethod.set(key, prev);
        }
        const realPaymentBreakdowns = [...byRealMethod.values()].map((entry) => ({
          method: entry.method,
          refundMethod: entry.refundMethod,
          amountCents: entry.amountCents,
          amount: centsToCurrency(entry.amountCents),
          manualPayoutRequired: entry.manualPayoutRequired
        }));
        const totalManualPayoutCents = realPaymentBreakdowns
          .filter((b) => b.manualPayoutRequired)
          .reduce((sum, b) => sum + b.amountCents, 0);

        if (creditPart2Cents === 0) {
          creditNoteRefundMethod = 'credit';
        } else {
          let domReal = realPaymentBreakdowns[0];
          for (const b of realPaymentBreakdowns) {
            if (b.amountCents > domReal.amountCents) domReal = b;
          }
          creditNoteRefundMethod = domReal.refundMethod;
        }

        creditBreakdownSummary = {
          totalRefundAmountCents: creditTotalRefundCents,
          totalRefundAmount: effectiveTotalRefundAmount,
          creditReducedCents: creditPart1Cents,
          creditReduced: centsToCurrency(creditPart1Cents),
          returnedToCustomerCents: creditPart2Cents,
          returnedToCustomer: centsToCurrency(creditPart2Cents),
          realPaymentBreakdowns,
          manualPayoutRequired: totalManualPayoutCents > 0,
          manualPayoutAmountCents: totalManualPayoutCents,
          manualPayoutAmount: centsToCurrency(totalManualPayoutCents)
        };
      }

      let creditNoteRecord = null;
      if (CreditNote) {
        creditNoteRecord = await CreditNote.create({
          creditNoteNumber,
          shopId,
          saleId: parseInt(saleId, 10),
          totalRefundAmount: effectiveTotalRefundAmount,
          totalTaxRefunded: totalRefundTax,
          refundMethod: creditNoteRefundMethod,
          reason: itemsWithNetPrice[0]?.reasonNotes || itemsWithNetPrice[0]?.reason || 'Customer Return',
          processedBy,
          refundedBy,
          status: 'processed',
          issuedAt: new Date(),
          metadata: {
            itemsCount: itemsWithNetPrice.length,
            ...(creditBreakdownSummary ? {
              isCreditSaleRefund: true,
              breakdown: creditBreakdownSummary,
              creditReducedCents: creditBreakdownSummary.creditReducedCents,
              creditReduced: creditBreakdownSummary.creditReduced,
              returnedToCustomerCents: creditBreakdownSummary.returnedToCustomerCents,
              returnedToCustomer: creditBreakdownSummary.returnedToCustomer,
              manualPayoutRequired: creditBreakdownSummary.manualPayoutRequired,
              manualPayoutAmountCents: creditBreakdownSummary.manualPayoutAmountCents,
              manualPayoutAmount: creditBreakdownSummary.manualPayoutAmount
            } : {}),
            ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {})
          }
        }, { transaction: t });

        if (creditNoteRecord && createdRefunds.length > 0) {
          for (const rf of createdRefunds) {
            rf.creditNoteId = creditNoteRecord.id;
            await rf.save({ transaction: t });
          }
        }
      }

      const responsePayload = {
        creditNoteNumber,
        creditNoteId: creditNoteRecord?.id || null,
        refunds: createdRefunds,
        saleStatus,
        totalRefundAmount: effectiveTotalRefundAmount,
        totalTaxRefunded: totalRefundTax,
        taxRefunded: totalRefundTax,
        ...(creditBreakdownSummary ? {
          creditReduced: creditBreakdownSummary.creditReduced,
          returnedToCustomer: creditBreakdownSummary.returnedToCustomer,
          manualPayoutRequired: creditBreakdownSummary.manualPayoutRequired,
          manualPayoutAmount: creditBreakdownSummary.manualPayoutAmount,
          breakdown: creditBreakdownSummary
        } : {})
      };

      if (cleanIdempotencyKey) {
        await RefundIdempotency.create({
          shopId,
          saleId: parseInt(saleId, 10),
          idempotencyKey: cleanIdempotencyKey,
          requestFingerprint: refundFingerprint,
          refundIds: createdRefunds.map(r => r.id),
          responsePayload,
          saleStatus,
          totalRefundAmount: effectiveTotalRefundAmount,
          totalTaxRefunded: totalRefundTax
        }, { transaction: t });
      }

      await t.commit();
      invalidateAnalyticsCache(shopId);
      await invalidateShopProductCache(shopId);
      await invalidateShopInsightsCache(organizationId || req.user?.organizationId, shopId);

      res.json(responsePayload);
    } catch (error) {
      if (!t.finished) {
        await t.rollback();
      }

      // Handle race condition: concurrent request with the same idempotencyKey
      if (cleanIdempotencyKey && isRefundIdempotencyUniqueError(error)) {
        try {
          const winningRecord = await RefundIdempotency.findOne({
            where: { shopId, idempotencyKey: cleanIdempotencyKey }
          });

          if (winningRecord) {
            if (Number(winningRecord.saleId) !== parseInt(saleId, 10)) {
              return res.status(409).json({
                error: 'Idempotency key has already been used for a different sale',
                code: 'IDEMPOTENCY_KEY_REUSED'
              });
            }

            if (winningRecord.requestFingerprint && winningRecord.requestFingerprint !== refundFingerprint) {
              return res.status(409).json({
                error: 'Idempotency key has already been used with a different refund payload',
                code: 'IDEMPOTENCY_KEY_REUSED'
              });
            }

            let duplicateRefunds = [];
            if (Array.isArray(winningRecord.refundIds) && winningRecord.refundIds.length > 0) {
              duplicateRefunds = await SaleRefund.findAll({
                where: { id: winningRecord.refundIds, saleId: parseInt(saleId, 10), shopId }
              });
            }

            const cachedPayload = winningRecord.responsePayload || {};

            return res.status(200).json({
              ...cachedPayload,
              refunds: duplicateRefunds.length > 0 ? duplicateRefunds : (cachedPayload.refunds || []),
              saleStatus: winningRecord.saleStatus || cachedPayload.saleStatus || 'refunded',
              totalRefundAmount: parseFloat(winningRecord.totalRefundAmount || cachedPayload.totalRefundAmount || 0),
              totalTaxRefunded: parseFloat(winningRecord.totalTaxRefunded || cachedPayload.totalTaxRefunded || 0),
              taxRefunded: parseFloat(winningRecord.totalTaxRefunded || cachedPayload.totalTaxRefunded || 0),
              isDuplicate: true
            });
          }
        } catch (recoveryErr) {
          console.error('Error recovering winning refund idempotency:', recoveryErr);
        }
      }

      throw error;
    }
  } catch (error) {
    console.error('Error processing refund:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      error: statusCode >= 500 ? 'Failed to process refund' : (error.message || 'Failed to process refund'),
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {})
    });
  }
};

exports.getSaleRefunds = async (req, res) => {
  const { saleId } = req.params;
  const shopId = req.shopId || req.user.shopId;

  try {
    const refunds = await SaleRefund.findAll({
      where: { saleId, shopId },
      include: [
        {
          model: Product,
          as: 'product',
          attributes: ['id', 'name', 'sku']
        }
      ],
      order: [['createdAt', 'DESC']]
    });

    // We also need the refunding employee's or user's name.
    const userIds = [];
    const employeeIds = [];

    refunds.forEach(r => {
      const refBy = r.refundedBy;
      if (refBy) {
        if (/^[0-9]+$/.test(refBy)) {
          userIds.push(parseInt(refBy, 10));
        } else {
          employeeIds.push(refBy);
        }
      }
    });

    const [users, employees] = await Promise.all([
      User.findAll({
        where: { id: userIds, shopId },
        attributes: ['id', 'name']
      }),
      Employee.findAll({
        where: { id: employeeIds, shopId },
        attributes: ['id', 'firstName', 'lastName']
      })
    ]);

    const userMap = new Map(users.map(u => [String(u.id), u.name]));
    const employeeMap = new Map(employees.map(e => [String(e.id), `${e.firstName} ${e.lastName}`.trim()]));

    const formattedRefunds = refunds.map(r => {
      let performerName = 'Unknown';
      const refBy = r.refundedBy;
      if (refBy) {
        if (userMap.has(refBy)) {
          performerName = userMap.get(refBy);
        } else if (employeeMap.has(refBy)) {
          performerName = employeeMap.get(refBy);
        }
      }

      return {
        id: r.id,
        saleId: r.saleId,
        productId: r.productId,
        quantity: r.quantity,
        amount: parseFloat(r.amount || 0),
        refundAmount: parseFloat(r.refundAmount || 0),
        reason: r.reason,
        refundMethod: r.refundMethod,
        creditNoteNumber: r.creditNoteNumber || null,
        creditPortion: r.metadata?.creditPortion !== undefined
          ? Number(r.metadata.creditPortion)
          : (r.refundMethod === 'credit' ? parseFloat(r.amount || 0) : 0),
        realPortion: r.metadata?.realPortion !== undefined
          ? Number(r.metadata.realPortion)
          : (r.refundMethod === 'credit' ? 0 : parseFloat(r.amount || 0)),
        method: r.metadata?.method || r.refundMethod,
        manualPayoutRequired: Boolean(r.metadata?.manualPayoutRequired),
        metadata: r.metadata || {},
        refundedBy: r.refundedBy,
        refunderName: performerName,
        refundedAt: r.refundedAt || r.createdAt,
        product: r.product
      };
    });

    res.json(formattedRefunds);
  } catch (error) {
    console.error('Error fetching sale refunds:', error);
    res.status(500).json({ error: 'Failed to fetch refunds' });
  }
};

function escapeLikePattern(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

exports.getAllReturns = async (req, res) => {
  const shopId = req.shopId || req.user.shopId;

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;

    const where = { shopId };

    // Method filter: whitelist against SaleRefund.refundMethod enum values
    const VALID_REFUND_METHODS = ['cash', 'card', 'mobile_money', 'store_credit', 'credit'];
    if (typeof req.query.method === 'string') {
      const normalizedMethod = req.query.method.trim().toLowerCase();
      if (VALID_REFUND_METHODS.includes(normalizedMethod)) {
        where.refundMethod = normalizedMethod;
      }
    }

    // Search filter: case-insensitive substring on Sale.invoiceNumber, Sale.customerName,
    // Product.name, SaleRefund.reason, SaleRefund.reasonCode.
    // If term matches /^(ret-?)?\d+$/i, also match SaleRefund.id equal to parseInt of digits.
    if (typeof req.query.search === 'string') {
      const rawSearch = req.query.search.trim().slice(0, 100);
      if (rawSearch) {
        const escaped = escapeLikePattern(rawSearch);
        const likeTerm = `%${escaped}%`;

        const orConditions = [
          { '$sale.invoiceNumber$': { [Op.like]: likeTerm } },
          { '$sale.customerName$': { [Op.like]: likeTerm } },
          { '$product.name$': { [Op.like]: likeTerm } },
          { reason: { [Op.like]: likeTerm } },
          { reasonCode: { [Op.like]: likeTerm } }
        ];

        const idMatch = rawSearch.match(/^(?:ret-?)?(\d+)$/i);
        if (idMatch) {
          const parsedId = parseInt(idMatch[1], 10);
          if (Number.isFinite(parsedId)) {
            orConditions.push({ id: parsedId });
          }
        }

        where[Op.or] = orConditions;
      }
    }

    const { count, rows: refunds } = await SaleRefund.findAndCountAll({
      where,
      include: [
        {
          model: Product,
          as: 'product',
          attributes: ['id', 'name', 'sku', 'price']
        },
        {
          model: Sale,
          as: 'sale',
          attributes: ['id', 'invoiceNumber', 'customerName', 'total', 'paymentMethod', 'createdAt']
        }
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit,
      offset
    });

    const userIds = [];
    const employeeIds = [];

    refunds.forEach(r => {
      const refBy = r.refundedBy;
      if (refBy) {
        if (/^[0-9]+$/.test(refBy)) {
          userIds.push(parseInt(refBy, 10));
        } else {
          employeeIds.push(refBy);
        }
      }
    });

    const [users, employees] = await Promise.all([
      User.findAll({
        where: { id: userIds, shopId },
        attributes: ['id', 'name']
      }),
      Employee.findAll({
        where: { id: employeeIds, shopId },
        attributes: ['id', 'firstName', 'lastName']
      })
    ]);

    const userMap = new Map(users.map(u => [String(u.id), u.name]));
    const employeeMap = new Map(employees.map(e => [String(e.id), `${e.firstName} ${e.lastName}`.trim()]));

    const formattedRefunds = refunds.map(r => {
      let performerName = 'System Admin';
      const refBy = r.refundedBy;
      if (refBy) {
        if (userMap.has(refBy)) {
          performerName = userMap.get(refBy);
        } else if (employeeMap.has(refBy)) {
          performerName = employeeMap.get(refBy);
        }
      }

      return {
        id: r.id,
        saleId: r.saleId,
        productId: r.productId,
        quantity: r.quantity,
        amount: parseFloat(r.amount || 0),
        refundAmount: parseFloat(r.refundAmount || 0),
        disposition: r.disposition ?? null,
        reason: r.reason || 'Customer Return',
        reasonCode: r.reasonCode ?? null,
        reasonNotes: r.reasonNotes ?? null,
        managerApprovalId: r.managerApprovalId ?? null,
        refundMethod: r.refundMethod || 'cash',
        creditNoteNumber: r.creditNoteNumber || null,
        creditPortion: r.metadata?.creditPortion !== undefined
          ? Number(r.metadata.creditPortion)
          : (r.refundMethod === 'credit' ? parseFloat(r.amount || 0) : 0),
        realPortion: r.metadata?.realPortion !== undefined
          ? Number(r.metadata.realPortion)
          : (r.refundMethod === 'credit' ? 0 : parseFloat(r.amount || 0)),
        method: r.metadata?.method || r.refundMethod || 'cash',
        manualPayoutRequired: Boolean(r.metadata?.manualPayoutRequired),
        metadata: r.metadata || {},
        refundedBy: r.refundedBy,
        refunderName: performerName,
        refundedAt: r.refundedAt || r.createdAt,
        product: r.product,
        sale: r.sale
      };
    });

    const totalPages = Math.ceil(count / limit) || 1;
    res.set('X-Total-Count', String(count));
    res.set('X-Page', String(page));
    res.set('X-Limit', String(limit));
    res.set('X-Total-Pages', String(totalPages));

    if (req.query.format === 'paginated') {
      return res.json({
        data: formattedRefunds,
        pagination: {
          total: count,
          page,
          limit,
          totalPages
        }
      });
    }

    res.json(formattedRefunds);
  } catch (error) {
    console.error('Error fetching all returns:', error);
    res.status(500).json({ error: 'Failed to fetch sales returns' });
  }
};

exports.getReturnsSummary = async (req, res) => {
  const shopId = req.shopId || req.user?.shopId;

  try {
    const summary = await SaleRefund.findOne({
      where: {
        shopId,
        status: 'processed'
      },
      attributes: [
        [sequelize.fn('COUNT', sequelize.col('*')), 'totalCount'],
        [sequelize.fn('SUM', sequelize.col('amount')), 'totalAmount'],
        [sequelize.fn('SUM', sequelize.col('quantity')), 'totalItems'],
        [sequelize.literal('COUNT(DISTINCT saleId)'), 'uniqueSales']
      ],
      raw: true
    });

    res.json({
      totalCount: parseInt(summary?.totalCount || 0, 10) || 0,
      totalAmount: parseFloat(summary?.totalAmount || 0) || 0,
      totalItems: parseInt(summary?.totalItems || 0, 10) || 0,
      uniqueSales: parseInt(summary?.uniqueSales || 0, 10) || 0
    });
  } catch (error) {
    console.error('Error fetching returns summary:', error);
    res.status(500).json({ error: 'Failed to fetch returns summary' });
  }
};

exports.getCreditNote = async (req, res) => {
  const { saleId } = req.params;
  const shopId = req.shopId || req.user.shopId;
  const { creditNoteNumber } = req.query;

  try {
    const sale = await Sale.findOne({
      where: { id: saleId, shopId },
      include: [
        { model: Customer },
        { model: User, attributes: ['id', 'name', 'email'] }
      ]
    });

    if (!sale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const refundWhere = { saleId, shopId, status: 'processed' };
    if (creditNoteNumber) {
      refundWhere.creditNoteNumber = creditNoteNumber;
    }

    const refunds = await SaleRefund.findAll({
      where: refundWhere,
      include: [
        { model: Product, as: 'product', attributes: ['id', 'name', 'sku', 'barcode'] }
      ],
      order: [['createdAt', 'DESC']]
    });

    if (refunds.length === 0) {
      return res.status(404).json({ error: 'No processed refunds found for this sale' });
    }

    const activeCreditNoteNumber = refunds[0]?.creditNoteNumber || `CN-${sale.invoiceNumber || sale.id}`;
    const activeRefunds = refunds[0]?.creditNoteNumber
      ? refunds.filter(r => r.creditNoteNumber === refunds[0].creditNoteNumber)
      : refunds;

    const settings = await SystemSettings.findOne({ where: { shopId } });
    const totalRefundCents = activeRefunds.reduce(
      (sum, r) => sum + amountToCents(r.amount || 0, 'Credit note line amount'),
      0
    );
    const totalCreditReducedCents = activeRefunds.reduce((sum, r) => {
      if (Number.isSafeInteger(r.metadata?.creditPortionCents)) {
        return sum + r.metadata.creditPortionCents;
      }
      if (r.metadata?.creditPortion !== undefined) {
        return sum + amountToCents(r.metadata.creditPortion, 'Credit portion');
      }
      return sum + (r.refundMethod === 'credit' ? amountToCents(r.amount || 0, 'Credit refund amount') : 0);
    }, 0);
    const totalReturnedToCustomerCents = Math.max(0, totalRefundCents - totalCreditReducedCents);
    const totalManualPayoutCents = activeRefunds.reduce((sum, r) => {
      if (!r.metadata?.manualPayoutRequired) return sum;
      if (Number.isSafeInteger(r.metadata?.manualPayoutAmountCents)) {
        return sum + r.metadata.manualPayoutAmountCents;
      }
      if (r.metadata?.manualPayoutAmount !== undefined) {
        return sum + amountToCents(r.metadata.manualPayoutAmount, 'Manual payout amount');
      }
      return sum + (Number.isSafeInteger(r.metadata?.realPortionCents)
        ? r.metadata.realPortionCents
        : amountToCents(r.amount || 0, 'Refund amount'));
    }, 0);

    const cnRecord = CreditNote
      ? await CreditNote.findOne({ where: { shopId, creditNoteNumber: activeCreditNoteNumber } })
      : null;

    const resolvedNoteMethod = (totalCreditReducedCents > 0 && totalReturnedToCustomerCents === 0)
      ? 'credit'
      : (cnRecord?.refundMethod ||
          activeRefunds.find((r) => r.refundMethod !== 'credit')?.refundMethod ||
          activeRefunds[0]?.refundMethod ||
          sale.paymentMethod);

    const creditNote = {
      creditNoteNumber: activeCreditNoteNumber,
      originalInvoiceNumber: sale.invoiceNumber,
      saleId: sale.id,
      issuedAt: activeRefunds[0]?.refundedAt || activeRefunds[0]?.createdAt || new Date(),
      customer: sale.Customer ? {
        name: sale.Customer.name,
        email: sale.Customer.email,
        phone: sale.Customer.phone
      } : { name: sale.customerName || 'Walk-in Customer' },
      items: activeRefunds.map(r => {
        const lineCents = amountToCents(r.amount || 0, 'Line amount');
        const lineCreditCents = Number.isSafeInteger(r.metadata?.creditPortionCents)
          ? r.metadata.creditPortionCents
          : (r.refundMethod === 'credit' ? lineCents : 0);
        const lineRealCents = Number.isSafeInteger(r.metadata?.realPortionCents)
          ? r.metadata.realPortionCents
          : Math.max(0, lineCents - lineCreditCents);
        return {
          refundId: r.id,
          productId: r.productId,
          productName: r.product?.name || 'Unknown Product',
          sku: r.product?.sku || 'N/A',
          quantity: r.quantity,
          amount: centsToCurrency(lineCents),
          refundMethod: r.refundMethod,
          method: r.metadata?.method || r.refundMethod,
          creditPortion: centsToCurrency(lineCreditCents),
          realPortion: centsToCurrency(lineRealCents),
          manualPayoutRequired: Boolean(r.metadata?.manualPayoutRequired),
          taxAmount: parseFloat(r.metadata?.taxAmount || 0),
          taxCategory: r.metadata?.taxCategory || 'standard',
          disposition: r.disposition || 'restock',
          reasonCode: r.reasonCode || 'OTHER',
          reasonNotes: r.reasonNotes || r.reason || ''
        };
      }),
      totalRefundAmount: centsToCurrency(totalRefundCents),
      totalTaxRefunded: parseFloat(activeRefunds.reduce((sum, r) => sum + parseFloat(r.metadata?.taxAmount || 0), 0).toFixed(2)),
      paymentMethod: resolvedNoteMethod,
      refundMethod: resolvedNoteMethod,
      creditReduced: centsToCurrency(totalCreditReducedCents),
      returnedToCustomer: centsToCurrency(totalReturnedToCustomerCents),
      manualPayoutRequired: totalManualPayoutCents > 0,
      manualPayoutAmount: centsToCurrency(totalManualPayoutCents),
      breakdown: cnRecord?.metadata?.breakdown || {
        totalRefundAmountCents: totalRefundCents,
        totalRefundAmount: centsToCurrency(totalRefundCents),
        creditReducedCents: totalCreditReducedCents,
        creditReduced: centsToCurrency(totalCreditReducedCents),
        returnedToCustomerCents: totalReturnedToCustomerCents,
        returnedToCustomer: centsToCurrency(totalReturnedToCustomerCents),
        manualPayoutRequired: totalManualPayoutCents > 0,
        manualPayoutAmountCents: totalManualPayoutCents,
        manualPayoutAmount: centsToCurrency(totalManualPayoutCents)
      },
      shop: {
        systemName: settings?.systemName || 'Zabi One',
        contactEmail: settings?.contactEmail,
        contactPhone: settings?.contactPhone,
        receiptHeader: settings?.receiptHeader,
        receiptFooter: settings?.receiptFooter
      }
    };

    res.json(creditNote);
  } catch (error) {
    console.error('Error fetching credit note:', error);
    res.status(500).json({ error: 'Failed to generate credit note' });
  }
};

/**
 * GET /api/sales/returns/eligible-sales
 * Returns completed sales in current shop eligible for returns.
 * Accessible to cashiers with process_refunds or managers with manage_sales.
 */
exports.getEligibleSalesForReturn = async (req, res) => {
  const shopId = req.shopId || req.user.shopId;
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

  try {
    const where = {
      shopId,
      status: { [Op.notIn]: ['cancelled'] },
      saleStatus: { [Op.notIn]: ['cancelled'] }
    };

    if (search) {
      const escaped = escapeLikePattern(search);
      const likeTerm = `%${escaped}%`;
      const orConditions = [
        { invoiceNumber: { [Op.like]: likeTerm } },
        { customerName: { [Op.like]: likeTerm } }
      ];
      if (/^\d+$/.test(search)) {
        orConditions.push({ id: parseInt(search, 10) });
      }
      where[Op.or] = orConditions;
    }

    const { count, rows } = await Sale.findAndCountAll({
      where,
      attributes: ['id', 'invoiceNumber', 'total', 'paymentMethod', 'status', 'saleStatus', 'customerName', 'createdAt'],
      include: [
        {
          model: Customer,
          required: false,
          attributes: ['id', 'name', 'phone', 'email']
        },
        {
          model: Employee,
          required: false,
          attributes: ['id', 'firstName', 'lastName'],
          as: 'Employee'
        }
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit
    });

    res.json({
      sales: rows,
      total: count
    });
  } catch (error) {
    console.error('Error fetching eligible sales for return:', error);
    res.status(500).json({ error: 'Failed to fetch sales for returns' });
  }
};

/**
 * GET /api/sales/returns/sale/:id
 * Fetches specific sale line items and past refunds for return processing.
 * Branch-scoped; accessible with process_refunds or manage_sales.
 */
exports.getSaleForReturn = async (req, res) => {
  const shopId = req.shopId || req.user.shopId;
  const target = req.params.id;

  try {
    const where = { shopId };
    if (/^\d+$/.test(target)) {
      where.id = parseInt(target, 10);
    } else {
      where.invoiceNumber = target;
    }

    const sale = await Sale.findOne({
      where,
      attributes: {
        exclude: ['UserId', 'CustomerId']
      },
      include: [
        {
          model: SaleItem,
          include: [{
            model: Product,
            attributes: ['id', 'name', 'sku', 'price', 'barcode', 'nonReturnable']
          }]
        },
        {
          model: Customer,
          attributes: ['id', 'name', 'email', 'phone']
        },
        {
          model: Employee,
          attributes: ['id', 'firstName', 'lastName', 'email'],
          as: 'Employee'
        }
      ]
    });

    if (!sale) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const pastRefunds = await SaleRefund.findAll({
      where: {
        saleId: sale.id,
        shopId,
        status: 'processed'
      },
      attributes: ['id', 'productId', 'quantity', 'amount', 'refundMethod', 'disposition', 'reasonCode', 'metadata', 'createdAt']
    });

    const saleJson = sale.toJSON();
    saleJson.pastRefunds = pastRefunds;

    res.json(saleJson);
  } catch (error) {
    console.error('Error fetching sale for return:', error);
    res.status(500).json({ error: 'Failed to fetch sale details' });
  }
};



