const {
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  Customer,
  Organization,
  Shop,
  Sale
} = require('../src/models');

describe('Stage 1: Customer Credit & Accounts Receivable Models (Unit Tests)', () => {
  describe('CustomerCreditAccount Model', () => {
    it('should define all required schema fields with proper types and defaults', () => {
      const attributes = CustomerCreditAccount.rawAttributes;

      expect(attributes.id).toBeDefined();
      expect(attributes.organizationId).toBeDefined();
      expect(attributes.organizationId.allowNull).toBe(false);

      expect(attributes.customerId).toBeDefined();
      expect(attributes.customerId.allowNull).toBe(false);

      expect(attributes.originatingShopId).toBeDefined();
      expect(attributes.originatingShopId.allowNull).toBe(true);

      expect(attributes.creditLimit).toBeDefined();
      expect(attributes.creditLimit.defaultValue).toBe(0.00);

      expect(attributes.currentBalance).toBeDefined();
      expect(attributes.currentBalance.defaultValue).toBe(0.00);

      expect(attributes.status).toBeDefined();
      expect(attributes.status.values).toEqual(['active', 'suspended', 'closed']);
      expect(attributes.status.defaultValue).toBe('active');

      expect(attributes.paymentTermsDays).toBeDefined();
      expect(attributes.paymentTermsDays.defaultValue).toBe(30);

      expect(attributes.notes).toBeDefined();
      expect(attributes.metadata).toBeDefined();
    });

    it('should calculate availableCredit virtual field accurately', () => {
      const account = CustomerCreditAccount.build({
        creditLimit: '5000.00',
        currentBalance: '2000.00'
      });

      expect(account.availableCredit).toBe(3000.00);

      account.currentBalance = '5000.00';
      expect(account.availableCredit).toBe(0.00);

      // Overdraft / exceed limit scenario should return 0, never negative
      account.currentBalance = '5500.00';
      expect(account.availableCredit).toBe(0.00);
    });

    it('should have associations properly configured', () => {
      expect(CustomerCreditAccount.associations.organization).toBeDefined();
      expect(CustomerCreditAccount.associations.customer).toBeDefined();
      expect(CustomerCreditAccount.associations.originatingShop).toBeDefined();
      expect(CustomerCreditAccount.associations.ledgerEntries).toBeDefined();
      expect(CustomerCreditAccount.associations.payments).toBeDefined();
      expect(CustomerCreditAccount.associations.allocations).toBeDefined();
    });
  });

  describe('CustomerCreditLedgerEntry Model', () => {
    it('should define all required schema fields for immutable double-entry ledger', () => {
      const attributes = CustomerCreditLedgerEntry.rawAttributes;

      expect(attributes.id).toBeDefined();
      expect(attributes.organizationId).toBeDefined();
      expect(attributes.shopId).toBeDefined();
      expect(attributes.creditAccountId).toBeDefined();
      expect(attributes.customerId).toBeDefined();
      expect(attributes.saleId).toBeDefined();
      expect(attributes.paymentId).toBeDefined();

      expect(attributes.entryType).toBeDefined();
      expect(attributes.entryType.values).toEqual([
        'CREDIT_SALE',
        'REPAYMENT',
        'REFUND_CREDIT',
        'ADJUSTMENT'
      ]);

      expect(attributes.debitAmount).toBeDefined();
      expect(attributes.creditAmount).toBeDefined();
      expect(attributes.previousBalance).toBeDefined();
      expect(attributes.runningBalance).toBeDefined();
      expect(attributes.idempotencyKey).toBeDefined();
    });

    it('should enforce append-only immutability hooks against updates and deletions', async () => {
      const entry = CustomerCreditLedgerEntry.build({
        organizationId: 1,
        shopId: 1,
        creditAccountId: 1,
        customerId: 1,
        entryType: 'CREDIT_SALE',
        debitAmount: '5000.00',
        creditAmount: '0.00',
        previousBalance: '0.00',
        runningBalance: '5000.00',
        idempotencyKey: 'test-idemp-123'
      });

      // Updating a ledger entry must throw
      await expect(
        CustomerCreditLedgerEntry.runHooks('beforeUpdate', entry)
      ).rejects.toThrow('CustomerCreditLedgerEntry is immutable and cannot be updated.');

      // Deleting a ledger entry must throw
      await expect(
        CustomerCreditLedgerEntry.runHooks('beforeDestroy', entry)
      ).rejects.toThrow('CustomerCreditLedgerEntry is immutable and cannot be deleted.');

      // Bulk updating ledger entries must throw
      await expect(
        CustomerCreditLedgerEntry.runHooks('beforeBulkUpdate', {})
      ).rejects.toThrow('CustomerCreditLedgerEntry is immutable and cannot be updated via bulk operations.');

      // Bulk deleting ledger entries must throw
      await expect(
        CustomerCreditLedgerEntry.runHooks('beforeBulkDestroy', {})
      ).rejects.toThrow('CustomerCreditLedgerEntry is immutable and cannot be deleted via bulk operations.');
    });

    it('should have associations properly configured', () => {
      expect(CustomerCreditLedgerEntry.associations.organization).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.shop).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.account).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.customer).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.sale).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.payment).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.recordedByUser).toBeDefined();
      expect(CustomerCreditLedgerEntry.associations.recordedByEmployee).toBeDefined();
    });
  });

  describe('CustomerCreditPayment Model', () => {
    it('should define all payment tracking attributes', () => {
      const attributes = CustomerCreditPayment.rawAttributes;

      expect(attributes.id).toBeDefined();
      expect(attributes.organizationId).toBeDefined();
      expect(attributes.shopId).toBeDefined();
      expect(attributes.creditAccountId).toBeDefined();
      expect(attributes.customerId).toBeDefined();
      expect(attributes.amount).toBeDefined();
      expect(attributes.paymentMethod).toBeDefined();
      expect(attributes.idempotencyKey).toBeDefined();
      expect(attributes.status).toBeDefined();
      expect(attributes.status.values).toEqual(['completed', 'reversed']);
      expect(attributes.allocatedAmount).toBeDefined();
      expect(attributes.unallocatedAmount).toBeDefined();
    });

    it('should have associations properly configured', () => {
      expect(CustomerCreditPayment.associations.organization).toBeDefined();
      expect(CustomerCreditPayment.associations.shop).toBeDefined();
      expect(CustomerCreditPayment.associations.account).toBeDefined();
      expect(CustomerCreditPayment.associations.customer).toBeDefined();
      expect(CustomerCreditPayment.associations.allocations).toBeDefined();
      expect(CustomerCreditPayment.associations.ledgerEntry).toBeDefined();
    });
  });

  describe('CustomerCreditPaymentAllocation Model', () => {
    it('should define allocation attributes linking payment and sale', () => {
      const attributes = CustomerCreditPaymentAllocation.rawAttributes;

      expect(attributes.id).toBeDefined();
      expect(attributes.paymentId).toBeDefined();
      expect(attributes.saleId).toBeDefined();
      expect(attributes.creditAccountId).toBeDefined();
      expect(attributes.allocatedAmount).toBeDefined();
    });

    it('should have associations properly configured', () => {
      expect(CustomerCreditPaymentAllocation.associations.payment).toBeDefined();
      expect(CustomerCreditPaymentAllocation.associations.sale).toBeDefined();
      expect(CustomerCreditPaymentAllocation.associations.account).toBeDefined();
    });

    it('should validate allocation invariants and enforce relational consistency', () => {
      const payment = { id: 10, organizationId: 1, customerId: 100, creditAccountId: 5, amount: '5000.00', status: 'completed' };
      const account = { id: 5, organizationId: 1, customerId: 100 };
      const sale = { id: 20, organizationId: 1, customerId: 100, amountDue: '3000.00' };

      // Valid allocation
      expect(CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale,
        allocatedAmount: '2000.00'
      })).toBe(true);

      // Rejection: reversed payment
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment: { ...payment, status: 'reversed' },
        account,
        sale,
        allocatedAmount: '1000.00'
      })).toThrow(/status 'reversed'/);

      // Rejection: account mismatch
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment: { ...payment, creditAccountId: 99 },
        account,
        sale,
        allocatedAmount: '1000.00'
      })).toThrow(/does not match target CreditAccount ID/);

      // Rejection: customer mismatch between payment and account
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment: { ...payment, customerId: 999 },
        account,
        sale,
        allocatedAmount: '1000.00'
      })).toThrow(/Payment customer ID .* does not match account customer ID/);

      // Rejection: customer mismatch between sale and account
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale: { ...sale, customerId: 999 },
        allocatedAmount: '1000.00'
      })).toThrow(/Sale customer ID .* does not match account customer ID/);

      // Rejection: organization mismatch between payment and account
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment: { ...payment, organizationId: 2 },
        account,
        sale,
        allocatedAmount: '1000.00'
      })).toThrow(/Payment organization ID .* does not match account organization ID/);

      // Rejection: organization mismatch between sale and account
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale,
        saleOrgId: 2,
        allocatedAmount: '1000.00'
      })).toThrow(/Sale organization ID .* does not match account organization ID/);

      // Rejection: allocation amount exceeding payment amount
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale,
        allocatedAmount: '6000.00'
      })).toThrow(/exceeds total payment amount/);

      // Rejection: allocation amount exceeding sale amountDue
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale,
        allocatedAmount: '3500.00'
      })).toThrow(/exceeds sale amount due/);

      // Rejection: zero or negative allocation amount
      expect(() => CustomerCreditPaymentAllocation.validateAllocationInvariants({
        payment,
        account,
        sale,
        allocatedAmount: '0.00'
      })).toThrow(/positive decimal greater than 0.00/);
    });
  });

  describe('Sale Model Receivables Additions', () => {
    it('should include paymentStatus, amountPaid, amountDue, creditDueDate, creditApprovedBy', () => {
      const attributes = Sale.rawAttributes;

      expect(attributes.paymentStatus).toBeDefined();
      expect(attributes.paymentStatus.values).toEqual(['completed', 'partially_paid', 'unpaid']);
      expect(attributes.paymentStatus.defaultValue).toBe('completed');

      expect(attributes.amountPaid).toBeDefined();
      expect(attributes.amountPaid.allowNull).toBe(true);

      expect(attributes.amountDue).toBeDefined();
      expect(attributes.amountDue.allowNull).toBe(true);

      expect(attributes.creditDueDate).toBeDefined();
      expect(attributes.creditDueDate.allowNull).toBe(true);

      expect(attributes.creditApprovedBy).toBeDefined();
      expect(attributes.creditApprovedBy.allowNull).toBe(true);
    });

    it('should have associations to credit ledger entries and allocations', () => {
      expect(Sale.associations.creditLedgerEntries).toBeDefined();
      expect(Sale.associations.creditAllocations).toBeDefined();
    });
  });
});
