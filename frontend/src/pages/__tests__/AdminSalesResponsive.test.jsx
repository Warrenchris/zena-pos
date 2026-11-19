import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../AdminSales.jsx'), 'utf8');

test('stacks the sales heading and primary actions on narrow screens', () => {
  expect(source).toContain('flex flex-col gap-4 sm:flex-row sm:justify-between sm:items-center');
  expect(source).toContain('flex w-full flex-col gap-2 sm:w-auto sm:flex-row');
  expect(source).toContain('min-h-11 w-full justify-center');
});

test('keeps the filters panel compact on mobile and the sales table readable', () => {
  expect(source).toContain('shadow-floating p-4 sm:p-6');
  expect(source).toContain('grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4');
  expect(source).toContain('min-w-[1050px] divide-y divide-border-default');
  expect(source).toContain('overflow-x-auto');
});

test('provides touch-friendly pagination without changing page navigation', () => {
  expect(source).toContain('flex flex-col gap-3 border-t border-border-default sm:px-6 sm:flex-row');
  expect(source).toContain('min-h-11 relative inline-flex items-center justify-center');
  expect(source).toContain('setCurrentPage(currentPage - 1)');
  expect(source).toContain('setCurrentPage(currentPage + 1)');
});

test('leaves sale actions and the quick-sale POS integration unchanged', () => {
  expect(source).toContain('title="View Details"');
  expect(source).toContain('title="Print Receipt"');
  expect(source).toContain('<POSModal');
  expect(source).toContain('onClose={() => setShowPOSModal(false)}');
});
