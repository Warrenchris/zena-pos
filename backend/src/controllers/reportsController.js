const { Op, Sequelize } = require('sequelize');
const sequelize = require('../config/database');
const Sale = require('../models/Sale');
const Expense = require('../models/Expense');
const User = require('../models/User');
const Employee = require('../models/Employee');
const SaleItem = require('../models/SaleItem');
const Product = require('../models/Product');
const Category = require('../models/Category');
const SystemSettings = require('../models/SystemSettings');
const SaleRefund = require('../models/SaleRefund');
const Inventory = require('../models/Inventory');
const {
  NON_CANCELLED_SALE_FILTER,
  NET_SALE_REVENUE_SQL,
  buildNonCancelledSaleSqlCondition
} = require('../constants/saleFilters');
const { operatingExpenseCategoryFilter } = require('../utils/expenseScope');
const { summarizeSalesAndCredit, fetchCreditRepayments, fetchCreditWriteOffs } = require('../utils/salesCashCreditSummary');

const round2 = (num) => Math.round((parseFloat(num || 0) + Number.EPSILON) * 100) / 100;

// GET /api/reports/sales-summary?range=daily|monthly&startDate=&endDate=
exports.getSalesSummary = async (req, res) => {
  try {
    const { range = 'daily', startDate, endDate } = req.query;

    // Validate: reject inverted date range
    if (startDate && endDate) {
      const s = new Date(startDate);
      const e = new Date(endDate);
      if (!isNaN(s) && !isNaN(e) && s > e) {
        return res.status(400).json({
          error: 'startDate must not be after endDate',
          code: 'INVALID_DATE_RANGE'
        });
      }
    }

    const normalizeRange = (s, e) => {
      const start = s ? new Date(s) : null;
      const end = e ? new Date(e) : null;
      // Don't modify hours for hourly range
      if (range !== 'hourly') {
        if (start) start.setHours(0, 0, 0, 0);
        if (end) end.setHours(23, 59, 59, 999);
      }
      return [start, end];
    };
    
    // Check if date range is within 24 hours
    const start = new Date(startDate);
    const end = new Date(endDate || new Date());
    const isWithin24Hours = (end - start) <= 24 * 60 * 60 * 1000;
    const actualRange = isWithin24Hours ? 'hourly' : range;
    const fmt = actualRange === 'monthly' ? '%Y-%m' : 
               actualRange === 'hourly' ? '%H:00' : '%Y-%m-%d';
    
    // First, let's find the date range of existing sales
    const shopId = req.query.shopId ? parseInt(req.query.shopId, 10) : (req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId);
    const salesRange = await Sale.findOne({
      where: { shopId },
      attributes: [
        [sequelize.fn('MIN', sequelize.col('createdAt')), 'minDate'],
        [sequelize.fn('MAX', sequelize.col('createdAt')), 'maxDate']
      ]
    });

    console.log('Sales date range:', {
      min: salesRange?.getDataValue('minDate'),
      max: salesRange?.getDataValue('maxDate')
    });

    const where = { shopId, ...NON_CANCELLED_SALE_FILTER };
    
    // If we have sales, use their date range if no specific dates provided
    if (salesRange?.getDataValue('minDate')) {
      const [s, e] = normalizeRange(startDate || salesRange.getDataValue('minDate'), endDate || salesRange.getDataValue('maxDate'));
      where.createdAt = { [Op.between]: [ s, e ] };
    } else if (startDate || endDate) {
      const [s, e] = normalizeRange(startDate || '1970-01-01', endDate || new Date());
      where.createdAt = { [Op.between]: [ s, e ] };
    }

    // If caller requested hourly granularity for a single day (e.g. "today"),
    // ensure we expand the bounds to cover the full day so hourly aggregation
    // returns all hours for that day instead of an empty/zero-filled set.
    if (actualRange === 'hourly' && startDate) {
      try {
        const s = new Date(startDate);
        const e = new Date(endDate || startDate);
        s.setHours(0, 0, 0, 0);
        e.setHours(23, 59, 59, 999);
        where.createdAt = { [Op.between]: [s, e] };
      } catch (err) {
        // ignore parsing errors and keep previous where
      }
    }

    console.log('getSalesSummary: actualRange=', actualRange, ' where=', JSON.stringify(where));

    // Get total stats first and compute salesTrend separately so we can
    // isolate and log errors for hourly aggregation without failing the whole
    // endpoint. This also makes debugging the 500 for single-day hourly easier.
    const totalStats = await Sale.findOne({
      where,
      attributes: [
        [sequelize.fn('COUNT', sequelize.col('id')), 'totalSales'],
        [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'totalRevenue'],
        [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('customerId'))), 'activeCustomers']
      ]
    });

    const activeCustomers = await Sale.count({ where, distinct: true, col: 'customerId' });

    let salesTrend = [];
    if (actualRange === 'hourly') {
      try {
        const results = await Sale.findAll({
          where,
          attributes: [
            [sequelize.fn('DATE_FORMAT', sequelize.col('createdAt'), fmt), 'hour'],
            [sequelize.fn('COUNT', sequelize.col('id')), 'sales'],
            [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'revenue'],
            [sequelize.fn('SUM', sequelize.col('tax')), 'tax'],
            [sequelize.fn('SUM', sequelize.col('discount')), 'discount'],
          ],
          group: [sequelize.fn('HOUR', sequelize.col('createdAt'))],
          order: [[sequelize.fn('HOUR', sequelize.col('createdAt')), 'ASC']],
          raw: true
        });

        // Fill in missing hours with zero values. Use bounds from where.createdAt if available
        const hourlyData = {};
        let fillStart = start;
        let fillEnd = end;
        try {
          if (where && where.createdAt && Array.isArray(where.createdAt[Op.between])) {
            fillStart = where.createdAt[Op.between][0];
            fillEnd = where.createdAt[Op.between][1];
          }
        } catch (err) {
          // ignore and fallback to original start/end
        }
        const startHour = (fillStart && typeof fillStart.getHours === 'function') ? fillStart.getHours() : 0;
        const endHour = (fillEnd && typeof fillEnd.getHours === 'function') ? fillEnd.getHours() : 23;

        // Initialize all hours with zero values
        for (let h = 0; h <= 23; h++) {
          hourlyData[h] = {
            period: `${h.toString().padStart(2, '0')}:00`,
            sales: 0,
            revenue: 0,
            tax: 0,
            discount: 0
          };
        }

        // Overlay actual values
        results.forEach(row => {
          // row.hour might be '08:00' or '08' depending on dialect; parseInt handles both
          const hour = parseInt(row.hour);
          if (Number.isNaN(hour)) return;
          hourlyData[hour] = {
            period: `${hour.toString().padStart(2, '0')}:00`,
            sales: parseInt(row.sales) || 0,
            revenue: parseFloat(row.revenue) || 0,
            tax: parseFloat(row.tax) || 0,
            discount: parseFloat(row.discount) || 0
          };
        });

        salesTrend = Object.values(hourlyData);
      } catch (err) {
        console.error('hourly aggregation failed:', err?.message || err);
        console.error(err?.stack || err);
        // Fallback: return a 24-hour zero-filled series so frontend still works
        for (let h = 0; h <= 23; h++) {
          salesTrend.push({
            period: `${h.toString().padStart(2, '0')}:00`,
            sales: 0,
            revenue: 0,
            tax: 0,
            discount: 0
          });
        }
      }
    } else {
      // daily/monthly
      salesTrend = await Sale.findAll({
        where,
        attributes: [
          [sequelize.fn('DATE_FORMAT', sequelize.col('createdAt'), fmt), 'period'],
          [sequelize.fn('COUNT', sequelize.col('id')), 'sales'],
          [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'revenue'],
          [sequelize.fn('SUM', sequelize.col('tax')), 'tax'],
          [sequelize.fn('SUM', sequelize.col('discount')), 'discount'],
        ],
        group: [sequelize.fn('DATE_FORMAT', sequelize.col('createdAt'), fmt)],
        order: [[sequelize.fn('DATE_FORMAT', sequelize.col('createdAt'), fmt), 'ASC']],
      });
    }

    // Additional analytics aligned to the same date range
    let paymentRows = []
    let productRows = []
    try {
      paymentRows = await Sale.findAll({
        where,
        attributes: [
          'paymentMethod',
          [sequelize.fn('COUNT', sequelize.col('id')), 'count'],
          [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'total']
        ],
        group: ['paymentMethod'],
      })
    } catch (err) {
      console.warn('Payment breakdown query failed:', err?.message)
      paymentRows = []
    }
    try {
      productRows = await SaleItem.findAll({
        include: [
          { model: Sale, required: true, where, attributes: [] },
          { model: Product, required: true, attributes: ['id','name'] }
        ],
        attributes: [
          ['productId','productId'],
          [sequelize.fn('SUM', sequelize.col('SaleItem.quantity')), 'quantity'],
          [sequelize.literal('SUM(SaleItem.quantity * COALESCE(NULLIF(SaleItem.price, 0), SaleItem.unitPrice, SaleItem.originalPrice, 0))'), 'revenue']
        ],
        group: ['SaleItem.productId','Product.id','Product.name'],
        order: [[sequelize.literal('revenue'), 'DESC']],
        limit: 5
      })
    } catch (err) {
      console.warn('Top products query failed:', err?.message)
      productRows = []
    }

    // Refund stats for KPI metrics
    let refundCount = 0;
    let refundAmount = 0;
    try {
      const refWhere = { shopId, status: 'processed' };
      if (where.createdAt) {
        refWhere.createdAt = where.createdAt;
      }
      const refStats = await SaleRefund.findOne({
        where: refWhere,
        attributes: [
          [sequelize.fn('COUNT', sequelize.col('id')), 'count'],
          [sequelize.fn('SUM', sequelize.col('amount')), 'amount']
        ],
        raw: true
      });
      refundCount = Number(refStats?.count || 0);
      refundAmount = Number(refStats?.amount || 0);
    } catch (refErr) {
      console.warn('Refund stats query failed:', refErr?.message);
    }

    // Top employees/performers
    let topEmployees = [];
    try {
      const perfRows = await Sale.findAll({
        where,
        attributes: [
          [sequelize.literal('COALESCE(CAST(userId AS CHAR), employeeId)'), 'performerId'],
          [sequelize.fn('COUNT', sequelize.col('Sale.id')), 'totalSales'],
          [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'totalRevenue']
        ],
        group: [sequelize.literal('COALESCE(CAST(userId AS CHAR), employeeId)')],
        order: [[sequelize.literal('totalRevenue'), 'DESC']],
        limit: 5,
        raw: true
      });
      const uIds = perfRows.map(r => r.performerId).filter(pid => pid && /^[0-9]+$/.test(pid)).map(Number);
      const eIds = perfRows.map(r => r.performerId).filter(pid => pid && !/^[0-9]+$/.test(pid));
      const [uList, eList] = await Promise.all([
        uIds.length ? User.findAll({ where: { id: uIds }, attributes: ['id', 'name'] }) : [],
        eIds.length ? Employee.findAll({ where: { id: eIds }, attributes: ['id', 'firstName', 'lastName'] }) : []
      ]);
      const uMap = new Map(uList.map(u => [String(u.id), u.name]));
      const eMap = new Map(eList.map(e => [String(e.id), `${e.firstName} ${e.lastName}`.trim()]));
      topEmployees = perfRows.map(r => ({
        performerId: r.performerId,
        name: uMap.get(r.performerId) || eMap.get(r.performerId) || 'Staff',
        sales: Number(r.totalSales || 0),
        revenue: Number(r.totalRevenue || 0)
      }));
    } catch (empErr) {
      console.warn('topEmployees query failed:', empErr?.message);
    }

    // Customer segments: Returning, New, Walk-in (non-cancelled sales in range)
    let customerSegments = [];
    try {
      const nonCancelledPrevSql = buildNonCancelledSaleSqlCondition('prev');
      const hasPriorPurchaseSql = `EXISTS (
        SELECT 1 FROM \`Sales\` AS \`prev\`
        WHERE \`prev\`.\`shopId\` = \`Sale\`.\`shopId\`
          AND \`prev\`.\`customerId\` = \`Sale\`.\`customerId\`
          AND ${nonCancelledPrevSql}
          AND (
            \`prev\`.\`createdAt\` < \`Sale\`.\`createdAt\`
            OR (\`prev\`.\`createdAt\` = \`Sale\`.\`createdAt\` AND \`prev\`.\`id\` < \`Sale\`.\`id\`)
          )
      )`;

      const segRow = await Sale.findOne({
        where,
        attributes: [
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NOT NULL AND ${hasPriorPurchaseSql} THEN 1 ELSE 0 END), 0)`), 'returningCount'],
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NOT NULL AND ${hasPriorPurchaseSql} THEN ${NET_SALE_REVENUE_SQL} ELSE 0 END), 0)`), 'returningRevenue'],
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NOT NULL AND NOT ${hasPriorPurchaseSql} THEN 1 ELSE 0 END), 0)`), 'newCount'],
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NOT NULL AND NOT ${hasPriorPurchaseSql} THEN ${NET_SALE_REVENUE_SQL} ELSE 0 END), 0)`), 'newRevenue'],
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NULL THEN 1 ELSE 0 END), 0)`), 'walkInCount'],
          [sequelize.literal(`COALESCE(SUM(CASE WHEN \`Sale\`.\`customerId\` IS NULL THEN ${NET_SALE_REVENUE_SQL} ELSE 0 END), 0)`), 'walkInRevenue']
        ],
        raw: true
      });

      customerSegments = [
        { segment: 'Returning', value: Number(segRow?.returningCount || 0), revenue: round2(segRow?.returningRevenue || 0) },
        { segment: 'New', value: Number(segRow?.newCount || 0), revenue: round2(segRow?.newRevenue || 0) },
        { segment: 'Walk-in', value: Number(segRow?.walkInCount || 0), revenue: round2(segRow?.walkInRevenue || 0) }
      ]
        .filter((s) => s.value > 0)
        .sort((a, b) => b.value - a.value);
    } catch (segErr) {
      console.warn('customerSegments query failed:', segErr?.message);
    }

    // Format response
    const totRevenue = Number(totalStats?.getDataValue('totalRevenue') || 0);
    const totSales = Number(totalStats?.getDataValue('totalSales') || 0);
    const avgOrderValue = totSales > 0 ? Math.round(((totRevenue / totSales) + Number.EPSILON) * 100) / 100 : 0;
    const refundRate = totSales > 0 ? Math.round(((refundCount / totSales * 100) + Number.EPSILON) * 100) / 100 : 0;

    let zReportSummary = {
      salesIssued: totRevenue,
      creditIssued: 0,
      badDebtWrittenOff: 0,
      cashCollectedFromSales: 0,
      collectedFromSales: 0,
      collectedRevenue: 0,
      collectedSalesByMethod: { cash: 0, mpesa: 0, card: 0, other: 0 },
      creditRepaymentsCollected: { cash: 0, mpesa: 0, other: 0, total: 0 },
      totalCashCollected: 0,
      totalCollected: 0
    };
    try {
      const rangeStart = where.createdAt?.[Op.between]?.[0] || null;
      const rangeEnd = where.createdAt?.[Op.between]?.[1] || null;
      const [summarySales, summaryRepayments, summaryWriteOffs] = await Promise.all([
        Sale.findAll({
          where,
          attributes: ['id', 'total', 'paymentMethod'],
          raw: true
        }),
        fetchCreditRepayments({
          shopId,
          startDate: rangeStart,
          endDate: rangeEnd
        }),
        fetchCreditWriteOffs({
          shopId,
          startDate: rangeStart,
          endDate: rangeEnd
        })
      ]);
      zReportSummary = await summarizeSalesAndCredit({
        sales: summarySales,
        repayments: summaryRepayments,
        writeOffs: summaryWriteOffs
      });
    } catch (zErr) {
      console.warn('Z-report credit/cash separation summary failed:', zErr?.message);
    }

    const response = {
      kpis: {
        totalRevenue: totRevenue,
        totalSales: totSales,
        activeCustomers: activeCustomers || 0,
        topProduct: productRows?.[0]?.Product?.name || '-',
        averageOrderValue: avgOrderValue,
        refundCount,
        refundAmount,
        refundRate,
        salesIssued: zReportSummary.salesIssued,
        creditIssued: zReportSummary.creditIssued,
        badDebtWrittenOff: zReportSummary.badDebtWrittenOff,
        cashCollectedFromSales: zReportSummary.cashCollectedFromSales,
        collectedFromSales: zReportSummary.collectedFromSales,
        collectedRevenue: zReportSummary.collectedRevenue,
        creditRepaymentsCollected: zReportSummary.creditRepaymentsCollected,
        totalCashCollected: zReportSummary.totalCashCollected,
        totalCollected: zReportSummary.totalCollected
      },
      zReport: zReportSummary,
      salesTrend: (salesTrend || []).map(row => {
        const get = (r, k) => (r && typeof r.getDataValue === 'function' ? r.getDataValue(k) : r && r[k]);
        return {
          period: get(row, 'period') || get(row, 'hour') || get(row, 'period'),
          sales: Number(get(row, 'sales') || 0),
          revenue: Number(get(row, 'revenue') || 0),
          tax: Number(get(row, 'tax') || 0),
          discount: Number(get(row, 'discount') || 0)
        };
      }),
      paymentBreakdown: paymentRows.map(r => ({
        method: r.getDataValue('paymentMethod') || 'Cash',
        value: Number(r.getDataValue('count') || 0),
        revenue: Number(r.getDataValue('total') || 0)
      })),
      topEmployees,
      productPerformance: productRows.map(r => ({
        product: r.Product?.name || 'Product',
        sold: Number(r.getDataValue('quantity') || 0),
        revenue: Number(r.getDataValue('revenue') || 0)
      })),
      customerSegments
    };

    console.log('Response:', JSON.stringify(response, null, 2));
    res.json(response);
  } catch (e) {
    // Log detailed error for debugging (temporarily include stack in response)
    console.error('getSalesSummary error:', e?.message || e);
    console.error(e?.stack || e);
    res.status(500).json({ error: 'Failed to compute sales summary', message: e?.message });
  }
};

/**
 * Resolves pre-tax net refund amount, refunded tax amount, and gross refund amount
 * from a SaleRefund record and its optional parent Sale.
 *
 * Priority:
 * 1. Explicit metadata.netAmount / metadata.taxAmount (handling tax-inclusive parent sales).
 * 2. Proportional pre-tax fallback from parent Sale ((total - tax) / total) for legacy refunds without metadata.
 * 3. Gross amount with 0 tax when the parent sale had no tax.
 */
function resolveRefundPreTaxAndTax(ref) {
  const grossAmount = parseFloat(ref.amount ?? ref.refundAmount ?? 0) || 0;
  const meta = ref.metadata || {};
  const hasMetaTax = meta.taxAmount !== undefined && meta.taxAmount !== null;
  const hasMetaNet = meta.netAmount !== undefined && meta.netAmount !== null;
  const parentSale = ref.sale || ref.Sale || null;
  const isParentTaxInclusive = Boolean(parentSale?.metadata?.taxInclusive);

  if (hasMetaTax || hasMetaNet) {
    const taxAmt = hasMetaTax ? (parseFloat(meta.taxAmount) || 0) : 0;
    let netAmt;
    if (hasMetaNet) {
      const rawNet = parseFloat(meta.netAmount) || 0;
      if (isParentTaxInclusive && taxAmt > 0 && Math.abs(rawNet - grossAmount) <= 0.01) {
        netAmt = Math.max(0, round2(grossAmount - taxAmt));
      } else {
        netAmt = rawNet;
      }
    } else {
      netAmt = Math.max(0, round2(grossAmount - taxAmt));
    }
    return {
      netAmount: round2(netAmt),
      taxAmount: round2(taxAmt),
      grossAmount: round2(grossAmount)
    };
  }

  if (parentSale) {
    const saleTax = parseFloat(parentSale.tax || 0) || 0;
    const saleTotal = parseFloat(parentSale.total || 0) || 0;
    if (saleTax > 0 && saleTotal > 0) {
      const preTaxSaleBase = Math.max(0, saleTotal - saleTax);
      const netRatio = preTaxSaleBase / saleTotal;
      const netAmt = round2(grossAmount * netRatio);
      const taxAmt = Math.max(0, round2(grossAmount - netAmt));
      return {
        netAmount: netAmt,
        taxAmount: taxAmt,
        grossAmount: round2(grossAmount)
      };
    }
  }

  return {
    netAmount: round2(grossAmount),
    taxAmount: 0,
    grossAmount: round2(grossAmount)
  };
}

// GET /api/reports/profit-loss?startDate=&endDate=
exports.getProfitAndLoss = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const targetShopId = req.query.shopId ? parseInt(req.query.shopId, 10) : (req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId);

    const where = { shopId: targetShopId, ...NON_CANCELLED_SALE_FILTER };
    const nonCancelledParentWhere = { shopId: targetShopId, ...NON_CANCELLED_SALE_FILTER };
    const expenseWhere = { shopId: targetShopId, ...operatingExpenseCategoryFilter() };
    if (startDate || endDate) {
      const s = startDate ? new Date(startDate) : new Date('1970-01-01');
      const e = endDate ? new Date(endDate) : new Date();
      s.setHours(0,0,0,0);
      e.setHours(23,59,59,999);
      where.createdAt = { [Op.between]: [ s, e ] };
      expenseWhere.createdAt = { [Op.between]: [ s, e ] };
    }

    // Revenue components (exclude tax, subtract discounts)
    const [subtotalSum, discountSum, taxSum] = await Promise.all([
      Sale.sum('subtotal', { where }),
      Sale.sum('discount', { where }),
      Sale.sum('tax', { where }),
    ]);

    // If subtotal is null in some records, reconstruct revenue from items
    let revenuePreDiscount = round2(Number(subtotalSum || 0));
    if (!revenuePreDiscount) {
      const row = await SaleItem.findOne({
        include: [{ model: Sale, required: true, where, attributes: [] }],
        attributes: [
          [sequelize.literal('SUM(SaleItem.quantity * COALESCE(NULLIF(SaleItem.price, 0), SaleItem.unitPrice, SaleItem.originalPrice, 0))'), 'amount']
        ],
        raw: true
      });
      revenuePreDiscount = round2(Number(row?.amount || 0));
    }
    const totalDiscount = round2(Number(discountSum || 0));
    const refundWhere = { shopId: targetShopId, status: 'processed' };
    if (where.createdAt) {
      refundWhere.createdAt = where.createdAt;
    }

    const processedRefundRows = await SaleRefund.findAll({
      where: refundWhere,
      include: [
        {
          model: Sale,
          as: 'sale',
          required: true,
          where: nonCancelledParentWhere,
          attributes: ['id', 'subtotal', 'discount', 'tax', 'total', 'metadata']
        }
      ]
    });

    let preTaxRefundSum = 0;
    let refundedTaxSum = 0;
    let grossRefundSum = 0;
    for (const ref of processedRefundRows) {
      const { netAmount, taxAmount, grossAmount } = resolveRefundPreTaxAndTax(ref);
      preTaxRefundSum += netAmount;
      refundedTaxSum += taxAmount;
      grossRefundSum += grossAmount;
    }

    const totalRefunds = round2(preTaxRefundSum);
    const grossRefunds = round2(grossRefundSum);
    const refundedTax = round2(refundedTaxSum);
    const revenue = round2(Math.max(0, revenuePreDiscount - totalDiscount - totalRefunds));

    // COGS from items (quantity * Product.cost)
    const cogsRow = await SaleItem.findOne({
      include: [
        { model: Sale, required: true, where, attributes: [] },
        { model: Product, required: true, attributes: [] }
      ],
      attributes: [[sequelize.literal('SUM(SaleItem.quantity * COALESCE(Product.cost, 0))'), 'cogs']],
      raw: true
    });
    const grossCogs = round2(Number(cogsRow?.cogs || 0));

    // Subtract cost of restocked returned items from COGS (excluding refunds on cancelled sales)
    const refundCogsRow = await SaleRefund.findOne({
      include: [
        { model: Product, as: 'product', required: true, attributes: [] },
        { model: Sale, as: 'sale', required: true, where: nonCancelledParentWhere, attributes: [] }
      ],
      where: {
        ...refundWhere,
        disposition: 'restock'
      },
      attributes: [[sequelize.literal('SUM(SaleRefund.quantity * COALESCE(product.cost, 0))'), 'returnedCogs']],
      raw: true
    });
    const returnedCogs = round2(Number(refundCogsRow?.returnedCogs || 0));
    const cogs = round2(Math.max(0, grossCogs - returnedCogs));

    // Operating expenses (excluding capitalized wholesale inventory purchases which are expensed via COGS)
    const operatingExpenses = round2(Number(await Expense.sum('amount', { where: expenseWhere }) || 0));

    // Inventory cost valuation from current active stock
    let inventoryValue = 0;
    try {
      const inventoryValRow = await Inventory.findOne({
        where: { shopId: targetShopId },
        include: [{
          model: Product,
          required: true,
          attributes: []
        }],
        attributes: [
          [sequelize.literal('SUM(Inventory.stockQuantity * COALESCE(Product.cost, 0))'), 'totalInventoryCost']
        ],
        raw: true
      });
      inventoryValue = round2(Number(inventoryValRow?.totalInventoryCost || 0));
    } catch (invErr) {
      console.warn('[getProfitAndLoss] Warning calculating inventory valuation:', invErr.message);
    }

    const grossProfit = round2(revenue - cogs);
    const profit = round2(grossProfit - operatingExpenses);

    // Backward-compatible fields
    const grossRevenue = revenuePreDiscount; // pre-discount, pre-tax subtotal
    const grossTax = round2(Number(taxSum || 0));
    const totalTax = round2(Math.max(0, grossTax - refundedTax));
    const netRevenue = revenue; // after discounts and pre-tax refunds, before tax
    const totalExpenses = operatingExpenses;

    res.json({
      // New fields
      revenue,
      cogs,
      grossProfit,
      operatingExpenses,
      profit,
      inventoryValue,
      totalRefunds,
      grossRefunds,
      refundedTax,
      returnedCogs,
      // Legacy fields (kept for UI compatibility)
      grossRevenue,
      grossTax,
      totalTax,
      totalDiscount,
      netRevenue,
      totalExpenses,
    });
  } catch (e) {
    console.error('getProfitAndLoss error:', e);
    res.status(500).json({ error: 'Failed to compute profit & loss' });
  }
};

// GET /api/reports/tax-estimate?startDate=&endDate=&rate=0.16
exports.getTaxEstimate = async (req, res) => {
  try {
    const { startDate, endDate, rate } = req.query;
    const targetShopId = req.query.shopId ? parseInt(req.query.shopId, 10) : (req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId);
    const where = { shopId: targetShopId, ...NON_CANCELLED_SALE_FILTER };
    const nonCancelledParentWhere = { shopId: targetShopId, ...NON_CANCELLED_SALE_FILTER };

    if (startDate || endDate) {
      const s = startDate ? new Date(startDate) : new Date('1970-01-01');
      const e = endDate ? new Date(endDate) : new Date();
      s.setHours(0, 0, 0, 0);
      e.setHours(23, 59, 59, 999);
      where.createdAt = { [Op.between]: [s, e] };
    }

    const shopSettings = await SystemSettings.findOne({ where: { shopId: targetShopId } });
    const defaultTaxRate = rate !== undefined ? parseFloat(rate) : (parseFloat(shopSettings?.taxRate ?? 16.00) / 100);

    // Query sale items with product and category associations to categorize revenue and recorded tax
    const saleItems = await SaleItem.findAll({
      include: [
        {
          model: Sale,
          required: true,
          where,
          attributes: ['id', 'createdAt', 'taxRate', 'metadata']
        },
        {
          model: Product,
          required: false,
          attributes: ['id', 'taxCategory'],
          include: [
            {
              model: Category,
              required: false,
              attributes: ['id', 'taxCategory']
            }
          ]
        }
      ],
      attributes: ['id', 'productId', 'quantity', 'unitPrice', 'price', 'subtotal', 'discount', 'taxRate', 'taxAmount', 'metadata']
    });

    // Query refunds for non-cancelled sales within date range to deduct refunded tax and revenue
    const refundWhere = { shopId: targetShopId, status: 'processed' };
    if (where.createdAt) {
      refundWhere.createdAt = where.createdAt;
    }
    const refunds = await SaleRefund.findAll({
      where: refundWhere,
      include: [
        {
          model: Sale,
          as: 'sale',
          required: true,
          where: nonCancelledParentWhere,
          attributes: ['id', 'subtotal', 'discount', 'tax', 'total', 'taxRate', 'metadata']
        }
      ]
    });

    const breakdown = {
      standard: { taxableAmount: 0, taxAmount: 0, taxRate: 16.00, count: 0 },
      zero_rated: { taxableAmount: 0, taxAmount: 0, taxRate: 0.00, count: 0 },
      exempt: { taxableAmount: 0, taxAmount: 0, taxRate: 0.00, count: 0 }
    };

    let totalRecordedTax = 0;
    let totalTaxableRevenue = 0;

    for (const item of saleItems) {
      const effectiveCategory = item.metadata?.taxCategory ||
        item.Product?.taxCategory ||
        item.Product?.Category?.taxCategory ||
        (parseFloat(item.taxRate || 0) > 0 ? 'standard' : 'exempt');

      const cat = ['standard', 'zero_rated', 'exempt'].includes(effectiveCategory)
        ? effectiveCategory
        : 'standard';

      const lineQuantity = parseInt(item.quantity || 1, 10);
      const unitPrice = parseFloat(item.unitPrice || item.price || 0);
      const gross = lineQuantity * unitPrice;
      const rawSubtotal = parseFloat(item.subtotal !== undefined && item.subtotal !== null ? item.subtotal : gross);
      const lineTax = parseFloat(item.taxAmount || 0);
      const isInclusive = Boolean(item.Sale?.metadata?.taxInclusive);
      const subtotal = isInclusive ? Math.max(0, round2(rawSubtotal - lineTax)) : rawSubtotal;

      breakdown[cat].taxableAmount += subtotal;
      breakdown[cat].taxAmount += lineTax;
      breakdown[cat].count += lineQuantity;

      totalRecordedTax += lineTax;
      totalTaxableRevenue += subtotal;
    }

    // If no SaleItems exist (e.g. legacy sales without item rows), fall back to Sale sums before deducting refunds
    if (saleItems.length === 0) {
      const [saleSubtotalSum, saleTaxSum] = await Promise.all([
        Sale.sum('subtotal', { where }),
        Sale.sum('tax', { where })
      ]);
      const legacyTax = parseFloat(saleTaxSum || 0);
      const legacySubtotal = parseFloat(saleSubtotalSum || 0);
      totalRecordedTax = legacyTax;
      totalTaxableRevenue = legacySubtotal;
      breakdown.standard.taxableAmount = legacySubtotal;
      breakdown.standard.taxAmount = legacyTax;
    }

    // Deduct refunded tax and pre-tax amounts by category
    for (const ref of refunds) {
      const { netAmount: refNet, taxAmount: refTax } = resolveRefundPreTaxAndTax(ref);
      const refCategory = ref.metadata?.taxCategory || (parseFloat(ref.metadata?.taxRate || 0) > 0 || refTax > 0 ? 'standard' : 'exempt');
      const cat = ['standard', 'zero_rated', 'exempt'].includes(refCategory) ? refCategory : 'standard';

      breakdown[cat].taxAmount = Math.max(0, breakdown[cat].taxAmount - refTax);
      breakdown[cat].taxableAmount = Math.max(0, breakdown[cat].taxableAmount - refNet);
      totalRecordedTax = Math.max(0, totalRecordedTax - refTax);
      totalTaxableRevenue = Math.max(0, totalTaxableRevenue - refNet);
    }

    res.json({
      taxableRevenue: round2(totalTaxableRevenue),
      taxRate: defaultTaxRate,
      estimatedTax: round2(totalRecordedTax),
      totalTax: round2(totalRecordedTax),
      categories: {
        standard: {
          taxableAmount: round2(breakdown.standard.taxableAmount),
          taxAmount: round2(breakdown.standard.taxAmount),
          taxRate: 16.00
        },
        zero_rated: {
          taxableAmount: round2(breakdown.zero_rated.taxableAmount),
          taxAmount: 0.00,
          taxRate: 0.00
        },
        exempt: {
          taxableAmount: round2(breakdown.exempt.taxableAmount),
          taxAmount: 0.00,
          taxRate: 0.00
        }
      },
      breakdown: [
        {
          category: 'standard',
          name: 'Standard Rated (16%)',
          taxableAmount: round2(breakdown.standard.taxableAmount),
          taxAmount: round2(breakdown.standard.taxAmount),
          rate: 16.00
        },
        {
          category: 'zero_rated',
          name: 'Zero-Rated (0%)',
          taxableAmount: round2(breakdown.zero_rated.taxableAmount),
          taxAmount: 0.00,
          rate: 0.00
        },
        {
          category: 'exempt',
          name: 'Exempt (0%)',
          taxableAmount: round2(breakdown.exempt.taxableAmount),
          taxAmount: 0.00,
          rate: 0.00
        }
      ]
    });
  } catch (e) {
    console.error('getTaxEstimate error:', e);
    res.status(500).json({ error: 'Failed to estimate tax' });
  }
};

// GET /api/reports/employee-sales?startDate=&endDate=&limit=10
exports.getEmployeeSales = async (req, res) => {
  try {
    const { startDate, endDate, limit = 10 } = req.query;
    const targetShopId = req.query.shopId ? parseInt(req.query.shopId, 10) : (req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId);
    const where = {
      shopId: targetShopId,
      ...NON_CANCELLED_SALE_FILTER
    };
    if (startDate || endDate) {
      const s = startDate ? new Date(startDate) : new Date('1970-01-01');
      const e = endDate ? new Date(endDate) : new Date();
      s.setHours(0,0,0,0);
      e.setHours(23,59,59,999);
      where.createdAt = { [Op.between]: [ s, e ] };
    }

    const rows = await Sale.findAll({
      where,
      attributes: [
        [sequelize.literal('COALESCE(CAST(userId AS CHAR), employeeId)'), 'performerId'],
        [sequelize.fn('COUNT', sequelize.col('Sale.id')), 'totalSales'],
        [sequelize.literal(`SUM(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'totalRevenue'],
        [sequelize.literal(`AVG(total - COALESCE((SELECT SUM(amount) FROM SaleRefunds WHERE SaleRefunds.saleId = Sale.id AND SaleRefunds.status = 'processed'), 0))`), 'averageSaleValue']
      ],
      group: [sequelize.literal('COALESCE(CAST(userId AS CHAR), employeeId)')],
      order: [[sequelize.literal('totalRevenue'), 'DESC']],
      limit: Number(limit),
      raw: true
    });

    const userIds = [];
    const employeeIds = [];
    rows.forEach(r => {
      const pid = r.performerId;
      if (pid) {
        if (/^[0-9]+$/.test(pid)) {
          userIds.push(parseInt(pid, 10));
        } else {
          employeeIds.push(pid);
        }
      }
    });

    const [users, employees] = await Promise.all([
      User.findAll({
        where: { id: userIds, shopId: targetShopId },
        attributes: ['id', 'name', 'email']
      }),
      Employee.findAll({
        where: { id: employeeIds, shopId: targetShopId },
        attributes: ['id', 'firstName', 'lastName', 'email', 'position']
      })
    ]);

    const userMap = new Map(users.map(u => [String(u.id), u]));
    const employeeMap = new Map(employees.map(e => [String(e.id), e]));

    const result = [];
    for (const r of rows) {
      const pid = r.performerId;
      if (!pid) continue;

      let performerName = 'Unknown Performer';
      let performerType = 'user';
      let role = '';

      if (userMap.has(pid)) {
        const u = userMap.get(pid);
        performerName = u.name;
        performerType = 'user';
        role = 'Manager';
      } else if (employeeMap.has(pid)) {
        const e = employeeMap.get(pid);
        performerName = `${e.firstName} ${e.lastName}`.trim();
        performerType = 'employee';
        role = e.position === 'cashier' ? 'Cashier' : e.position === 'manager' ? 'Manager' : e.position;
      }

      result.push({
        performerId: pid,
        performerName,
        performerType,
        role,
        totalSales: Number(r.totalSales || 0),
        totalRevenue: Number(r.totalRevenue || 0),
        averageSaleValue: Number(r.averageSaleValue || 0)
      });
    }

    res.json(result);
  } catch (e) {
    console.error('Failed to compute employee sales:', e);
    res.status(500).json({ error: 'Failed to compute employee sales' });
  }
};


