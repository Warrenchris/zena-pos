const {
  ReceiptValidationError,
  validateReceiptBatch,
  createReceiptRequestHash,
  validateReceiptRequestId,
  buildReceiptReference,
  buildReceiptRequestPrefix,
} = require('../src/services/purchaseOrderReceiving');

const lineItems = [
  { id: 11, productId: 101, productName: 'Coffee', sku: 'COF-01', quantityOrdered: '10.00', quantityReceived: '2.00' },
  { id: 12, productId: 102, productName: 'Tea', sku: 'TEA-01', quantityOrdered: '5.00', quantityReceived: '0.00' },
];

describe('purchase order receiving validation', () => {
  test('resolves line items by purchaseOrderItemId and calculates cumulative quantity delta', () => {
    const result = validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 7 }],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ current: 2, ordered: 10, delta: 5, newQuantityReceived: 7 });
  });

  test('supports legacy delta-based payloads', () => {
    const result = validateReceiptBatch({
      lineItems,
      receivedItems: [{ productId: 101, quantityToReceive: 3 }],
    });

    expect(result[0]).toMatchObject({ current: 2, delta: 3, newQuantityReceived: 5 });
  });

  test('treats an unchanged cumulative target as a safe replay with zero stock delta', () => {
    const result = validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 2 }],
    });

    expect(result[0].delta).toBe(0);
    expect(result[0].newQuantityReceived).toBe(2);
  });

  test('rejects an empty receivedItems array instead of treating it as receive-all', () => {
    expect(() => validateReceiptBatch({ lineItems, receivedItems: [] }))
      .toThrow('No items to receive. Enter a quantity for at least one line, or leave the batch out to receive everything remaining.');
  });

  test('supports explicit receive-all and returns only outstanding quantities', () => {
    const result = validateReceiptBatch({ lineItems, receiveAll: true });
    expect(result).toHaveLength(2);
    expect(result.map(item => item.delta)).toEqual([8, 5]);
  });

  test('rejects receive-all combined with itemized quantities', () => {
    expect(() => validateReceiptBatch({
      lineItems,
      receiveAll: true,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 4 }],
    })).toThrow('Use either receiveAll or receivedItems');
  });

  test('rejects unknown line items instead of silently skipping them', () => {
    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ productId: 999, quantityToReceive: 1 }],
    })).toThrow('does not match any purchase order line item');
  });

  test('rejects ambiguous identifiers when multiple PO lines reference the same product', () => {
    const duplicatedProductLines = [
      ...lineItems,
      { id: 13, productId: 101, productName: 'Coffee bulk', sku: 'COF-02', quantityOrdered: 4, quantityReceived: 0 },
    ];

    expect(() => validateReceiptBatch({
      lineItems: duplicatedProductLines,
      receivedItems: [{ productId: 101, quantityToReceive: 1 }],
    })).toThrow('matches multiple purchase order lines');
  });

  test('rejects duplicate references to the same line in one batch', () => {
    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [
        { purchaseOrderItemId: 11, quantityReceived: 3 },
        { purchaseOrderItemId: 11, quantityReceived: 4 },
      ],
    })).toThrow('appears more than once');
  });

  test('rejects non-numeric, negative and over-ordered quantities', () => {
    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: '5units' }],
    })).toThrow('must be a valid number');

    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 1 }],
    })).toThrow('cannot be lower');

    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 11 }],
    })).toThrow('Maximum ordered quantity');
  });

  test('requires exactly one quantity representation', () => {
    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11 }],
    })).toThrow('Specify exactly one');

    expect(() => validateReceiptBatch({
      lineItems,
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 3, quantityToReceive: 1 }],
    })).toThrow('Specify exactly one');
  });

  test('rejects an order with no relational line items', () => {
    expect(() => validateReceiptBatch({ lineItems: [], receiveAll: true }))
      .toThrow('no receivable line items');
  });
});

describe('purchase order receipt idempotency helpers', () => {
  test('hashes an exact receipt payload deterministically', () => {
    const payload = {
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 5 }],
    };
    expect(createReceiptRequestHash(payload)).toBe(createReceiptRequestHash(payload));
    expect(createReceiptRequestHash(payload)).not.toBe(createReceiptRequestHash({
      receivedItems: [{ purchaseOrderItemId: 11, quantityReceived: 6 }],
    }));
    expect(createReceiptRequestHash({ receivedItems: [
      { purchaseOrderItemId: 11, quantityReceived: 5 },
      { purchaseOrderItemId: 12, quantityReceived: 3 },
    ] })).toBe(createReceiptRequestHash({ receivedItems: [
      { purchaseOrderItemId: 12, quantityReceived: 3 },
      { purchaseOrderItemId: 11, quantityReceived: 5 },
    ] }));
  });

  test('validates stable request IDs', () => {
    expect(validateReceiptRequestId('batch_01-abc')).toBe('batch_01-abc');
    expect(() => validateReceiptRequestId('bad request id')).toThrow(ReceiptValidationError);
    expect(() => validateReceiptRequestId('x'.repeat(81))).toThrow(ReceiptValidationError);
    expect(validateReceiptRequestId(undefined)).toBeNull();
  });

  test('creates a deterministic, compact reference and lookup prefix scoped to the PO', () => {
    const request = { purchaseOrderId: 44, requestId: 'batch-01', requestHash: 'a'.repeat(64) };
    const requestKeyHash = require('crypto').createHash('sha256').update('batch-01').digest('hex').slice(0, 16);
    expect(buildReceiptReference(request)).toBe(`PUR-PO-44-R${requestKeyHash}-${'a'.repeat(16)}`);
    expect(buildReceiptRequestPrefix(request)).toBe(`PUR-PO-44-R${requestKeyHash}-`);
    expect(buildReceiptReference(request).length).toBeLessThan(64);
  });

  test('prevents prefix collision between PO IDs where one is a prefix of another', () => {
    const requestId = 'req-abc-123';
    const hash = 'a'.repeat(64);

    const prefix1 = buildReceiptRequestPrefix({ purchaseOrderId: 1, requestId });
    const prefix12 = buildReceiptRequestPrefix({ purchaseOrderId: 12, requestId });
    const prefix123 = buildReceiptRequestPrefix({ purchaseOrderId: 123, requestId });

    const ref1 = buildReceiptReference({ purchaseOrderId: 1, requestId, requestHash: hash });
    const ref12 = buildReceiptReference({ purchaseOrderId: 12, requestId, requestHash: hash });
    const ref123 = buildReceiptReference({ purchaseOrderId: 123, requestId, requestHash: hash });

    // Prefix for PO 1 must end with 'PUR-PO-1-R...'
    // Prefix for PO 12 must end with 'PUR-PO-12-R...'
    // None can prefix-match another because the trailing delimiter '-R' isolates the numeric ID
    expect(ref12.startsWith(prefix1)).toBe(false);
    expect(ref123.startsWith(prefix12)).toBe(false);
    expect(ref1.startsWith(prefix12)).toBe(false);
    expect(ref1.startsWith(prefix123)).toBe(false);

    // Simulating SQL LIKE 'prefix%' matching
    const sqlLikeMatch = (text, prefix) => text.startsWith(prefix);
    expect(sqlLikeMatch(ref12, prefix1)).toBe(false);
    expect(sqlLikeMatch(ref123, prefix1)).toBe(false);
    expect(sqlLikeMatch(ref123, prefix12)).toBe(false);
  });

  test('legacy references can never match the replay prefix', () => {
    const prefix = buildReceiptRequestPrefix({ purchaseOrderId: 1, requestId: 'batch-legacy-test' });

    const legacyReferences = [
      'PUR-2026-0001-1718000000',
      'PUR-1-1718000000',
      'PUR-PO-1-1718000000', // legacy PO pattern without -R<16hex>-
      'PUR-PO-2026-0001-999',
      'PUR-PO-12-1718000000',
      'PUR-20260317-0001'
    ];

    for (const legacyRef of legacyReferences) {
      expect(legacyRef.startsWith(prefix)).toBe(false);
    }
  });

  test('LIKE wildcards in requestId are digested to sha256 hex and cannot widen the SQL match', () => {
    // requestId containing SQL LIKE wildcards % and _
    const wildcardRequestId = 'batch_%_100_%_test';
    const prefix = buildReceiptRequestPrefix({ purchaseOrderId: 5, requestId: wildcardRequestId });

    // Prefix format is PUR-PO-5-R<16-hex>-
    expect(prefix).toMatch(/^PUR-PO-5-R[0-9a-f]{16}-$/);
    // Must NOT contain raw % or _
    expect(prefix).not.toContain('%');
    expect(prefix).not.toContain('_');

    // Distinct wildcards generate distinct sha256 hex digests
    const prefixA = buildReceiptRequestPrefix({ purchaseOrderId: 5, requestId: 'batch_%' });
    const prefixB = buildReceiptRequestPrefix({ purchaseOrderId: 5, requestId: 'batch__' });
    expect(prefixA).not.toBe(prefixB);
  });
});
