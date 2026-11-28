/**
 * Reusable date validation and parsing utility for database queries.
 */

const NAIROBI_TIMEZONE = 'Africa/Nairobi';
const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;

/**
 * Extracts calendar date components (YYYY, MM, DD, dateStr) in Africa/Nairobi (UTC+03:00).
 */
const getNairobiDateParts = (date = new Date()) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: NAIROBI_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const dateStr = formatter.format(date);
  const [year, month, day] = dateStr.split('-').map(Number);
  return { dateStr, year, month, day };
};

/**
 * Resolves the start of a calendar day (00:00:00.000 Africa/Nairobi) as a UTC Date.
 * When passed a YYYY-MM-DD string, interprets it directly as a Nairobi calendar date.
 */
const nairobiStartOfDay = (val = new Date()) => {
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0) - NAIROBI_OFFSET_MS);
    }
  }
  const date = val instanceof Date ? val : parseDate(val, new Date());
  const parts = getNairobiDateParts(date);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0) - NAIROBI_OFFSET_MS);
};

/**
 * Resolves the end of a calendar day (23:59:59.999 Africa/Nairobi) as a UTC Date.
 * When passed a YYYY-MM-DD string, interprets it directly as a Nairobi calendar date.
 */
const nairobiEndOfDay = (val = new Date()) => {
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    const [y, m, d] = val.trim().split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - NAIROBI_OFFSET_MS);
  }
  const date = val instanceof Date ? val : parseDate(val, new Date());
  const parts = getNairobiDateParts(date);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999) - NAIROBI_OFFSET_MS);
};

/**
 * Resolves [start, end] bounds anchored to Africa/Nairobi calendar days.
 * Prefer raw calendar strings when available (before UTC parsing shifted date-only strings).
 */
const resolveNairobiRange = (startVal, endVal, fallbackStart = null, fallbackEnd = null) => {
  const s = startVal ? nairobiStartOfDay(startVal) : fallbackStart;
  const e = endVal ? nairobiEndOfDay(endVal) : fallbackEnd;
  return [s, e];
};

const parseDate = (val, fallback = null) => {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }

  // Handle Date instance
  if (val instanceof Date) {
    if (isNaN(val.getTime())) {
      throw new Error(`Invalid Date instance: ${val}`);
    }
    return val;
  }

  // Handle strings
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'undefined' || lower === 'null' || lower === 'invalid date' || lower === 'nan') {
      if (fallback !== null) {
        console.warn(`[dateUtils] Received invalid date string "${val}". Falling back to:`, fallback);
        return fallback;
      }
      throw new Error(`Invalid date string: "${val}"`);
    }

    const date = new Date(val);
    if (isNaN(date.getTime())) {
      if (fallback !== null) {
        console.warn(`[dateUtils] Failed to parse date string "${val}". Falling back to:`, fallback);
        return fallback;
      }
      throw new Error(`Invalid date format: "${val}"`);
    }
    return date;
  }

  // Handle numbers (timestamps)
  if (typeof val === 'number') {
    const date = new Date(val);
    if (isNaN(date.getTime())) {
      if (fallback !== null) {
        return fallback;
      }
      throw new Error(`Invalid timestamp: ${val}`);
    }
    return date;
  }

  if (fallback !== null) {
    return fallback;
  }
  throw new Error(`Unsupported date type: ${typeof val}`);
};

const isValidDate = (date) => {
  return date instanceof Date && !isNaN(date.getTime());
};

const assertValidBounds = (bounds) => {
  if (!Array.isArray(bounds) || bounds.length !== 2) {
    throw new Error('Op.between values must be an array of length 2');
  }
  const [start, end] = bounds;
  if (!isValidDate(start)) {
    throw new Error(`Invalid start date bound: ${start}`);
  }
  if (!isValidDate(end)) {
    throw new Error(`Invalid end date bound: ${end}`);
  }
};

module.exports = {
  NAIROBI_TIMEZONE,
  parseDate,
  isValidDate,
  assertValidBounds,
  getNairobiDateParts,
  nairobiStartOfDay,
  nairobiEndOfDay,
  resolveNairobiRange
};
