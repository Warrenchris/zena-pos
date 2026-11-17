const request = require('supertest');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  Shop,
  Product,
  Purchase,
  PurchaseItem,
  PurchaseOrder,
  PurchaseOrderItem,
  StockMovement,
  Expense,
  ActivityLog,
  Supplier,
  User,
  Inventory
} = require('../src/models');
const { buildReferenceNo, generateUniqueReference } = require('../src/utils/referenceNumbers');

if (process.env.JWT_PUBLIC_KEY) {
  process.env.JWT_PUBLIC_KEY = process.env.JWT_PUBLIC_KEY.replace(/\\\r?\n/g, '\n').replace(/\\n/g, '\n');
}

function tokenFor(user) {
  const jwt = require('jsonwebtoken');
  const fs = require('fs');
  const path = require('path');

  const privateKey = process.env.JWT_PRIVATE_KEY
    ? process.env.JWT_PRIVATE_KEY.replace(/\\\r?\n/g, '\n').replace(/\\n/g, '\n')
    : (fs.existsSync(path.join(__dirname, '../jwt_private_key.pem'))
      ? fs.readFileSync(path.join(__dirname, '../jwt_private_key.pem'), 'utf8')
      : '');

  return 'Bearer ' + jwt.sign(
    user,
    privateKey,
    { algorithm: 'RS256', expiresIn: '1h' }
  );
}

describe('Purchases & Purchase Orders Production Remediation Tests', () => {
  let shop1, shop2;
  let prodShop1, prodShop2;
  const adminTokenShop1 = tokenFor({ id: 101, role: 'admin', shopId: 1 });
  const adminTokenShop2 = tokenFor({ id: 102, role: 'admin', shopId: 2 });
  const cashierTokenShop1 = tokenFor({ id: 103, role: 'cashier', shopId: 1 });
  const noShopToken = tokenFor({ id: 999, role: 'admin' }); // Missing shopId

  beforeAll(async () => {
    await sequelize.authenticate();

    // Ensure Shop 1 and Shop 2 exist
    [shop1] = await Shop.findOrCreate({
      where: { id: 1 },
      defaults: { name: 'Main POS Test Shop', organizationId: 1, active: true }
    });

    [shop2] = await Shop.findOrCreate({
      where: { id: 2 },
      defaults: { name: 'Second POS Test Shop', organizationId: 2, active: true }
    });

    // Ensure test users exist for foreign key relations
    await User.findOrCreate({
      where: { id: 101 },
      defaults: {
        name: 'Admin User 1',
        email: 'admin1@test.com',
        password: 'Password123!',
        role: 'admin',
        shopId: 1
      }
    });

    await User.findOrCreate({
      where: { id: 102 },
      defaults: {
        name: 'Admin User 2',
        email: 'admin2@test.com',
        password: 'Password123!',
        role: 'admin',
        shopId: 2
      }
    });

    await User.findOrCreate({
      where: { id: 103 },
      defaults: {
        name: 'Cashier User 1',
        email: 'cashier1@test.com',
        password: 'Password123!',
        role: 'cashier',
        shopId: 1
      }
    });

    await User.findOrCreate({
      where: { id: 999 },
      defaults: {
        name: 'No Shop Admin',
        email: 'admin999@test.com',
        password: 'Password123!',
        role: 'admin',
        shopId: 1,
        active: true
      }
    });

    // Create test products
    [prodShop1] = await Product.findOrCreate({
      where: { sku: 'TEST-PROD-SHOP1' },
      defaults: {
        name: 'Test Milk 500ml',
        price: 60.00,
        cost: 40.00,
        active: true,
        shopId: 1,
        organizationId: 1
      }
    });
    prodShop1.cost = 40.00;
    await prodShop1.save();

    [prodShop2] = await Product.findOrCreate({
      where: { sku: 'TEST-PROD-SHOP2' },
      defaults: {
        name: 'Test Bread 400g',
        price: 70.00,
        cost: 50.00,
        active: true,
        shopId: 2,
        organizationId: 2
      }
    });

    const [invShop1] = await Inventory.findOrCreate({
      where: { productId: prodShop1.id, shopId: 1 },
      defaults: {
        productId: prodShop1.id,
        shopId: 1,
        stockQuantity: 100,
        reorderPoint: 10
      }
    });
    invShop1.stockQuantity = 100;
    await invShop1.save();

    const [invShop2] = await Inventory.findOrCreate({
      where: { productId: prodShop2.id, shopId: 2 },
      defaults: {
        productId: prodShop2.id,
        shopId: 2,
        stockQuantity: 50,
        reorderPoint: 5
      }
    });
    invShop2.stockQuantity = 50;
    await invShop2.save();
  });

  test('BATCH B — reference numbers use the supplied year and preserve digit lengths', () => {
    expect(buildReferenceNo('PUR', new Date(2026, 11, 31), () => 0.5)).toMatch(/^PUR-2026-\d{7}$/);
    expect(buildReferenceNo('PUR', new Date(2027, 0, 2), () => 0.5)).toMatch(/^PUR-2027-\d{7}$/);
    expect(buildReferenceNo('PO', new Date(2027, 0, 2), () => 0.5)).toMatch(/^PO-2027-\d{7}$/);
  });

  test('BATCH B — generated reference collisions retry and stop after the attempt limit', async () => {
    const candidates = [];
    let randomValue = 0;
    const reference = await generateUniqueReference({
      prefix: 'PUR',
      now: () => new Date(2026, 0, 1),
      rng: () => {
        randomValue += 0.1;
        return randomValue;
      },
      exists: async candidate => {
        candidates.push(candidate);
        return candidates.length < 3;
      }
    });

    expect(candidates).toHaveLength(3);
    expect(new Set(candidates).size).toBe(3);
    expect(reference).toBe(candidates[2]);

    let attempts = 0;
    await expect(generateUniqueReference({
      prefix: 'PO',
      maxAttempts: 4,
      now: () => new Date(2027, 0, 2),
      rng: () => 0.5,
      exists: async () => {
        attempts += 1;
        return true;
      }
    })).rejects.toThrow('Unable to generate a unique PO reference after 4 attempts');
    expect(attempts).toBe(4);
  });

  test('BATCH B — generated purchase and PO numbers use the current year', async () => {
    const currentYear = new Date().getFullYear();
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH B Generated Purchase Supplier',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        items: [{ productId: prodShop1.id, quantity: 1, unitCost: 10 }]
      });
    expect(purchase.status).toBe(201);
    expect(purchase.body.referenceNo).toMatch(new RegExp(`^PUR-${currentYear}-\\d{7}$`));

    const purchaseOrder = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH B Generated PO Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 1, unitCost: 10 }]
      });
    expect(purchaseOrder.status).toBe(201);
    expect(purchaseOrder.body.poNumber).toMatch(new RegExp(`^PO-${currentYear}-\\d{7}$`));
  });

  test('BATCH B — purchase creation hides internal error details from 500 responses', async () => {
    const createSpy = jest.spyOn(Purchase, 'create').mockRejectedValueOnce(new Error('SQL secret detail'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await request(app)
        .post('/api/purchases')
        .set('Authorization', adminTokenShop1)
        .send({
          supplierName: 'BATCH B Generic Error Supplier',
          status: 'PENDING',
          paymentStatus: 'UNPAID',
          items: [{ productId: prodShop1.id, quantity: 1, unitCost: 10 }]
        });
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to create purchase' });
      expect(JSON.stringify(response.body)).not.toContain('SQL secret detail');
    } finally {
      createSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------
  // TEST GROUP 1: TENANT ISOLATION & SHOP CONTEXT
  // -------------------------------------------------------------
  test('TEST 1.1 — Cross-shop purchase access is denied (Shop 2 cannot read Shop 1 purchase)', async () => {
    // Create purchase in Shop 1
    const createRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Shop 1 Vendor',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        items: [{ productId: prodShop1.id, quantity: 10, unitCost: 40.00 }]
      });

    expect(createRes.status).toBe(201);
    const purchaseId = createRes.body.id;

    // Attempt to read with Shop 2 token -> expect 404 Not Found (tenant scoped)
    const readRes = await request(app)
      .get(`/api/purchases/${purchaseId}`)
      .set('Authorization', adminTokenShop2);

    expect(readRes.status).toBe(404);
  });

  test('TEST 1.2 — Token without shop context is rejected with 403 Forbidden', async () => {
    const res = await request(app)
      .get('/api/purchases')
      .set('Authorization', noShopToken);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Shop context required/i);
  });

  // -------------------------------------------------------------
  // TEST GROUP 2: ROLE-BASED ACCESS CONTROL (RBAC)
  // -------------------------------------------------------------
  test('TEST 2.1 — Cashier cannot create or delete purchases (Expect 403 Access Denied)', async () => {
    const postRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', cashierTokenShop1)
      .send({
        supplierName: 'Unauthorized Vendor',
        items: [{ productId: prodShop1.id, quantity: 5, unitCost: 40 }]
      });

    expect(postRes.status).toBe(403);

    const delRes = await request(app)
      .delete('/api/purchases/1')
      .set('Authorization', cashierTokenShop1);

    expect(delRes.status).toBe(403);
  });

  // -------------------------------------------------------------
  // TEST GROUP 3: INVENTORY RECEIVING & WEIGHTED AVERAGE COST
  // -------------------------------------------------------------
  test('TEST 3.1 — Recording purchase with status RECEIVED increments stock, logs StockMovement, and recalculates cost', async () => {
    const initialInv = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    const initialStock = parseFloat(initialInv.stockQuantity); // 100
    const initialCost = parseFloat(prodShop1.cost); // 40.00
    const newQty = 50;
    const newUnitCost = 50.00;

    const res = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Nairobi Dairy Wholesalers',
        status: 'RECEIVED',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        items: [{ productId: prodShop1.id, quantity: newQty, unitCost: newUnitCost }]
      });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('RECEIVED');
    expect(Number(res.body.totalAmount)).toBe(2500.00);

    // Verify stock incremented
    await prodShop1.reload();
    const updatedInv = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    expect(parseFloat(updatedInv.stockQuantity)).toBe(initialStock + newQty); // 150

    // Verify weighted average cost: (100 * 40 + 50 * 50) / 150 = 6500 / 150 = 43.33
    const expectedAvgCost = Math.round((((initialStock * initialCost) + (newQty * newUnitCost)) / (initialStock + newQty)) * 100) / 100;
    expect(Number(prodShop1.cost)).toBe(expectedAvgCost);

    // Verify StockMovement entry
    const movement = await StockMovement.findOne({
      where: { reference: res.body.referenceNo, shopId: 1 },
      order: [['createdAt', 'DESC']]
    });
    expect(movement).not.toBeNull();
    expect(movement.type).toBe('PURCHASE_RECEIPT');
    expect(Number(movement.quantity)).toBe(newQty);
  });

  // -------------------------------------------------------------
  // TEST GROUP 4: PURCHASE CANCELLATION & STOCK REVERSAL
  // -------------------------------------------------------------
  test('TEST 4.1 — Cancelling a received purchase atomically reverses inventory stock and logs reversal', async () => {
    // 1. Create a received purchase
    const createRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Reversal Vendor Ltd',
        status: 'RECEIVED',
        paymentStatus: 'PAID',
        items: [{ productId: prodShop1.id, quantity: 20, unitCost: 40.00 }]
      });

    expect(createRes.status).toBe(201);
    const purchaseId = createRes.body.id;
    const refNo = createRes.body.referenceNo;

    const invAfterReceipt = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    const stockAfterReceipt = parseFloat(invAfterReceipt.stockQuantity);

    // 2. Cancel the purchase
    const cancelRes = await request(app)
      .patch(`/api/purchases/${purchaseId}/cancel`)
      .set('Authorization', adminTokenShop1);

    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.purchase.status).toBe('CANCELLED');

    // 3. Verify stock reversed
    const invAfterCancel = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    expect(parseFloat(invAfterCancel.stockQuantity)).toBe(stockAfterReceipt - 20);

    // 4. Verify reversal StockMovement entry
    const revMovement = await StockMovement.findOne({
      where: { reference: refNo, type: 'PURCHASE_REVERSAL', shopId: 1 }
    });
    expect(revMovement).not.toBeNull();
    expect(Number(revMovement.quantity)).toBe(-20);
  });

  // -------------------------------------------------------------
  // TEST GROUP 5: RECEIVING PENDING PURCHASES
  // -------------------------------------------------------------
  test('TEST 5.1 — Pending purchase can be received via PATCH /:id/receive', async () => {
    const createRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Pending Goods Supplier',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        items: [{ productId: prodShop1.id, quantity: 15, unitCost: 40.00 }]
      });

    expect(createRes.status).toBe(201);
    const purchaseId = createRes.body.id;

    const invBefore = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    const stockBefore = parseFloat(invBefore.stockQuantity);

    // Receive pending goods
    const recRes = await request(app)
      .patch(`/api/purchases/${purchaseId}/receive`)
      .set('Authorization', adminTokenShop1);

    expect(recRes.status).toBe(200);
    expect(recRes.body.status).toBe('RECEIVED');

    const invAfter = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    expect(parseFloat(invAfter.stockQuantity)).toBe(stockBefore + 15);
  });

  // -------------------------------------------------------------
  // TEST GROUP 6: FINANCIAL INTEGRATION (EXPENSES & PAYMENTS)
  // -------------------------------------------------------------
  test('TEST 6.1 — Paid purchase creates Expense in financial ledger; partial payment updates outstanding', async () => {
    // 1. Create partial purchase
    const createRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Financial Test Wholesaler',
        status: 'PENDING',
        paymentStatus: 'PARTIAL',
        paidAmount: 200.00,
        paymentMethod: 'M-PESA',
        items: [{ productId: prodShop1.id, quantity: 10, unitCost: 50.00 }] // Total = 500.00
      });

    expect(createRes.status).toBe(201);
    const pId = createRes.body.id;
    const ref = createRes.body.referenceNo;
    expect(Number(createRes.body.totalAmount)).toBe(500.00);
    expect(Number(createRes.body.paidAmount)).toBe(200.00);

    // Verify Expense created for initial 200.00
    const exp1 = await Expense.findOne({ where: { reference: ref, shopId: 1 } });
    expect(exp1).not.toBeNull();
    expect(exp1.category).toBe('inventory');
    expect(Number(exp1.amount)).toBe(200.00);

    // 2. Pay remaining 300.00
    const payRes = await request(app)
      .post(`/api/purchases/${pId}/payments`)
      .set('Authorization', adminTokenShop1)
      .send({ amount: 300.00, paymentMethod: 'CASH' });

    expect(payRes.status).toBe(200);
    expect(payRes.body.paymentStatus).toBe('PAID');
    expect(Number(payRes.body.paidAmount)).toBe(500.00);

    // 3. Overpayment should be rejected
    const overpayRes = await request(app)
      .post(`/api/purchases/${pId}/payments`)
      .set('Authorization', adminTokenShop1)
      .send({ amount: 50.00, paymentMethod: 'CASH' });

    expect(overpayRes.status).toBe(400);
  });

  // -------------------------------------------------------------
  // TEST GROUP 7: PURCHASE ORDERS — LIFECYCLE & PARTIAL RECEIVING
  // -------------------------------------------------------------
  test('TEST 7.1 — PO Partial Receiving (Receive 40 of 100, then 60) updates stock correctly and prevents over-receiving', async () => {
    const invStart = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    const stockStart = parseFloat(invStart.stockQuantity);

    // 1. Create PO for 100 units
    const poRes = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Bulk Dairy Farm Co',
        items: [{ productId: prodShop1.id, quantityOrdered: 100, unitCost: 40.00 }]
      });

    expect(poRes.status).toBe(201);
    const poId = poRes.body.id;
    expect(poRes.body.status).toBe('ORDERED');

    // 2. Receive 40 units
    const rec40Res = await request(app)
      .patch(`/api/purchase-orders/${poId}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 40 }]
      });

    expect(rec40Res.status).toBe(200);
    expect(rec40Res.body.status).toBe('PARTIALLY_RECEIVED');

    const invAfter40 = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    expect(parseFloat(invAfter40.stockQuantity)).toBe(stockStart + 40);

    // 3. Attempt to over-receive 70 units (Remaining is only 60) -> Expect HTTP 400
    const overRecRes = await request(app)
      .patch(`/api/purchase-orders/${poId}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 70 }]
      });

    expect(overRecRes.status).toBe(400);
    expect(overRecRes.body.error).toMatch(/Maximum remaining/i);

    // 4. Receive remaining 60 units -> Status should become RECEIVED
    const rec60Res = await request(app)
      .patch(`/api/purchase-orders/${poId}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 60 }]
      });

    expect(rec60Res.status).toBe(200);
    expect(rec60Res.body.status).toBe('RECEIVED');

    const invAfter60 = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    expect(parseFloat(invAfter60.stockQuantity)).toBe(stockStart + 100);

    // 5. Attempt to receive again on fully RECEIVED PO -> Expect HTTP 400
    const extraRecRes = await request(app)
      .patch(`/api/purchase-orders/${poId}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 10 }]
      });

    expect(extraRecRes.status).toBe(400);
    expect(extraRecRes.body.error).toMatch(/already been fully received/i);
  });

  // -------------------------------------------------------------
  // TEST GROUP 8: VALIDATION & ERROR HANDLING
  // -------------------------------------------------------------
  test('TEST 8.1 — Invalid quantities and non-existent products are strictly rejected', async () => {
    // Negative quantity
    const negQtyRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Validation Supplier',
        items: [{ productId: prodShop1.id, quantity: -5, unitCost: 10 }]
      });
    expect(negQtyRes.status).toBe(400);

    // Missing supplier name
    const noSuppRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: '   ',
        items: [{ productId: prodShop1.id, quantity: 5, unitCost: 10 }]
      });
    expect(noSuppRes.status).toBe(400);

    // Unknown product ID
    const unknownProdRes = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Validation Supplier',
        items: [{ productId: 999999, quantity: 5, unitCost: 10 }]
      });
    expect(unknownProdRes.status).toBe(404);
  });

  test('BATCH A — Purchase status and payment input are validated without fallback values', async () => {
    const basePayload = {
      supplierName: 'Batch A Validation Supplier',
      status: 'PENDING',
      items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
    };

    const invalidStatus = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({ ...basePayload, status: 'CANCELLED' });
    expect(invalidStatus.status).toBe(400);

    const zeroPartial = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({ ...basePayload, paymentStatus: 'PARTIAL', paidAmount: 0, paymentMethod: 'CASH' });
    expect(zeroPartial.status).toBe(400);

    const fullPartial = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({ ...basePayload, paymentStatus: 'PARTIAL', paidAmount: 30, paymentMethod: 'CASH' });
    expect(fullPartial.status).toBe(400);

    const emptyMethod = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({ ...basePayload, paymentStatus: 'UNPAID', paymentMethod: '   ' });
    expect(emptyMethod.status).toBe(400);

    const longMethod = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({ ...basePayload, paymentStatus: 'UNPAID', paymentMethod: 'x'.repeat(51) });
    expect(longMethod.status).toBe(400);

    const unpaid = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        ...basePayload,
        paymentStatus: 'UNPAID',
        paymentMethod: 'CASH',
        paidAmount: 20
      });
    expect(unpaid.status).toBe(201);
    expect(unpaid.body.paymentStatus).toBe('UNPAID');
    expect(Number(unpaid.body.paidAmount)).toBe(0);
    expect(await Expense.count({ where: { reference: unpaid.body.referenceNo, shopId: 1 } })).toBe(0);
  });

  test('BATCH A — PO receipt defaults unpaid, records supplied payments, and rolls linked batches back', async () => {
    const unpaidPo = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Unpaid PO Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 4, unitCost: 10 }]
      });
    expect(unpaidPo.status).toBe(201);

    const unpaidReceive = await request(app)
      .patch(`/api/purchase-orders/${unpaidPo.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({ receivedItems: [{ productId: prodShop1.id, quantityToReceive: 2 }] });
    expect(unpaidReceive.status).toBe(200);

    let generatedPurchase = await Purchase.findOne({
      where: { purchaseOrderId: unpaidPo.body.id, shopId: 1 }
    });
    expect(generatedPurchase).not.toBeNull();
    expect(generatedPurchase.paymentStatus).toBe('UNPAID');
    expect(Number(generatedPurchase.paidAmount)).toBe(0);
    expect(await Expense.count({ where: { reference: generatedPurchase.referenceNo, shopId: 1 } })).toBe(0);

    const unpaidCancel = await request(app)
      .patch(`/api/purchases/${generatedPurchase.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(unpaidCancel.status).toBe(200);
    expect(await Expense.count({ where: { reference: generatedPurchase.referenceNo, shopId: 1 } })).toBe(0);

    let poAfterCancel = await PurchaseOrder.findByPk(unpaidPo.body.id);
    let poItemsAfterCancel = await PurchaseOrderItem.findAll({
      where: { purchaseOrderId: unpaidPo.body.id }
    });
    expect(poAfterCancel.status).toBe('ORDERED');
    expect(Number(poItemsAfterCancel[0].quantityReceived)).toBe(0);
    expect(Number(poAfterCancel.items[0].quantityReceived)).toBe(0);

    const partialPo = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Partial PO Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 5, unitCost: 10 }]
      });
    expect(partialPo.status).toBe(201);

    const invalidPartialReceive = await request(app)
      .patch(`/api/purchase-orders/${partialPo.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 2 }],
        payment: { status: 'PARTIAL', method: 'CASH', paidAmount: 0 }
      });
    expect(invalidPartialReceive.status).toBe(400);

    const partialReceive = await request(app)
      .patch(`/api/purchase-orders/${partialPo.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({
        receivedItems: [{ productId: prodShop1.id, quantityToReceive: 2 }],
        payment: { status: 'PARTIAL', method: 'CASH', paidAmount: 5 }
      });
    expect(partialReceive.status).toBe(200);

    generatedPurchase = await Purchase.findOne({
      where: { purchaseOrderId: partialPo.body.id, shopId: 1 }
    });
    expect(generatedPurchase.paymentStatus).toBe('PARTIAL');
    expect(Number(generatedPurchase.paidAmount)).toBe(5);
    let expenses = await Expense.findAll({
      where: { reference: generatedPurchase.referenceNo, shopId: 1, category: 'inventory' }
    });
    expect(expenses).toHaveLength(1);
    expect(Number(expenses[0].amount)).toBe(5);

    const partialCancel = await request(app)
      .patch(`/api/purchases/${generatedPurchase.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(partialCancel.status).toBe(200);

    poAfterCancel = await PurchaseOrder.findByPk(partialPo.body.id);
    poItemsAfterCancel = await PurchaseOrderItem.findAll({
      where: { purchaseOrderId: partialPo.body.id }
    });
    expect(poAfterCancel.status).toBe('ORDERED');
    expect(Number(poItemsAfterCancel[0].quantityReceived)).toBe(0);
    expect(Number(poAfterCancel.items[0].quantityReceived)).toBe(0);
    expenses = await Expense.findAll({
      where: { reference: generatedPurchase.referenceNo, shopId: 1, category: 'inventory' }
    });
    expect(expenses).toHaveLength(2);
    expect(expenses.reduce((sum, expense) => sum + Number(expense.amount), 0)).toBe(0);

    const paidPo = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Paid PO Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 3, unitCost: 10 }]
      });
    expect(paidPo.status).toBe(201);

    const paidReceive = await request(app)
      .patch(`/api/purchase-orders/${paidPo.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({ payment: { status: 'PAID', method: 'CASH' } });
    expect(paidReceive.status).toBe(200);

    generatedPurchase = await Purchase.findOne({
      where: { purchaseOrderId: paidPo.body.id, shopId: 1 }
    });
    expect(generatedPurchase.paymentStatus).toBe('PAID');
    expect(Number(generatedPurchase.paidAmount)).toBe(30);
    expenses = await Expense.findAll({
      where: { reference: generatedPurchase.referenceNo, shopId: 1, category: 'inventory' }
    });
    expect(expenses).toHaveLength(1);
    expect(Number(expenses[0].amount)).toBe(30);
  });

  test('BATCH A — DRAFT PO receiving is rejected and cancellation uses the locked lifecycle operation', async () => {
    const draftPo = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Draft Supplier',
        status: 'DRAFT',
        items: [{ productId: prodShop1.id, quantityOrdered: 2, unitCost: 10 }]
      });
    expect(draftPo.status).toBe(201);

    const receive = await request(app)
      .patch(`/api/purchase-orders/${draftPo.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({});
    expect(receive.status).toBe(400);
    expect(receive.body.error).toBe('Move this PO to ORDERED before receiving.');

    const receiveByStatus = await request(app)
      .patch(`/api/purchase-orders/${draftPo.body.id}/status`)
      .set('Authorization', adminTokenShop1)
      .send({ status: 'RECEIVED' });
    expect(receiveByStatus.status).toBe(400);
    expect(receiveByStatus.body.error).toBe('Move this PO to ORDERED before receiving.');

    const cancel = await request(app)
      .patch(`/api/purchase-orders/${draftPo.body.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(cancel.status).toBe(200);
    expect(cancel.body.po.status).toBe('CANCELLED');
    expect((await PurchaseOrder.findByPk(draftPo.body.id)).status).toBe('CANCELLED');
  });

  test('BATCH A — Cancellation rejects aggregated stock shortages and reverses the net expense for pending purchases', async () => {
    const inventory = await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } });
    const originalStock = Number(inventory.stockQuantity);
    const shortagePurchase = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Stock Shortage Supplier',
        status: 'RECEIVED',
        paymentStatus: 'UNPAID',
        items: [
          { productId: prodShop1.id, quantity: 4, unitCost: 10 },
          { productId: prodShop1.id, quantity: 3, unitCost: 10 }
        ]
      });
    expect(shortagePurchase.status).toBe(201);

    await inventory.update({ stockQuantity: 6 });
    const movementCountBefore = await StockMovement.count({
      where: { reference: shortagePurchase.body.referenceNo, shopId: 1 }
    });
    const shortageCancel = await request(app)
      .patch(`/api/purchases/${shortagePurchase.body.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(shortageCancel.status).toBe(409);
    expect(shortageCancel.body.error).toContain('needed 7, available 6');
    expect(shortageCancel.body.shortages).toEqual([
      expect.objectContaining({ needed: 7, available: 6 })
    ]);
    expect(Number((await Inventory.findOne({ where: { productId: prodShop1.id, shopId: 1 } })).stockQuantity)).toBe(6);
    expect(await StockMovement.count({
      where: { reference: shortagePurchase.body.referenceNo, shopId: 1 }
    })).toBe(movementCountBefore);
    expect((await Purchase.findByPk(shortagePurchase.body.id)).status).toBe('RECEIVED');
    await inventory.update({ stockQuantity: originalStock + 7 });

    const pendingPaid = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Pending Paid Supplier',
        status: 'PENDING',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        paidAmount: 1,
        items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
      });
    expect(pendingPaid.status).toBe(201);
    expect(Number(pendingPaid.body.paidAmount)).toBe(30);

    await Expense.create({
      description: 'Reversal: Prior payment adjustment',
      amount: -5,
      category: 'inventory',
      paymentMethod: 'cash',
      reference: pendingPaid.body.referenceNo,
      shopId: 1
    });

    const pendingCancel = await request(app)
      .patch(`/api/purchases/${pendingPaid.body.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(pendingCancel.status).toBe(200);

    const expenses = await Expense.findAll({
      where: { reference: pendingPaid.body.referenceNo, shopId: 1, category: 'inventory' }
    });
    expect(expenses).toHaveLength(3);
    const reversal = expenses.find(expense => Number(expense.amount) === -25);
    expect(reversal).toBeDefined();
    expect(reversal.description).toMatch(/^Reversal: /);
    expect(expenses.reduce((sum, expense) => sum + Number(expense.amount), 0)).toBe(0);

    const deleteResponse = await request(app)
      .delete(`/api/purchases/${pendingPaid.body.id}`)
      .set('Authorization', adminTokenShop1);
    expect(deleteResponse.status).toBe(405);
    expect(deleteResponse.body.error).toBe('Use PATCH /api/purchases/:id/cancel');
    expect(await Purchase.findByPk(pendingPaid.body.id)).not.toBeNull();
  });

  test('BATCH A — legacy PAID purchase with no Expense rows cancels without writing any Expense', async () => {
    const inventoryBeforeReceipt = await Inventory.findOne({
      where: { productId: prodShop1.id, shopId: 1 }
    });
    const stockBeforeReceipt = Number(inventoryBeforeReceipt.stockQuantity);

    const poResponse = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'Batch A Legacy Paid PO Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 4, unitCost: 10 }]
      });
    expect(poResponse.status).toBe(201);

    const receiveResponse = await request(app)
      .patch(`/api/purchase-orders/${poResponse.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({ receivedItems: [{ productId: prodShop1.id, quantityToReceive: 4 }] });
    expect(receiveResponse.status).toBe(200);

    const purchase = await Purchase.findOne({
      where: { purchaseOrderId: poResponse.body.id, shopId: 1 }
    });
    expect(purchase).not.toBeNull();
    expect(purchase.paymentStatus).toBe('UNPAID');
    expect(Number(purchase.paidAmount)).toBe(0);

    purchase.paymentStatus = 'PAID';
    purchase.paidAmount = purchase.totalAmount;
    await purchase.save();

    const expensesBeforeCancel = await Expense.count({
      where: { reference: purchase.referenceNo, shopId: 1 }
    });
    expect(expensesBeforeCancel).toBe(0);

    const inventoryBeforeCancel = await Inventory.findOne({
      where: { productId: prodShop1.id, shopId: 1 }
    });
    const stockBeforeCancel = Number(inventoryBeforeCancel.stockQuantity);
    const poItemBeforeCancel = await PurchaseOrderItem.findOne({
      where: { purchaseOrderId: poResponse.body.id, productId: prodShop1.id, shopId: 1 }
    });
    const receivedBeforeCancel = Number(poItemBeforeCancel.quantityReceived);
    expect(stockBeforeCancel).toBe(stockBeforeReceipt + 4);
    expect(receivedBeforeCancel).toBe(4);

    const cancelResponse = await request(app)
      .patch(`/api/purchases/${purchase.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(cancelResponse.status).toBe(200);

    const expensesAfterCancel = await Expense.count({
      where: { reference: purchase.referenceNo, shopId: 1 }
    });
    expect(expensesAfterCancel).toBe(0);

    const poAfterCancel = await PurchaseOrder.findByPk(poResponse.body.id);
    const poItemAfterCancel = await PurchaseOrderItem.findByPk(poItemBeforeCancel.id);
    const inventoryAfterCancel = await Inventory.findOne({
      where: { productId: prodShop1.id, shopId: 1 }
    });
    expect(poAfterCancel.status).toBe('ORDERED');
    expect(Number(poItemAfterCancel.quantityReceived)).toBe(0);
    expect(Number(inventoryAfterCancel.stockQuantity)).toBe(stockBeforeReceipt);
    expect(await StockMovement.count({
      where: {
        reference: purchase.referenceNo,
        type: 'PURCHASE_REVERSAL',
        productId: prodShop1.id,
        shopId: 1
      }
    })).toBe(1);
  });

  test('BATCH A-2 — paid purchase payments do not change P&L operating expenses', async () => {
    await Expense.create({
      description: 'BATCH A-2 test rent',
      amount: 100,
      category: 'rent',
      paymentMethod: 'cash',
      shopId: 1,
      organizationId: 1,
      userId: 101
    });

    const before = await request(app)
      .get('/api/reports/profit-loss')
      .set('Authorization', adminTokenShop1);
    expect(before.status).toBe(200);

    const purchaseResponse = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 P&L Supplier',
        status: 'PENDING',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        paidAmount: 30,
        items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
      });
    expect(purchaseResponse.status).toBe(201);
    expect(await Expense.count({
      where: { reference: purchaseResponse.body.referenceNo, shopId: 1, category: 'inventory' }
    })).toBe(1);

    const after = await request(app)
      .get('/api/reports/profit-loss')
      .set('Authorization', adminTokenShop1);
    expect(after.status).toBe(200);
    expect(after.body.operatingExpenses).toBe(before.body.operatingExpenses);
  });

  test('BATCH A-2 — expense list and statistics exclude inventory by default and include it when requested', async () => {
    const statisticsBefore = await request(app)
      .get('/api/expenses/statistics')
      .set('Authorization', adminTokenShop1);
    expect(statisticsBefore.status).toBe(200);
    const inventoryStatisticsBefore = await request(app)
      .get('/api/expenses/statistics?category=inventory')
      .set('Authorization', adminTokenShop1);
    expect(inventoryStatisticsBefore.status).toBe(200);

    const purchaseResponse = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 Expense Scope Supplier',
        status: 'PENDING',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        paidAmount: 30,
        items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
      });
    expect(purchaseResponse.status).toBe(201);

    const defaultList = await request(app)
      .get('/api/expenses?limit=100')
      .set('Authorization', adminTokenShop1);
    const defaultStatistics = await request(app)
      .get('/api/expenses/statistics')
      .set('Authorization', adminTokenShop1);
    const inventoryList = await request(app)
      .get('/api/expenses?category=inventory&limit=100')
      .set('Authorization', adminTokenShop1);
    const inventoryStatisticsAfter = await request(app)
      .get('/api/expenses/statistics?category=inventory')
      .set('Authorization', adminTokenShop1);
    expect(defaultList.status).toBe(200);
    expect(defaultStatistics.status).toBe(200);
    expect(inventoryList.status).toBe(200);
    expect(inventoryStatisticsAfter.status).toBe(200);

    expect(defaultList.body.expenses.some(expense => expense.reference === purchaseResponse.body.referenceNo)).toBe(false);
    expect(Number(defaultStatistics.body.totalExpenses)).toBe(Number(statisticsBefore.body.totalExpenses));
    expect(inventoryList.body.expenses.some(expense => expense.reference === purchaseResponse.body.referenceNo)).toBe(true);
    expect(Number(inventoryStatisticsAfter.body.totalExpenses) - Number(inventoryStatisticsBefore.body.totalExpenses)).toBe(30);
  });

  test('BATCH A-2 — cancelling a paid purchase nets inventory expenses to zero with an organization-scoped reversal', async () => {
    const purchaseResponse = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 Reversal Supplier',
        status: 'PENDING',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        paidAmount: 30,
        items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
      });
    expect(purchaseResponse.status).toBe(201);

    const cancelResponse = await request(app)
      .patch(`/api/purchases/${purchaseResponse.body.id}/cancel`)
      .set('Authorization', adminTokenShop1);
    expect(cancelResponse.status).toBe(200);

    const expenses = await Expense.findAll({
      where: { reference: purchaseResponse.body.referenceNo, shopId: 1, category: 'inventory' }
    });
    const reversal = expenses.find(expense => Number(expense.amount) < 0);
    expect(expenses.reduce((sum, expense) => sum + Number(expense.amount), 0)).toBe(0);
    expect(reversal).toBeDefined();
    expect(reversal.description).toMatch(/^Reversal: /);
    expect(Number(reversal.organizationId)).toBe(1);
  });

  test('BATCH A-2 — purchase, payment endpoint, and PO receipt expenses use the shop organization', async () => {
    const purchaseResponse = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 Organization Scope Supplier',
        status: 'PENDING',
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        paidAmount: 20,
        items: [{ productId: prodShop1.id, quantity: 2, unitCost: 10 }]
      });
    expect(purchaseResponse.status).toBe(201);

    const unpaidPurchaseResponse = await request(app)
      .post('/api/purchases')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 Payment Endpoint Supplier',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        items: [{ productId: prodShop1.id, quantity: 2, unitCost: 10 }]
      });
    expect(unpaidPurchaseResponse.status).toBe(201);

    const paymentResponse = await request(app)
      .post(`/api/purchases/${unpaidPurchaseResponse.body.id}/payments`)
      .set('Authorization', adminTokenShop1)
      .send({ amount: 10, paymentMethod: 'CASH' });
    expect(paymentResponse.status).toBe(200);

    const poResponse = await request(app)
      .post('/api/purchase-orders')
      .set('Authorization', adminTokenShop1)
      .send({
        supplierName: 'BATCH A-2 PO Organization Scope Supplier',
        items: [{ productId: prodShop1.id, quantityOrdered: 2, unitCost: 10 }]
      });
    expect(poResponse.status).toBe(201);

    const receiveResponse = await request(app)
      .patch(`/api/purchase-orders/${poResponse.body.id}/receive`)
      .set('Authorization', adminTokenShop1)
      .send({ payment: { status: 'PAID', method: 'CASH' } });
    expect(receiveResponse.status).toBe(200);

    const generatedPurchase = await Purchase.findOne({
      where: { purchaseOrderId: poResponse.body.id, shopId: 1 }
    });
    expect(generatedPurchase).not.toBeNull();

    const expenses = await Expense.findAll({
      where: {
        reference: [
          purchaseResponse.body.referenceNo,
          unpaidPurchaseResponse.body.referenceNo,
          generatedPurchase.referenceNo
        ],
        shopId: 1,
        category: 'inventory'
      }
    });
    expect(expenses).toHaveLength(3);
    expect(expenses.every(expense => Number(expense.organizationId) === 1)).toBe(true);
  });

  test('BATCH A-2 — insights monthly costs exclude supplier payment expenses', async () => {
    await Expense.create({
      description: 'BATCH A-2 insights rent',
      amount: 100,
      category: 'rent',
      paymentMethod: 'cash',
      shopId: 1,
      organizationId: 1,
      userId: 101
    });

    const aiClient = require('../src/utils/aiClient');
    const { invalidateShopInsightsCache } = require('../src/services/insightsCacheService');
    const postSpy = jest.spyOn(aiClient, 'post').mockImplementation(async endpoint => (
      endpoint === '/api/insights/analyze'
        ? { data: [] }
        : { data: { alerts: [], anomalies: [] } }
    ));

    const fetchMonthlyCosts = async () => {
      const callStart = postSpy.mock.calls.length;
      await invalidateShopInsightsCache(1, 1);
      const response = await request(app)
        .get('/api/insights')
        .set('Authorization', adminTokenShop1);
      expect(response.status).toBe(200);
      const analyzeCall = postSpy.mock.calls
        .slice(callStart)
        .find(([endpoint]) => endpoint === '/api/insights/analyze');
      expect(analyzeCall).toBeDefined();
      return analyzeCall[1].costs;
    };

    try {
      const costsBefore = await fetchMonthlyCosts();
      expect(Number(costsBefore[costsBefore.length - 1])).toBeGreaterThanOrEqual(100);

      const purchaseResponse = await request(app)
        .post('/api/purchases')
        .set('Authorization', adminTokenShop1)
        .send({
          supplierName: 'BATCH A-2 Insights Supplier',
          status: 'PENDING',
          paymentStatus: 'PAID',
          paymentMethod: 'CASH',
          paidAmount: 30,
          items: [{ productId: prodShop1.id, quantity: 3, unitCost: 10 }]
        });
      expect(purchaseResponse.status).toBe(201);

      const costsAfter = await fetchMonthlyCosts();
      expect(costsAfter).toEqual(costsBefore);
    } finally {
      postSpy.mockRestore();
    }
  });
});
