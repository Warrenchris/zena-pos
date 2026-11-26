const reportsController = require('../src/controllers/reportsController');
const Sale = require('../src/models/Sale');
const SaleItem = require('../src/models/SaleItem');
const SaleRefund = require('../src/models/SaleRefund');

describe('reportsController.getSalesSummary customerSegments (unit)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeMockRow(values) {
    return {
      getDataValue: (k) => values[k],
      ...values
    };
  }

  function makeRes() {
    return {
      json: jest.fn(),
      status: jest.fn().mockReturnThis()
    };
  }

  test('returns sorted non-zero Returning, New, and Walk-in segments with rounded revenue', async () => {
    jest.spyOn(Sale, 'findOne')
      .mockResolvedValueOnce(makeMockRow({ minDate: '2026-10-01T00:00:00Z', maxDate: '2026-10-10T00:00:00Z' }))
      .mockResolvedValueOnce(makeMockRow({ totalSales: 6, totalRevenue: 1500.5, activeCustomers: 3 }))
      .mockResolvedValueOnce({
        returningCount: '3',
        returningRevenue: '900.125',
        newCount: '2',
        newRevenue: '400.375',
        walkInCount: '1',
        walkInRevenue: '200'
      });

    jest.spyOn(Sale, 'count').mockResolvedValueOnce(3);
    jest.spyOn(Sale, 'findAll')
      .mockResolvedValueOnce([]) // salesTrend
      .mockResolvedValueOnce([]) // paymentRows
      .mockResolvedValueOnce([]); // perfRows
    jest.spyOn(SaleItem, 'findAll').mockResolvedValueOnce([]);
    jest.spyOn(SaleRefund, 'findOne').mockResolvedValueOnce({ count: 0, amount: 0 });

    const req = {
      query: { range: 'daily', startDate: '2026-10-01', endDate: '2026-10-10' },
      shopId: 1,
      user: { id: 1, shopId: 1 }
    };
    const res = makeRes();

    await reportsController.getSalesSummary(req, res);

    expect(res.json).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.customerSegments).toEqual([
      { segment: 'Returning', value: 3, revenue: 900.13 },
      { segment: 'New', value: 2, revenue: 400.38 },
      { segment: 'Walk-in', value: 1, revenue: 200 }
    ]);

    const segQueryOpts = Sale.findOne.mock.calls[2][0];
    expect(segQueryOpts.where.shopId).toBe(1);
    expect(segQueryOpts.where.createdAt).toBeDefined();
    expect(segQueryOpts.raw).toBe(true);
    const attrSql = segQueryOpts.attributes.map(([expr]) => expr?.val || '').join('\n');
    expect(attrSql).toContain('FROM `Sales` AS `prev`');
    expect(attrSql).toContain('`prev`.`shopId` = `Sale`.`shopId`');
    expect(attrSql).toContain('`prev`.`customerId` = `Sale`.`customerId`');
    expect(attrSql).toContain('`Sale`.`customerId` IS NULL');
  });

  test('omits zero-count segments and sorts descending by value', async () => {
    jest.spyOn(Sale, 'findOne')
      .mockResolvedValueOnce(makeMockRow({ minDate: '2026-10-01T00:00:00Z', maxDate: '2026-10-10T00:00:00Z' }))
      .mockResolvedValueOnce(makeMockRow({ totalSales: 5, totalRevenue: 500, activeCustomers: 0 }))
      .mockResolvedValueOnce({
        returningCount: '0',
        returningRevenue: '0',
        newCount: '1',
        newRevenue: '100',
        walkInCount: '4',
        walkInRevenue: '400'
      });

    jest.spyOn(Sale, 'count').mockResolvedValueOnce(1);
    jest.spyOn(Sale, 'findAll')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    jest.spyOn(SaleItem, 'findAll').mockResolvedValueOnce([]);
    jest.spyOn(SaleRefund, 'findOne').mockResolvedValueOnce({ count: 0, amount: 0 });

    const req = {
      query: { range: 'daily', startDate: '2026-10-01', endDate: '2026-10-10' },
      shopId: 1,
      user: { id: 1, shopId: 1 }
    };
    const res = makeRes();

    await reportsController.getSalesSummary(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.customerSegments).toEqual([
      { segment: 'Walk-in', value: 4, revenue: 400 },
      { segment: 'New', value: 1, revenue: 100 }
    ]);
  });

  test('returns empty customerSegments cleanly when segment query fails', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Sale, 'findOne')
      .mockResolvedValueOnce(makeMockRow({ minDate: null, maxDate: null }))
      .mockResolvedValueOnce(makeMockRow({ totalSales: 0, totalRevenue: 0, activeCustomers: 0 }))
      .mockRejectedValueOnce(new Error('DB error'));

    jest.spyOn(Sale, 'count').mockResolvedValueOnce(0);
    jest.spyOn(Sale, 'findAll')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    jest.spyOn(SaleItem, 'findAll').mockResolvedValueOnce([]);
    jest.spyOn(SaleRefund, 'findOne').mockResolvedValueOnce({ count: 0, amount: 0 });

    const req = {
      query: { range: 'daily', startDate: '2026-10-01', endDate: '2026-10-10' },
      shopId: 1,
      user: { id: 1, shopId: 1 }
    };
    const res = makeRes();

    await reportsController.getSalesSummary(req, res);

    expect(res.json).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.customerSegments).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('customerSegments query failed:', 'DB error');
  });
});
