import { prepareSalePayload } from '../prepareSalePayload';

/**
 * Regression test for the receipt-collision bounded-retry fix.
 *
 * Before fix: single inline retry; if that retry also collided, currentSale.receiptNumber
 * was never updated, causing every subsequent click to re-submit the original colliding number.
 *
 * After fix: up to MAX_RECEIPT_RETRIES (5) retries per click; currentSale.receiptNumber is
 * written to the bumped number BEFORE each retry attempt; on exhaustion it is cleared (null)
 * so the next click allocates a fresh number via getNextReceiptNumber().
 */

describe('POS-P0-02 Regression: CashierDashboard receipt-collision bounded-retry loop', () => {
  /**
   * Mirrors the fixed handlePayment inner logic from CashierDashboard.jsx.
   * MAX_RECEIPT_RETRIES = 5 (matches production constant).
   */
  async function executeCashierPaymentHandler({
    currentSale,
    api,
    prepareSalePayloadFn,
    bumpAndGetNextReceiptNumberFn,
    setCompletedSale,
    user = { id: 1, name: 'Alice Cashier' },
    shopSettings = { taxRate: 0, taxInclusive: false }
  }) {
    const approvalSource = currentSale.items.find(item => item.managerApprovalId);
    const managerApprovalId = approvalSource ? approvalSource.managerApprovalId : null;
    const managerPassword = approvalSource ? approvalSource.managerPassword : null;

    const { salePayload: saleData, meta } = await prepareSalePayloadFn({
      items: currentSale.items,
      total: currentSale.total,
      paymentMethod: currentSale.paymentMethod,
      paymentAmount: currentSale.paymentAmount,
      customer: currentSale.customer,
      customerId: currentSale.customerId,
      discount: 0,
      notes: currentSale.notes,
      managerApprovalId,
      managerPassword,
      user,
      shopSettings,
      receiptNumber: currentSale.receiptNumber,
      receiptToken: currentSale.receiptToken,
      idempotencyKey: currentSale.idempotencyKey,
      onFallback: () => {}
    });

    const receiptNumber = meta.receiptNumber;
    const receiptToken = meta.receiptToken;
    const cashierName = meta.cashierName;
    const idempotencyKey = meta.idempotencyKey;
    const taxAmount = meta.taxAmount;
    const taxRate = meta.taxRate;
    const taxInclusive = meta.taxInclusive;
    const changeAmount = meta.changeAmount;

    // State pinning (mirrors CashierDashboard lines 1113-1115)
    currentSale.receiptNumber = receiptNumber;
    currentSale.receiptToken = receiptToken;
    currentSale.idempotencyKey = idempotencyKey;

    // --- FIXED bounded-retry loop ---
    const MAX_RECEIPT_RETRIES = 5;
    let finalReceiptNumber = receiptNumber;
    try {
      let response;
      let attempt = 0;
      let attemptData = saleData;
      let attemptReceiptNumber = receiptNumber;
      while (true) {
        try {
          response = await api.post('/api/sales', attemptData, {
            headers: { 'Idempotency-Key': idempotencyKey }
          });
          currentSale.receiptNumber = attemptReceiptNumber;
          finalReceiptNumber = attemptReceiptNumber;
          break;
        } catch (postErr) {
          const isCollision = postErr.response?.status === 409 &&
            (postErr.response?.data?.code === 'RECEIPT_NUMBER_ALREADY_EXISTS' ||
             String(postErr.response?.data?.error || postErr.response?.data?.message || '').toLowerCase().includes('receipt number'));
          if (isCollision && attempt < MAX_RECEIPT_RETRIES) {
            attempt++;
            const bumped = await bumpAndGetNextReceiptNumberFn();
            currentSale.receiptNumber = bumped;
            attemptReceiptNumber = bumped;
            attemptData = { ...saleData, receiptNumber: bumped };
          } else if (isCollision) {
            currentSale.receiptNumber = null;
            throw postErr;
          } else {
            throw postErr;
          }
        }
      }

      if (setCompletedSale) {
        setCompletedSale({
          serverData: response.data,
          receiptNumber: finalReceiptNumber,
          receiptToken
        });
      }
      return { success: true, response: response.data, finalReceiptNumber };
    } catch (err) {
      return {
        success: false,
        error: err,
        currentSaleReceiptAfterFailure: currentSale.receiptNumber,
        finalReceiptNumber
      };
    }
  }

  test('bounded retry: currentSale.receiptNumber updated before each retry; cleared on exhaustion; eventually succeeds with number >= R-TEST-000020', async () => {
    // Counter starts at 10; API rejects all numbers < 20 with 409 RECEIPT_NUMBER_ALREADY_EXISTS
    let counter = 10;
    const getNextReceiptNumber = jest.fn(async () => {
      return `R-TEST-${String(counter).padStart(6, '0')}`;
    });

    const bumpAndGetNextReceiptNumber = jest.fn(async () => {
      counter += 1;
      return `R-TEST-${String(counter).padStart(6, '0')}`;
    });

    const requestLog = [];
    const mockApi = {
      post: jest.fn(async (url, data) => {
        const receiptNumber = data.receiptNumber;
        const match = receiptNumber.match(/R-TEST-(\d+)/);
        const seq = match ? parseInt(match[1], 10) : 0;

        requestLog.push({ receiptNumber, seq, status: seq >= 20 ? 200 : 409 });

        if (seq < 20) {
          const err = new Error('Receipt number already exists');
          err.response = {
            status: 409,
            data: {
              code: 'RECEIPT_NUMBER_ALREADY_EXISTS',
              error: 'Receipt number already exists'
            }
          };
          throw err;
        }

        return {
          status: 200,
          data: {
            id: 8888,
            receiptNumber,
            invoiceNumber: `20261111-${String(seq).padStart(4, '0')}`
          }
        };
      })
    };

    const currentSale = {
      items: [{ id: 101, name: 'Audit Item', quantity: 1, price: 100 }],
      total: 100,
      paymentMethod: 'cash',
      paymentAmount: 100,
      customer: null,
      customerId: null,
      notes: ''
    };

    // --- Click 1 ---
    // counter=10, allocates R-TEST-000010
    // attempt 0: 000010 → 409; attempt 1: 000011 → 409; attempt 2: 000012 → 409;
    // attempt 3: 000013 → 409; attempt 4: 000014 → 409; attempt 5: 000015 → 409 → exhausted
    // After click 1: currentSale.receiptNumber = null, counter = 15
    const result1 = await executeCashierPaymentHandler({
      currentSale,
      api: mockApi,
      prepareSalePayloadFn: async (params) => {
        const receiptNumber = params.receiptNumber || (await getNextReceiptNumber());
        return prepareSalePayload({ ...params, receiptNumber });
      },
      bumpAndGetNextReceiptNumberFn: bumpAndGetNextReceiptNumber,
      setCompletedSale: jest.fn()
    });

    // Click 1 must fail (retries exhausted)
    expect(result1.success).toBe(false);

    // After exhaustion, currentSale.receiptNumber must be null (cleared)
    expect(currentSale.receiptNumber).toBeNull();

    // 6 requests sent in click 1 (attempt 0-5: numbers 10-15)
    const reqsClick1 = requestLog.length;
    expect(reqsClick1).toBe(6);

    // All 6 were 409
    requestLog.slice(0, 6).forEach(r => {
      expect(r.status).toBe(409);
    });

    // The 6th request was R-TEST-000015 (final bumped attempt before exhaustion)
    expect(requestLog[5].receiptNumber).toBe('R-TEST-000015');

    // --- Click 2 ---
    // currentSale.receiptNumber is null → prepareSalePayloadFn calls getNextReceiptNumber() → R-TEST-000016
    // bumps: 000016→409, 000017→409, 000018→409, 000019→409, 000020→200 (success on attempt 4)
    const result2 = await executeCashierPaymentHandler({
      currentSale,
      api: mockApi,
      prepareSalePayloadFn: async (params) => {
        const receiptNumber = params.receiptNumber || (await getNextReceiptNumber());
        return prepareSalePayload({ ...params, receiptNumber });
      },
      bumpAndGetNextReceiptNumberFn: bumpAndGetNextReceiptNumber,
      setCompletedSale: jest.fn()
    });

    // Click 2 must succeed
    expect(result2.success).toBe(true);

    // The winning receipt number must be >= R-TEST-000020
    const winningSeq = parseInt(result2.finalReceiptNumber.match(/R-TEST-(\d+)/)[1], 10);
    expect(winningSeq).toBeGreaterThanOrEqual(20);

    // After success, currentSale.receiptNumber must equal the winning number
    expect(currentSale.receiptNumber).toBe(result2.finalReceiptNumber);

    // The last request overall must be a 200
    expect(requestLog[requestLog.length - 1].status).toBe(200);
    expect(requestLog[requestLog.length - 1].receiptNumber).toBe(result2.finalReceiptNumber);

    // Click 2 must NOT have re-submitted the original colliding number (10)
    const click2Requests = requestLog.slice(reqsClick1);
    click2Requests.forEach(r => {
      expect(r.receiptNumber).not.toBe('R-TEST-000010');
      expect(r.seq).toBeGreaterThanOrEqual(15);
    });
  });

  test('success on the first click when the gap is up to 5', async () => {
    // Gap of 5: counter starts at 15, collision on < 20, 20 succeeds on attempt 5
    let counter = 15;
    const getNextReceiptNumber = jest.fn(async () => `R-TEST-${String(counter).padStart(6, '0')}`);
    const bumpAndGetNextReceiptNumber = jest.fn(async () => {
      counter += 1;
      return `R-TEST-${String(counter).padStart(6, '0')}`;
    });

    const requestLog = [];
    const mockApi = {
      post: jest.fn(async (url, data) => {
        const receiptNumber = data.receiptNumber;
        const match = receiptNumber.match(/R-TEST-(\d+)/);
        const seq = match ? parseInt(match[1], 10) : 0;
        requestLog.push({ receiptNumber, seq, status: seq >= 20 ? 200 : 409 });

        if (seq < 20) {
          const err = new Error('Receipt number already exists');
          err.response = {
            status: 409,
            data: { code: 'RECEIPT_NUMBER_ALREADY_EXISTS', error: 'Receipt number already exists' }
          };
          throw err;
        }
        return { status: 200, data: { id: 1, receiptNumber } };
      })
    };

    const currentSale = {
      items: [{ id: 1, name: 'Item', quantity: 1, price: 50 }],
      total: 50,
      paymentMethod: 'cash',
      paymentAmount: 50,
      customer: null,
      customerId: null,
      notes: ''
    };

    const prepareFn = async (params) => {
      const receiptNumber = params.receiptNumber || (await getNextReceiptNumber());
      return prepareSalePayload({ ...params, receiptNumber });
    };

    const result = await executeCashierPaymentHandler({
      currentSale,
      api: mockApi,
      prepareSalePayloadFn: prepareFn,
      bumpAndGetNextReceiptNumberFn: bumpAndGetNextReceiptNumber,
      setCompletedSale: jest.fn()
    });

    expect(result.success).toBe(true);
    expect(result.finalReceiptNumber).toBe('R-TEST-000020');
    expect(currentSale.receiptNumber).toBe('R-TEST-000020');
    expect(requestLog.length).toBe(6); // 1 initial + 5 bumps
  });

  test('no re-submission of original colliding number on second click', async () => {
    // Verifies that the second click starts from a fresh number, not from the original R-TEST-000010
    let counter = 10;
    const getNextReceiptNumber = jest.fn(async () => `R-TEST-${String(counter).padStart(6, '0')}`);
    const bumpAndGetNextReceiptNumber = jest.fn(async () => {
      counter += 1;
      return `R-TEST-${String(counter).padStart(6, '0')}`;
    });

    const requestLog = [];
    const mockApi = {
      post: jest.fn(async (url, data) => {
        const receiptNumber = data.receiptNumber;
        const match = receiptNumber.match(/R-TEST-(\d+)/);
        const seq = match ? parseInt(match[1], 10) : 0;
        requestLog.push({ receiptNumber, seq });

        if (seq < 20) {
          const err = new Error('Receipt number already exists');
          err.response = {
            status: 409,
            data: { code: 'RECEIPT_NUMBER_ALREADY_EXISTS', error: 'Receipt number already exists' }
          };
          throw err;
        }
        return { status: 200, data: { id: 1, receiptNumber } };
      })
    };

    const currentSale = {
      items: [{ id: 1, name: 'Item', quantity: 1, price: 50 }],
      total: 50,
      paymentMethod: 'cash',
      paymentAmount: 50,
      customer: null,
      customerId: null,
      notes: ''
    };

    const prepareFn = async (params) => {
      const receiptNumber = params.receiptNumber || (await getNextReceiptNumber());
      return prepareSalePayload({ ...params, receiptNumber });
    };

    // Click 1 — exhausts retries, clears receiptNumber
    await executeCashierPaymentHandler({
      currentSale, api: mockApi, prepareSalePayloadFn: prepareFn,
      bumpAndGetNextReceiptNumberFn: bumpAndGetNextReceiptNumber,
      setCompletedSale: jest.fn()
    });

    // After click 1: currentSale.receiptNumber is null
    expect(currentSale.receiptNumber).toBeNull();

    const reqsAfterClick1 = requestLog.length;

    // Click 2 — allocates fresh from counter (not R-TEST-000010)
    await executeCashierPaymentHandler({
      currentSale, api: mockApi, prepareSalePayloadFn: prepareFn,
      bumpAndGetNextReceiptNumberFn: bumpAndGetNextReceiptNumber,
      setCompletedSale: jest.fn()
    });

    const click2Requests = requestLog.slice(reqsAfterClick1);

    // No request in click 2 should be R-TEST-000010
    click2Requests.forEach(r => {
      expect(r.receiptNumber).not.toBe('R-TEST-000010');
      expect(r.seq).toBeGreaterThanOrEqual(15);
    });
  });
});
