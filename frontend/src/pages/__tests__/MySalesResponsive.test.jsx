import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../MySales.jsx'), 'utf8');

test('stacks the My Sales heading and controls on narrow screens', () => {
  expect(source).toContain('flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between');
  expect(source).toContain('flex w-full items-center gap-2 sm:w-auto sm:gap-3');
  expect(source).toContain('flex-1 items-center justify-center');
  expect(source).toContain('shrink-0 rounded-lg shadow-sm');
});

test('provides touch-sized refresh and pagination controls', () => {
  expect(source).toContain('min-h-11 min-w-11 items-center justify-center');
  expect(source).toContain('onClick={handleRefresh}');
  expect(source).toContain('onClick={() => handlePageChange(currentPage - 1)}');
  expect(source).toContain('onClick={() => handlePageChange(currentPage + 1)}');
});

test('preserves sales table readability through horizontal scrolling', () => {
  expect(source).toContain('overflow-x-auto');
  expect(source).toContain('min-w-[900px] divide-y divide-border-default');
  expect(source).toContain('{isAdmin && <th');
});

test('preserves existing sale loading, empty state, and detail modal wiring', () => {
  expect(source).toContain('No sales found');
  expect(source).toContain('fetchSales(currentPage)');
  expect(source).toContain('<SaleDetailModal');
  expect(source).toContain('onClose={handleCloseModal}');
});
