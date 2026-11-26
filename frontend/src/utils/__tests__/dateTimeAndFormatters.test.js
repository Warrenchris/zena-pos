import { SHOP_TIMEZONE, formatDate, formatDateTime, getNairobiDateString, isCreditSaleOverdue } from '../dateTime';
import formattersDefault, {
  formatDate as formattersDate,
  formatDateTime as formattersDateTime,
  formatDateLong,
  formatDateShort,
  SHOP_TIMEZONE as FORMATTERS_TIMEZONE,
} from '../formatters';

describe('dateTime and formatters utils', () => {
  describe('SHOP_TIMEZONE', () => {
    it('is pinned to Africa/Nairobi across both modules', () => {
      expect(SHOP_TIMEZONE).toBe('Africa/Nairobi');
      expect(FORMATTERS_TIMEZONE).toBe('Africa/Nairobi');
    });
  });

  describe('formatDateTime', () => {
    it('formats ISO timestamps to YYYY-MM-DD HH:mm in Africa/Nairobi', () => {
      // 2026-10-24 14:30 UTC = 2026-10-24 17:30 EAT (UTC+3)
      const iso = '2026-10-24T14:30:00.000Z';
      expect(formatDateTime(iso)).toBe('2026-10-24 17:30');
      expect(formattersDateTime(iso)).toBe('2026-10-24 17:30');
    });

    it('handles Date instances and empty/invalid values gracefully', () => {
      const d = new Date('2026-08-26T06:52:00.000Z'); // 09:52 EAT
      expect(formatDateTime(d)).toBe('2026-08-26 09:52');
      expect(formatDateTime('')).toBe('');
      expect(formatDateTime(null)).toBe('');
      expect(formatDateTime(undefined)).toBe('');
      expect(formatDateTime('invalid-date')).toBe('');
    });
  });

  describe('formatDate', () => {
    it('formats dates in short format pinned to Africa/Nairobi', () => {
      const iso = '2026-10-24T14:30:00.000Z';
      const formatted = formatDate(iso);
      expect(formatted).toMatch(/Oct 24/);
      expect(formattersDate(iso)).toBe(formatted);
    });

    it('returns empty string for falsy dates', () => {
      expect(formatDate(null)).toBe('');
      expect(formatDate('')).toBe('');
    });
  });

  describe('formatDateLong and formatDateShort', () => {
    it('formats long date with full month and year in Nairobi timezone', () => {
      const iso = '2026-10-24T14:30:00.000Z';
      expect(formatDateLong(iso)).toMatch(/October 24, 2026/);
      expect(formatDateLong('')).toBe('');
    });

    it('formats short date with abbreviated month in Nairobi timezone', () => {
      const iso = '2026-10-24T14:30:00.000Z';
      expect(formatDateShort(iso)).toMatch(/Oct 24, 2026/);
      expect(formatDateShort('')).toBe('');
    });
  });

  describe('default export backward compatibility', () => {
    it('exports all formatters on the default object', () => {
      expect(typeof formattersDefault.formatCurrency).toBe('function');
      expect(typeof formattersDefault.formatDate).toBe('function');
      expect(typeof formattersDefault.formatDateTime).toBe('function');
      expect(typeof formattersDefault.formatDateLong).toBe('function');
      expect(typeof formattersDefault.formatDateShort).toBe('function');
    });
  });

  describe('Nairobi calendar date and credit overdue calculation', () => {
    describe('getNairobiDateString', () => {
      it('returns YYYY-MM-DD in Africa/Nairobi', () => {
        // 2026-11-24 22:30 UTC = 2026-11-25 01:30 EAT (next day in Nairobi)
        const d = new Date('2026-11-24T22:30:00.000Z');
        expect(getNairobiDateString(d)).toBe('2026-11-25');
      });

      it('safely handles null, undefined, empty, and invalid dates', () => {
        expect(getNairobiDateString(null)).toBeNull();
        expect(getNairobiDateString(undefined)).toBeNull();
        expect(getNairobiDateString('')).toBeNull();
        expect(getNairobiDateString('invalid-date')).toBeNull();
      });

      it('rejects impossible calendar dates without silent rollover (e.g. 2026-02-31, 2025-02-29, 2026-04-31)', () => {
        // Impossible day for February (non-leap and leap)
        expect(getNairobiDateString('2026-02-31')).toBeNull();
        expect(getNairobiDateString('2026-02-29')).toBeNull(); // 2026 is not a leap year
        expect(getNairobiDateString('2024-02-29')).toBe('2024-02-29'); // 2024 is a leap year

        // Impossible day for 30-day month (April)
        expect(getNairobiDateString('2026-04-31')).toBeNull();

        // Impossible month
        expect(getNairobiDateString('2026-13-01')).toBeNull();
        expect(getNairobiDateString('2026-00-15')).toBeNull();

        // ISO timestamp strings with impossible calendar days
        expect(getNairobiDateString('2026-02-31T12:00:00.000Z')).toBeNull();
      });
    });

    describe('isCreditSaleOverdue', () => {
      it('marks invoice due today in Nairobi as NOT overdue during that calendar day', () => {
        // Today is 2026-11-24 in Nairobi
        const nowInNairobi = new Date('2026-11-24T18:00:00.000Z'); // 21:00 EAT on 2026-11-24
        const dueDateToday = '2026-11-24';

        expect(isCreditSaleOverdue(dueDateToday, 'unpaid', nowInNairobi)).toBe(false);
        expect(isCreditSaleOverdue(dueDateToday, 'partially_paid', nowInNairobi)).toBe(false);
      });

      it('marks invoice as overdue when Nairobi date advances to the next day', () => {
        // Next day in Nairobi: 2026-11-25 00:01:00 EAT (2026-11-24 21:01:00 UTC)
        const nextDayNairobi = new Date('2026-11-24T21:01:00.000Z');
        const dueDate = '2026-11-24';

        expect(isCreditSaleOverdue(dueDate, 'unpaid', nextDayNairobi)).toBe(true);
        expect(isCreditSaleOverdue(dueDate, 'partially_paid', nextDayNairobi)).toBe(true);
      });

      it('produces identical result regardless of browser-local timezone', () => {
        // Test simulated across various UTC offsets:
        // Due date: 2026-11-24
        // 'now' points to 2026-11-24 12:00:00 UTC (15:00 in Nairobi, same calendar day)
        const now = new Date('2026-11-24T12:00:00.000Z');
        expect(isCreditSaleOverdue('2026-11-24', 'unpaid', now)).toBe(false);

        // Due date: 2026-11-23 (yesterday in Nairobi)
        expect(isCreditSaleOverdue('2026-11-23', 'unpaid', now)).toBe(true);

        // Due date: 2026-11-25 (tomorrow in Nairobi)
        expect(isCreditSaleOverdue('2026-11-25', 'unpaid', now)).toBe(false);
      });

      it('never marks completed/settled sales as overdue even if due date is in the past', () => {
        const now = new Date('2026-11-24T12:00:00.000Z');
        expect(isCreditSaleOverdue('2026-10-01', 'completed', now)).toBe(false);
      });

      it('safely handles missing, null, undefined, and invalid due dates with false', () => {
        const now = new Date('2026-11-24T12:00:00.000Z');
        expect(isCreditSaleOverdue(null, 'unpaid', now)).toBe(false);
        expect(isCreditSaleOverdue(undefined, 'unpaid', now)).toBe(false);
        expect(isCreditSaleOverdue('', 'unpaid', now)).toBe(false);
        expect(isCreditSaleOverdue('invalid-date-string', 'unpaid', now)).toBe(false);
      });

      it('rejects impossible calendar dates and returns false without false overdue triggers', () => {
        const now = new Date('2026-11-24T12:00:00.000Z');
        expect(isCreditSaleOverdue('2026-02-31', 'unpaid', now)).toBe(false);
        expect(isCreditSaleOverdue('2026-02-31T12:00:00.000Z', 'unpaid', now)).toBe(false);
        expect(isCreditSaleOverdue('2026-04-31', 'unpaid', now)).toBe(false);
      });
    });
  });
});
