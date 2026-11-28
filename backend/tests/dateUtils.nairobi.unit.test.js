const {
  NAIROBI_TIMEZONE,
  getNairobiDateParts,
  nairobiStartOfDay,
  nairobiEndOfDay,
  resolveNairobiRange
} = require('../src/utils/dateUtils');

describe('dateUtils Africa/Nairobi helpers', () => {
  test('NAIROBI_TIMEZONE constant is Africa/Nairobi', () => {
    expect(NAIROBI_TIMEZONE).toBe('Africa/Nairobi');
  });

  test('getNairobiDateParts shifts UTC instants cleanly across midnight EAT (UTC+03:00)', () => {
    // 2026-11-27T20:59:59.999Z is 23:59:59.999 in Nairobi on Nov 27
    const beforeMidnightNairobi = new Date('2026-11-27T20:59:59.999Z');
    expect(getNairobiDateParts(beforeMidnightNairobi)).toEqual({
      dateStr: '2026-11-27',
      year: 2026,
      month: 11,
      day: 27
    });

    // 2026-11-27T21:00:00.000Z is 00:00:00.000 in Nairobi on Nov 28
    const atMidnightNairobi = new Date('2026-11-27T21:00:00.000Z');
    expect(getNairobiDateParts(atMidnightNairobi)).toEqual({
      dateStr: '2026-11-28',
      year: 2026,
      month: 11,
      day: 28
    });
  });

  test('nairobiStartOfDay and nairobiEndOfDay anchor YYYY-MM-DD directly to Nairobi calendar bounds', () => {
    const start = nairobiStartOfDay('2026-11-28');
    const end = nairobiEndOfDay('2026-11-28');

    expect(start.toISOString()).toBe('2026-11-27T21:00:00.000Z');
    expect(end.toISOString()).toBe('2026-11-28T20:59:59.999Z');
    expect(end.getTime() - start.getTime()).toBe(24 * 60 * 60 * 1000 - 1);
  });

  test('nairobiStartOfDay/EndOfDay handle Date instances near UTC/Nairobi day split', () => {
    const nairobiMorning = new Date('2026-11-27T22:30:00.000Z'); // 2026-11-28 01:30 EAT
    expect(nairobiStartOfDay(nairobiMorning).toISOString()).toBe('2026-11-27T21:00:00.000Z');
    expect(nairobiEndOfDay(nairobiMorning).toISOString()).toBe('2026-11-28T20:59:59.999Z');
  });

  test('resolveNairobiRange returns Nairobi day bounds and preserves fallbacks for omitted bounds', () => {
    const fallbackS = new Date('2026-11-01T00:00:00.000Z');
    const fallbackE = new Date('2026-11-30T23:59:59.999Z');

    const [s, e] = resolveNairobiRange('2026-11-10', '2026-11-12', fallbackS, fallbackE);
    expect(s.toISOString()).toBe('2026-11-09T21:00:00.000Z');
    expect(e.toISOString()).toBe('2026-11-12T20:59:59.999Z');

    const [sOnly, eDefault] = resolveNairobiRange(null, '', fallbackS, fallbackE);
    expect(sOnly).toBe(fallbackS);
    expect(eDefault).toBe(fallbackE);
  });
});
