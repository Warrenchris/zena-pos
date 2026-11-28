'use strict';

const { Op } = require('sequelize');
const SalePayment = require('../models/SalePayment');
const SaleRefund = require('../models/SaleRefund');
const {
  CustomerCreditLedgerEntry,
  CustomerCreditPayment
} = require('../models');

/**
 * Converts a numeric or decimal-string monetary value into exact integer cents.
 * @param {number|string|null|undefined} value
 * @returns {number}
 */
function toCents(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

/**
 * Converts integer cents into a 2-decimal number without floating-point drift.
 * @param {number} cents
 * @returns {number}
 */
function fromCents(cents) {
  return Math.round(Number(cents || 0)) / 100;
}

/**
 * Normalizes a payment method label into reporting buckets:
 * 'cash' | 'mpesa' | 'card' | 'credit' | 'other'.
 * @param {string|null|undefined} rawMethod
 * @returns {string}
 */
function normalizeMethodBucket(rawMethod) {
  const m = String(rawMethod || '').trim().toLowerCase();
  if (!m) return 'cash';
  if (m === 'credit') return 'credit';
  if (m.includes('cash')) return 'cash';
  if (m.includes('card')) return 'card';
  if (m.includes('mpesa') || m.includes('m-pesa') || m.includes('mobile') || m === 'c2b') {
    return 'mpesa';
  }
  return 'other';
}

/**
 * Computes exact sales-issued, credit-issued, real money collected from sales
 * (never double-counting subsequent credit repayments), and credit repayments
 * collected for a set of realized sales and date window.
 *
 * @param {Object} params
 * @param {Array<Object>} params.sales - Array of Sale rows (Sequelize instances or plain objects)
 * @param {Array<Object>} [params.repayments=[]] - Array of CustomerCreditPayment rows (status='completed')
 * @returns {Promise<Object>} Aggregated summary using exact integer-cent math
 */
async function summarizeSalesAndCredit({ sales = [], repayments = [], writeOffs = [] }) {
  const saleList = Array.isArray(sales) ? sales : [];
  const repaymentList = Array.isArray(repayments) ? repayments : [];
  const writeOffList = Array.isArray(writeOffs) ? writeOffs : [];

  const saleIds = saleList
    .map(s => Number(s.id))
    .filter(id => Number.isInteger(id) && id > 0);

  let paymentsBySale = new Map();
  let refundsBySale = new Map();
  let creditLedgerBySale = new Map();

  if (saleIds.length > 0) {
    const [paymentRows, refundRows, creditEntries] = await Promise.all([
      SalePayment.findAll({
        where: {
          saleId: { [Op.in]: saleIds },
          status: 'completed'
        },
        attributes: ['saleId', 'amount', 'paymentMethod', 'metadata', 'paymentReference'],
        raw: true
      }),
      SaleRefund.findAll({
        where: {
          saleId: { [Op.in]: saleIds },
          status: 'processed'
        },
        attributes: ['saleId', 'amount', 'refundMethod', 'metadata'],
        raw: true
      }),
      CustomerCreditLedgerEntry.findAll({
        where: {
          saleId: { [Op.in]: saleIds },
          entryType: 'CREDIT_SALE'
        },
        attributes: ['saleId', 'debitAmount'],
        raw: true
      })
    ]);

    for (const p of paymentRows) {
      const sid = Number(p.saleId);
      if (!paymentsBySale.has(sid)) paymentsBySale.set(sid, []);
      paymentsBySale.get(sid).push(p);
    }

    for (const r of refundRows) {
      const sid = Number(r.saleId);
      if (!refundsBySale.has(sid)) refundsBySale.set(sid, []);
      refundsBySale.get(sid).push(r);
    }

    for (const e of creditEntries) {
      const sid = Number(e.saleId);
      creditLedgerBySale.set(sid, (creditLedgerBySale.get(sid) || 0) + Math.max(0, toCents(e.debitAmount)));
    }
  }

  let salesIssuedCents = 0;
  let creditIssuedCents = 0;
  let collectedFromSalesCents = 0;
  const collectedSalesByMethodCents = {
    cash: 0,
    mpesa: 0,
    card: 0,
    other: 0
  };

  for (const sale of saleList) {
    const sid = Number(sale.id);
    const grossCents = Math.max(0, toCents(sale.total));
    const saleRefunds = refundsBySale.get(sid) || [];
    const salePayments = paymentsBySale.get(sid) || [];

    let totalRefundsCents = 0;
    let creditRefundCents = 0;

    if (saleRefunds.length > 0) {
      for (const r of saleRefunds) {
        const amtCents = Math.max(0, toCents(r.amount));
        totalRefundsCents += amtCents;
        const meta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
        if (meta.creditPortion !== undefined && meta.creditPortion !== null) {
          creditRefundCents += Math.max(0, Math.min(amtCents, toCents(meta.creditPortion)));
        } else if (String(r.refundMethod || '').toLowerCase() === 'credit') {
          creditRefundCents += amtCents;
        }
      }
    } else if (Array.isArray(sale.refunds)) {
      // Fallback when caller preloaded refunds on the sale instance
      for (const r of sale.refunds) {
        const amtCents = Math.max(0, toCents(r.amount));
        totalRefundsCents += amtCents;
        const meta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
        if (meta.creditPortion !== undefined && meta.creditPortion !== null) {
          creditRefundCents += Math.max(0, Math.min(amtCents, toCents(meta.creditPortion)));
        } else if (String(r.refundMethod || '').toLowerCase() === 'credit') {
          creditRefundCents += amtCents;
        }
      }
    }

    const cappedTotalRefundsCents = Math.min(grossCents, totalRefundsCents);
    const cappedCreditRefundCents = Math.min(cappedTotalRefundsCents, creditRefundCents);
    const realRefundCents = Math.max(0, cappedTotalRefundsCents - cappedCreditRefundCents);

    const netSaleIssuedCents = Math.max(0, grossCents - cappedTotalRefundsCents);

    const ledgerCreditCents = creditLedgerBySale.get(sid) || 0;
    const isPureCreditMethod = String(sale.paymentMethod || '').toLowerCase() === 'credit';
    const grossCreditCents = ledgerCreditCents > 0
      ? Math.min(grossCents, ledgerCreditCents)
      : (isPureCreditMethod ? grossCents : 0);

    const netCreditCents = Math.max(0, grossCreditCents - cappedCreditRefundCents);
    const initialRealCents = Math.max(0, grossCents - grossCreditCents);
    const netCollectedSaleCents = Math.max(0, initialRealCents - realRefundCents);

    salesIssuedCents += netSaleIssuedCents;
    creditIssuedCents += netCreditCents;
    collectedFromSalesCents += netCollectedSaleCents;

    if (salePayments.length > 0) {
      // Aggregate signed SalePayment rows (positive at checkout, negative on real-money refunds)
      const perSaleMethod = { cash: 0, mpesa: 0, card: 0, other: 0 };
      let signedTotal = 0;
      for (const p of salePayments) {
        const amtCents = toCents(p.amount);
        const bucket = normalizeMethodBucket(p.paymentMethod);
        if (bucket === 'credit') continue;
        perSaleMethod[bucket] = (perSaleMethod[bucket] || 0) + amtCents;
        signedTotal += amtCents;
      }

      if (signedTotal > 0 && Math.abs(signedTotal - netCollectedSaleCents) <= 1) {
        for (const k of Object.keys(perSaleMethod)) {
          collectedSalesByMethodCents[k] += Math.max(0, perSaleMethod[k]);
        }
      } else if (netCollectedSaleCents > 0) {
        // Fallback if refunds were inserted directly in DB/tests without matching SalePayment rows
        const fallbackBucket = normalizeMethodBucket(sale.paymentMethod);
        const targetBucket = fallbackBucket === 'credit' ? 'other' : fallbackBucket;
        collectedSalesByMethodCents[targetBucket] += netCollectedSaleCents;
      }
    } else if (netCollectedSaleCents > 0) {
      const bucket = normalizeMethodBucket(sale.paymentMethod);
      const targetBucket = bucket === 'credit' ? 'other' : bucket;
      collectedSalesByMethodCents[targetBucket] += netCollectedSaleCents;
    }
  }

  let repaymentsCashCents = 0;
  let repaymentsMpesaCents = 0;
  let repaymentsOtherCents = 0;
  let repaymentsTotalCents = 0;

  for (const repayment of repaymentList) {
    const amtCents = Math.max(0, toCents(repayment.amount));
    repaymentsTotalCents += amtCents;
    const bucket = normalizeMethodBucket(repayment.paymentMethod);
    if (bucket === 'cash') {
      repaymentsCashCents += amtCents;
    } else if (bucket === 'mpesa') {
      repaymentsMpesaCents += amtCents;
    } else {
      repaymentsOtherCents += amtCents;
    }
  }

  const totalCashCollectedCents = collectedSalesByMethodCents.cash + repaymentsCashCents;
  const totalCollectedCents = collectedFromSalesCents + repaymentsTotalCents;

  let badDebtWrittenOffCents = 0;
  for (const wo of writeOffList) {
    badDebtWrittenOffCents += Math.max(0, toCents(wo.creditAmount ?? wo.amount ?? 0));
  }

  return {
    salesIssued: fromCents(salesIssuedCents),
    creditIssued: fromCents(creditIssuedCents),
    badDebtWrittenOff: fromCents(badDebtWrittenOffCents),
    collectedFromSales: fromCents(collectedFromSalesCents),
    cashCollectedFromSales: fromCents(collectedSalesByMethodCents.cash),
    collectedRevenue: fromCents(collectedFromSalesCents),
    collectedSalesByMethod: {
      cash: fromCents(collectedSalesByMethodCents.cash),
      mpesa: fromCents(collectedSalesByMethodCents.mpesa),
      card: fromCents(collectedSalesByMethodCents.card),
      other: fromCents(collectedSalesByMethodCents.other)
    },
    creditRepaymentsCollected: {
      cash: fromCents(repaymentsCashCents),
      mpesa: fromCents(repaymentsMpesaCents),
      other: fromCents(repaymentsOtherCents),
      total: fromCents(repaymentsTotalCents)
    },
    totalCashCollected: fromCents(totalCashCollectedCents),
    totalCollected: fromCents(totalCollectedCents)
  };
}

/**
 * Queries immutable ADJUSTMENT bad-debt write-off ledger rows within [startDate, endDate]
 * for a shop. Shown separately and NEVER counted as collected money.
 */
async function fetchCreditWriteOffs({ shopId, startDate, endDate }) {
  const where = {
    shopId,
    entryType: 'ADJUSTMENT'
  };

  if (startDate && endDate) {
    where.createdAt = { [Op.between]: [startDate, endDate] };
  }

  const rows = await CustomerCreditLedgerEntry.findAll({
    where,
    attributes: ['id', 'creditAmount', 'metadata', 'createdAt'],
    raw: true
  });

  return rows.filter((row) => row.metadata && row.metadata.adjustmentSubtype === 'BAD_DEBT_WRITEOFF');
}

/**
 * Queries completed CustomerCreditPayment rows within [startDate, endDate] for a shop
 * (and optional user/employee actor scope).
 */
async function fetchCreditRepayments({ shopId, startDate, endDate, actorId = null }) {
  const where = {
    shopId,
    status: 'completed'
  };

  if (startDate && endDate) {
    where.paidAt = { [Op.between]: [startDate, endDate] };
  }

  if (actorId !== null && actorId !== undefined && String(actorId).trim() !== '') {
    const rawId = String(actorId).trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId);
    if (isUuid) {
      where.recordedByEmployeeId = rawId;
    } else if (/^\d+$/.test(rawId)) {
      where.recordedByUserId = Number(rawId);
    }
  }

  return CustomerCreditPayment.findAll({
    where,
    attributes: ['id', 'amount', 'paymentMethod', 'paidAt'],
    raw: true
  });
}

module.exports = {
  toCents,
  fromCents,
  normalizeMethodBucket,
  summarizeSalesAndCredit,
  fetchCreditRepayments,
  fetchCreditWriteOffs
};
