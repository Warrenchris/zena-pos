import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../Invoices.jsx'), 'utf8');

test('keeps the invoice detail drawer inside narrow viewports with independent content scrolling', () => {
  expect(source).toContain('pl-0 sm:pl-10');
  expect(source).toContain('w-screen max-w-full sm:max-w-md');
  expect(source).toContain('flex h-full min-h-0 flex-col overflow-hidden');
  expect(source).toContain('min-h-0 flex-1 overflow-y-auto overscroll-contain');
  expect(source).toContain('grid grid-cols-1 min-[420px]:grid-cols-2');
});

test('allows invoice metadata, line items, and totals to wrap on mobile', () => {
  expect(source).toContain('break-words text-h3');
  expect(source).toContain('break-words text-body font-semibold');
  expect(source).toContain('break-words font-semibold text-text-primary');
  expect(source).toContain('flex flex-col items-start gap-2');
  expect(source).toContain('max-w-full break-words font-bold text-primary');
  expect(source).toContain('flex flex-wrap items-center justify-between gap-2');
});

test('stacks create-invoice actions and preserves touch-friendly controls', () => {
  expect(source).toContain('flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end');
  expect(source).toContain('w-full sm:w-auto min-h-[44px]');
  expect(source).toContain('w-full min-h-[44px] px-3.5 py-2.5');
  expect(source).toContain('await invoicesAPI.create({ saleId: selectedSale })');
});
