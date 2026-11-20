import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../Settings.jsx'), 'utf8');

test('provides mobile section picker with quick jump and touch-friendly desktop sidebar', () => {
  expect(source).toContain('hidden lg:block w-64');
  expect(source).toContain('block lg:hidden border-b border-border-default');
  expect(source).toContain('aria-label="Previous Section"');
  expect(source).toContain('aria-label="Next Section"');
  expect(source).toContain('aria-label="Browse All Settings Sections"');
  expect(source).toContain('min-w-0 flex-1 p-4 sm:p-6 lg:p-8');
});

test('stacks settings footer actions and preserves their existing handlers', () => {
  expect(source).toContain('w-full sm:w-auto min-h-11 px-4');
  expect(source).toContain('w-full sm:w-auto min-h-11 px-5');
  expect(source).toContain('flex flex-col-reverse sm:flex-row items-stretch sm:items-center gap-3 self-stretch');
  expect(source).toContain('onClick={handleSave}');
  expect(source).toContain('setFormData(settings)');
  expect(source).toContain('onClick={() => setShowResetConfirm(true)}');
});

test('bounds the reset confirmation dialog and stacks touch-friendly actions', () => {
  expect(source).toContain('max-h-[calc(100dvh-1.5rem)] overflow-y-auto overscroll-contain');
  expect(source).toContain('flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-center gap-3 mt-6');
  expect(source).toContain('onClick={handleReset}');
  expect(source).toContain('onClick={() => setShowResetConfirm(false)}');
});

test('retains the receipt tab integration without changing receipt or printer behavior', () => {
  expect(source).toContain("const renderReceiptSettings = () => (");
  expect(source).toContain('<PrinterSettingsPanel />');
  expect(source).toContain("case 'receipt':");
  expect(source).toContain('print');
});
