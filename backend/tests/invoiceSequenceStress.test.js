jest.setTimeout(120000);

const sequelize = require('../src/config/database');
const { Shop, Organization, InvoiceSequence, Sale } = require('../src/models');
const { generateNextInvoiceNumber } = require('../src/utils/invoiceSequence');

describe('Invoice Sequence Concurrency Stress Test', () => {
  let org;
  let shop;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Stress Org ' + Date.now(),
      slug: 'stress-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Stress Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });
  });

  afterAll(async () => {
    try {
      if (shop) {
        await InvoiceSequence.destroy({ where: { shopId: shop.id } });
        await Shop.destroy({ where: { id: shop.id } });
      }
      if (org) await Organization.destroy({ where: { id: org.id } });
    } catch (e) {
      console.warn('Cleanup warning:', e.message);
    }

    try {
      const redisClient = require('../src/config/redis');
      if (redisClient && redisClient.status !== 'end') {
        await redisClient.quit();
      }
    } catch (e) {}

    try {
      await sequelize.close();
    } catch (e) {}
  });

  it('runs 10 concurrent generateNextInvoiceNumber calls on a fresh shop, repeated 20 times', async () => {
    let totalCalls = 0;
    let totalSuccesses = 0;
    let totalFailures = 0;
    let deadlockCount = 0; // errno 1213
    let duplicateEntryCount = 0; // errno 1062
    const allInvoices = new Set();
    const failureDetails = [];

    const date = new Date();

    for (let iter = 1; iter <= 20; iter++) {
      const callPromises = Array.from({ length: 10 }, (_, idx) => {
        return (async () => {
          totalCalls++;
          try {
            const invoiceNum = await sequelize.transaction(async (t) => {
              return await generateNextInvoiceNumber({
                shopId: shop.id,
                transaction: t,
                date
              });
            });
            totalSuccesses++;
            allInvoices.add(invoiceNum);
            return { success: true, invoiceNum };
          } catch (err) {
            totalFailures++;
            const errno = err.original?.errno || err.parent?.errno || err.errno;
            const code = err.original?.code || err.parent?.code || err.code;
            if (errno === 1213 || code === 'ER_LOCK_DEADLOCK') {
              deadlockCount++;
            }
            if (errno === 1062 || code === 'ER_DUP_ENTRY') {
              duplicateEntryCount++;
            }
            failureDetails.push({
              iter,
              idx,
              name: err.name,
              message: err.message,
              code,
              errno,
              sqlMessage: err.original?.sqlMessage || err.parent?.sqlMessage
            });
            return { success: false, error: err };
          }
        })();
      });

      const batchResults = await Promise.all(callPromises);
      const batchSuccesses = batchResults.filter(r => r.success);
      expect(batchSuccesses.length).toBe(10);
    }

    // Verify overall counts across 20 iterations * 10 calls = 200 calls
    expect(totalCalls).toBe(200);
    expect(totalSuccesses).toBe(200);
    expect(totalFailures).toBe(0);
    expect(deadlockCount).toBe(0);
    expect(duplicateEntryCount).toBe(0);
    expect(allInvoices.size).toBe(200);

    // Verify final sequence in database matches 200
    const dateStr = date.toISOString().slice(0, 10).replace(/-/g, '');
    const finalSeq = await InvoiceSequence.findOne({
      where: { shopId: shop.id, date: dateStr }
    });
    expect(finalSeq).not.toBeNull();
    expect(finalSeq.currentSequence).toBe(200);
  });
});
