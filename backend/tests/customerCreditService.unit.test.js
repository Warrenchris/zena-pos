'use strict';

const CustomerCreditValidationService = require('../src/services/CustomerCreditValidationService');
const CustomerCreditService = require('../src/services/CustomerCreditService');

describe('Stage 2A: Customer Credit Validation & Service Unit Tests', () => {
  describe('CustomerCreditValidationService', () => {
    describe('validateCustomerBelongsToOrganization', () => {
      it('should succeed when customer belongs to organization', () => {
        const customer = { id: 1, organizationId: 10 };
        expect(CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, 10)).toBe(true);
      });

      it('should throw anti-oracle 404 when customer is null', () => {
        expect(() => {
          CustomerCreditValidationService.validateCustomerBelongsToOrganization(null, 10);
        }).toThrow('Customer not found');
      });

      it('should throw anti-oracle 404 when customer belongs to another organization', () => {
        const customer = { id: 1, organizationId: 20 };
        expect(() => {
          CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, 10);
        }).toThrow('Customer not found');
      });
    });

    describe('validateCustomerEligibleForCredit', () => {
      it('should succeed for a valid registered active customer', () => {
        const customer = { id: 42, name: 'John Doe', active: true };
        expect(CustomerCreditValidationService.validateCustomerEligibleForCredit(customer)).toBe(true);
      });

      it('should reject missing customer', () => {
        expect(() => {
          CustomerCreditValidationService.validateCustomerEligibleForCredit(null);
        }).toThrow(/registered customer is required/);
      });

      it('should reject walk-in / anonymous customer', () => {
        const walkIn = { id: 99, name: 'Walk-in Customer' };
        expect(() => {
          CustomerCreditValidationService.validateCustomerEligibleForCredit(walkIn);
        }).toThrow(/Walk-in customers are not eligible for credit accounts/);
      });

      it('should reject deactivated customer profile for credit account creation/sales but allow debt-reducing repayments', () => {
        const inactive = { id: 50, name: 'Inactive User', active: false };
        expect(() => {
          CustomerCreditValidationService.validateCustomerEligibleForCredit(inactive);
        }).toThrow(/Deactivated customer accounts are not eligible/);
        expect(CustomerCreditValidationService.validateCustomerEligibleForCredit(inactive, 'repayment')).toBe(true);
        expect(CustomerCreditValidationService.validateCustomerEligibleForCredit(inactive, 'refund')).toBe(true);
        expect(CustomerCreditValidationService.validateCustomerEligibleForCredit(inactive, 'cancel')).toBe(true);
      });
    });

    describe('validateCreditLimitAmount', () => {
      it('should accept valid positive decimals and zeros up to 99999999.99', () => {
        expect(CustomerCreditValidationService.validateCreditLimitAmount(0)).toBe(0.00);
        expect(CustomerCreditValidationService.validateCreditLimitAmount('0.00')).toBe(0.00);
        expect(CustomerCreditValidationService.validateCreditLimitAmount(5000)).toBe(5000.00);
        expect(CustomerCreditValidationService.validateCreditLimitAmount('15000.50')).toBe(15000.50);
        expect(CustomerCreditValidationService.validateCreditLimitAmount('99999999.99')).toBe(99999999.99);
      });

      it('should reject negative credit limit', () => {
        expect(() => {
          CustomerCreditValidationService.validateCreditLimitAmount(-100);
        }).toThrow(/positive decimal number or zero/);
      });

      it('should reject non-numeric, scientific/hex, boolean, and over-max limit inputs', () => {
        for (const bad of ['invalid', '1e3', '0x10', true, false, {}, []]) {
          expect(() => {
            CustomerCreditValidationService.validateCreditLimitAmount(bad);
          }).toThrow(/positive decimal number or zero/);
        }

        expect(() => {
          CustomerCreditValidationService.validateCreditLimitAmount('100000000.00');
        }).toThrow(/99,999,999\.99/);

        expect(() => {
          CustomerCreditValidationService.validateCreditLimitAmount(null);
        }).toThrow(/Credit limit is required/);
      });

      it('should reject limits exceeding 2 decimal places', () => {
        expect(() => {
          CustomerCreditValidationService.validateCreditLimitAmount(100.555);
        }).toThrow(/more than 2 decimal places/);
      });
    });

    describe('validatePaymentTermsDays', () => {
      it('should accept integers between 1 and 365 inclusive', () => {
        expect(CustomerCreditValidationService.validatePaymentTermsDays(1)).toBe(1);
        expect(CustomerCreditValidationService.validatePaymentTermsDays('30')).toBe(30);
        expect(CustomerCreditValidationService.validatePaymentTermsDays(365)).toBe(365);
      });

      it('should reject out-of-range, fractional, boolean, and malformed paymentTermsDays', () => {
        for (const bad of [0, -1, 366, '0', '366', '30.5', 30.5, 'abc', '', null, undefined, true, false]) {
          expect(() => {
            CustomerCreditValidationService.validatePaymentTermsDays(bad);
          }).toThrow(/integer between 1 and 365/);
        }
      });
    });

    describe('validateAccountOwnership', () => {
      it('should succeed when organizationId and customerId match', () => {
        const account = { id: 1, organizationId: 10, customerId: 100 };
        expect(CustomerCreditValidationService.validateAccountOwnership(account, 10, 100)).toBe(true);
      });

      it('should throw anti-oracle 404 when organizationId does not match', () => {
        const account = { id: 1, organizationId: 20, customerId: 100 };
        expect(() => {
          CustomerCreditValidationService.validateAccountOwnership(account, 10, 100);
        }).toThrow('Credit account not found');
      });

      it('should throw anti-oracle 404 when customerId does not match', () => {
        const account = { id: 1, organizationId: 10, customerId: 200 };
        expect(() => {
          CustomerCreditValidationService.validateAccountOwnership(account, 10, 100);
        }).toThrow('Credit account not found');
      });
    });

    describe('validateAccountStatus', () => {
      it('should permit operations on active account', () => {
        const account = { id: 1, status: 'active' };
        expect(CustomerCreditValidationService.validateAccountStatus(account, 'view')).toBe(true);
        expect(CustomerCreditValidationService.validateAccountStatus(account, 'credit_sale')).toBe(true);
        expect(CustomerCreditValidationService.validateAccountStatus(account, 'modify_limit')).toBe(true);
      });

      it('should reject credit operations when account is suspended', () => {
        const account = { id: 1, status: 'suspended' };
        expect(() => {
          CustomerCreditValidationService.validateAccountStatus(account, 'credit_sale');
        }).toThrow(/account is suspended/);

        // Viewing or limit modifications on suspended account are allowed
        expect(CustomerCreditValidationService.validateAccountStatus(account, 'view')).toBe(true);
        expect(CustomerCreditValidationService.validateAccountStatus(account, 'modify_limit')).toBe(true);
      });

      it('should reject any operation when account is closed', () => {
        const account = { id: 1, status: 'closed' };
        expect(() => {
          CustomerCreditValidationService.validateAccountStatus(account, 'view');
        }).toThrow(/account is closed/);
      });
    });

    describe('validateShopBelongsToOrganization', () => {
      it('should succeed when shop belongs to organization', () => {
        const shop = { id: 5, organizationId: 10 };
        expect(CustomerCreditValidationService.validateShopBelongsToOrganization(shop, 10)).toBe(true);
      });

      it('should throw 403 when shop belongs to another organization', () => {
        const shop = { id: 5, organizationId: 20 };
        expect(() => {
          CustomerCreditValidationService.validateShopBelongsToOrganization(shop, 10);
        }).toThrow(/does not belong to the authenticated organization/);
      });
    });
  });

  describe('CustomerCreditService DTO Formatting & Invariants', () => {
    it('should accurately calculate availableCredit and format DTO fields', () => {
      const mockAccount = {
        id: 7,
        customerId: 42,
        organizationId: 10,
        originatingShopId: 2,
        creditLimit: '25000.00',
        currentBalance: '5000.00',
        availableCredit: 20000.00,
        status: 'active',
        paymentTermsDays: 30,
        notes: 'VIP customer',
        metadata: { tier: 'gold' },
        createdAt: new Date('2026-11-01'),
        updatedAt: new Date('2026-11-20')
      };

      const dto = CustomerCreditService.formatAccountDTO(mockAccount, 2);

      expect(dto.id).toBe(7);
      expect(dto.customerId).toBe(42);
      expect(dto.organizationId).toBe(10);
      expect(dto.creditLimit).toBe(25000.00);
      expect(dto.currentBalance).toBe(5000.00);
      expect(dto.availableCredit).toBe(20000.00);
      expect(dto.outstandingSaleCount).toBe(2);
      expect(dto.status).toBe('active');
    });

    it('should clamp availableCredit to 0.00 when balance exceeds creditLimit (overdraft)', () => {
      const overdrawnAccount = {
        id: 8,
        customerId: 43,
        organizationId: 10,
        creditLimit: '5000.00',
        currentBalance: '6500.00',
        status: 'active'
      };

      const dto = CustomerCreditService.formatAccountDTO(overdrawnAccount, 1);
      expect(dto.availableCredit).toBe(0.00);
    });
  });

  describe('Stage 2B.1: applyCreditSaleTransaction Contract Validation', () => {
    it('should throw TRANSACTION_REQUIRED if transaction is omitted', async () => {
      await expect(
        CustomerCreditService.applyCreditSaleTransaction({
          sale: { id: 1, invoiceNumber: 'INV-1' },
          creditAmount: 500,
          customerId: 10,
          organizationId: 1,
          shopId: 1,
          actor: { id: 1 },
          transaction: null
        })
      ).rejects.toThrow(/Transaction is required for applyCreditSaleTransaction/);
    });

    it('should throw INVALID_SALE_INSTANCE if sale is missing or has no id', async () => {
      const mockTx = {};
      await expect(
        CustomerCreditService.applyCreditSaleTransaction({
          sale: null,
          creditAmount: 500,
          customerId: 10,
          organizationId: 1,
          shopId: 1,
          actor: { id: 1 },
          transaction: mockTx
        })
      ).rejects.toThrow(/Valid sale instance with ID is required/);
    });

    it('should throw CUSTOMER_REQUIRED_FOR_CREDIT if customerId is missing', async () => {
      const mockTx = {};
      await expect(
        CustomerCreditService.applyCreditSaleTransaction({
          sale: { id: 1 },
          creditAmount: 500,
          customerId: null,
          organizationId: 1,
          shopId: 1,
          actor: { id: 1 },
          transaction: mockTx
        })
      ).rejects.toThrow(/registered customer is required for credit sales/);
    });

    it('should throw INVALID_CREDIT_AMOUNT for zero or negative amounts', async () => {
      const mockTx = {};
      // Mock Customer.findOne so it gets past customer validation
      const { Customer } = require('../src/models');
      const custSpy = jest.spyOn(Customer, 'findOne').mockResolvedValueOnce({ id: 10, organizationId: 1 });

      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale: { id: 1 },
            creditAmount: 0,
            customerId: 10,
            organizationId: 1,
            shopId: 1,
            actor: { id: 1 },
            transaction: mockTx
          })
        ).rejects.toThrow(/Credit amount must be greater than zero/);
      } finally {
        custSpy.mockRestore();
      }
    });

    it('should reject malformed or non-finite monetary values', () => {
      expect(() => CustomerCreditService.parseMonetaryToCents(null)).toThrow(/required and must be a valid numeric amount/);
      expect(() => CustomerCreditService.parseMonetaryToCents(undefined)).toThrow(/required and must be a valid numeric amount/);
      expect(() => CustomerCreditService.parseMonetaryToCents(true)).toThrow(/required and must be a valid numeric amount/);
      expect(() => CustomerCreditService.parseMonetaryToCents(false)).toThrow(/required and must be a valid numeric amount/);
      expect(() => CustomerCreditService.parseMonetaryToCents('')).toThrow(/cannot be empty/);
      expect(() => CustomerCreditService.parseMonetaryToCents('   ')).toThrow(/cannot be empty/);
      expect(() => CustomerCreditService.parseMonetaryToCents('abc')).toThrow(/must be a valid decimal number/);
      expect(() => CustomerCreditService.parseMonetaryToCents('12.34.56')).toThrow(/must be a valid decimal number/);
      expect(() => CustomerCreditService.parseMonetaryToCents('1e4')).toThrow(/must be a valid decimal number/);
    });

    it('should reject precision beyond two decimal places without implicit rounding', () => {
      expect(() => CustomerCreditService.parseMonetaryToCents('10.555')).toThrow(/cannot specify more than 2 decimal places/);
      expect(() => CustomerCreditService.parseMonetaryToCents('100.001')).toThrow(/cannot specify more than 2 decimal places/);
      expect(() => CustomerCreditService.parseMonetaryToCents(12.345)).toThrow(/cannot specify more than 2 decimal places/);
    });

    it('should accurately convert valid monetary values to integer cents including negative values', () => {
      expect(CustomerCreditService.parseMonetaryToCents('100.50')).toBe(10050);
      expect(CustomerCreditService.parseMonetaryToCents('0.05')).toBe(5);
      expect(CustomerCreditService.parseMonetaryToCents('1500')).toBe(150000);
      expect(CustomerCreditService.parseMonetaryToCents('-25.75')).toBe(-2575);
      expect(CustomerCreditService.parseMonetaryToCents(-50.00)).toBe(-5000);
      expect(CustomerCreditService.toCurrency(10050)).toBe(100.50);
    });

    it('should correctly perform calendar-day additions in Africa/Nairobi across month boundaries', () => {
      // 2026-11-24 + 30 calendar days -> 2026-12-24
      const result = CustomerCreditService.addCalendarDays(2026, 11, 24, 30);
      expect(result).toBe('2026-12-24');

      // 2026-01-31 + 1 calendar day -> 2026-02-01
      const janResult = CustomerCreditService.addCalendarDays(2026, 1, 31, 1);
      expect(janResult).toBe('2026-02-01');
    });

    it('should strictly reject malformed, non-string, or non-calendar dates without silent JS normalization', () => {
      // Non-strings (null, undefined, numbers, booleans, objects)
      expect(() => CustomerCreditService.validateAndParseCalendarDate(null)).toThrow(/must be a string/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate(undefined)).toThrow(/must be a string/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate(12345)).toThrow(/must be a string/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate(true)).toThrow(/must be a string/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate(false)).toThrow(/must be a string/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate({})).toThrow(/must be a string/);

      // Empty string and whitespace-only
      expect(() => CustomerCreditService.validateAndParseCalendarDate('')).toThrow(/must be formatted as YYYY-MM-DD/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('   ')).toThrow(/must be formatted as YYYY-MM-DD/);

      // Surrounding whitespace (reject rather than silently trimming)
      expect(() => CustomerCreditService.validateAndParseCalendarDate(' 2026-12-01')).toThrow(/must be formatted as YYYY-MM-DD/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-12-01 ')).toThrow(/must be formatted as YYYY-MM-DD/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate(' 2026-12-01 ')).toThrow(/must be formatted as YYYY-MM-DD/);

      // Formatting variations
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026/12/31')).toThrow(/must be formatted as YYYY-MM-DD/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('31-12-2026')).toThrow(/must be formatted as YYYY-MM-DD/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-1-1')).toThrow(/must be formatted as YYYY-MM-DD/);

      // Impossible calendar dates
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-02-31')).toThrow(/invalid calendar day/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-13-01')).toThrow(/invalid calendar month/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-00-15')).toThrow(/invalid calendar month/);
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2026-04-31')).toThrow(/invalid calendar day/);
    });

    it('should successfully parse valid calendar dates in exact YYYY-MM-DD format', () => {
      const valid = CustomerCreditService.validateAndParseCalendarDate('2026-12-25');
      expect(valid).toEqual({
        dateStr: '2026-12-25',
        year: 2026,
        month: 12,
        day: 25
      });
    });

    it('should accurately validate leap-year Gregorian calendar cases', () => {
      // 2024 is a leap year -> Feb 29 is valid
      const leapValid = CustomerCreditService.validateAndParseCalendarDate('2024-02-29');
      expect(leapValid).toEqual({ dateStr: '2024-02-29', year: 2024, month: 2, day: 29 });

      // 2025 is not a leap year -> Feb 29 is invalid
      expect(() => CustomerCreditService.validateAndParseCalendarDate('2025-02-29')).toThrow(/invalid calendar day/);

      // 2000 was a leap century year -> Feb 29 is valid
      const centuryLeap = CustomerCreditService.validateAndParseCalendarDate('2000-02-29');
      expect(centuryLeap).toEqual({ dateStr: '2000-02-29', year: 2000, month: 2, day: 29 });

      // 1900 was not a leap year -> Feb 29 is invalid
      expect(() => CustomerCreditService.validateAndParseCalendarDate('1900-02-29')).toThrow(/invalid calendar day/);
    });
  });
});
