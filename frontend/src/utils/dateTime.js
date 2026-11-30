export const SHOP_TIMEZONE = 'Africa/Nairobi';

/**
 * Full date + time pinned to Africa/Nairobi, e.g. "2026-10-24 17:30"
 * Ambiguity-free ISO-like presentation for thermal receipts.
 *
 * @param {Date|string|number} dateString
 * @returns {string} Formatted date and time
 */
export function formatDateTime(dateString) {
  if (!dateString) return '';
  const d = dateString instanceof Date ? dateString : new Date(dateString);
  if (Number.isNaN(d.getTime())) return '';

  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: SHOP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/**
 * Format date for display in Africa/Nairobi timezone
 */
export function formatDate(dateString) {
  if (!dateString) return '';
  return new Date(dateString).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: SHOP_TIMEZONE,
  });
}

/**
 * Extracts normalized YYYY-MM-DD calendar date in Africa/Nairobi.
 * Strictly avoids browser-local timezone shifting or UTC timestamp mismatch.
 *
 * @param {Date|string|number} dateVal
 * @returns {string|null} YYYY-MM-DD string or null if invalid/missing
 */
export function getNairobiDateString(dateVal) {
  if (!dateVal) return null;

  // If passed a string starting with YYYY-MM-DD, strictly validate calendar components
  // to prevent JavaScript from rolling over impossible dates (e.g. 2026-02-31 -> 2026-03-03)
  if (typeof dateVal === 'string') {
    const trimmed = dateVal.trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10);
      const day = parseInt(match[3], 10);
      if (month < 1 || month > 12) return null;
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
      const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
      if (day < 1 || day > daysInMonth) return null;
    }
  }

  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (Number.isNaN(d.getTime())) return null;

  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: SHOP_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(d);
  } catch (err) {
    return null;
  }
}

/**
 * Determines whether a credit sale invoice is overdue in Africa/Nairobi.
 *
 * Business calendar date rules:
 * - An invoice due today in Nairobi is NOT overdue during that calendar day.
 * - An invoice becomes overdue only after the Nairobi calendar date advances beyond creditDueDate.
 * - Completed/settled invoices are never overdue.
 * - Missing or invalid due dates return false (fail-safe).
 * - Accepts an optional injectable 'now' Date/string for deterministic testing.
 *
 * @param {string|Date} creditDueDate
 * @param {string} paymentStatus
 * @param {Date|string|number} [now=new Date()]
 * @returns {boolean}
 */
export function isCreditSaleOverdue(creditDueDate, paymentStatus, now = new Date()) {
  if (!creditDueDate) return false;
  if (paymentStatus === 'completed') return false;

  const dueStr = getNairobiDateString(creditDueDate);
  if (!dueStr) return false;

  const todayStr = getNairobiDateString(now);
  if (!todayStr) return false;

  return todayStr > dueStr;
}
