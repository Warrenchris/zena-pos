import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import CustomerDetailsCard from '../CustomerDetailsCard';
import { customersAPI } from '../../services/api';
import api from '../../services/api';
import { generatePDF } from '../../utils/documentGenerator';
import { generateExcel } from '../../utils/excelGenerator';
import { downloadCSV } from '../../utils/csv';

const mockNavigate = jest.fn();
const mockHasPermission = jest.fn(() => true);
jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate
}));

jest.mock('react-redux', () => ({
  useSelector: (selector) => selector({ auth: {}, settings: {}, shop: {} })
}));

jest.mock('../../utils/documentGenerator', () => ({ generatePDF: jest.fn().mockResolvedValue({ success: true }) }));
jest.mock('../../utils/excelGenerator', () => ({ generateExcel: jest.fn().mockResolvedValue({ success: true }) }));
jest.mock('../../utils/csv', () => ({ downloadCSV: jest.fn().mockReturnValue({ success: true }) }));

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn()
  },
  customersAPI: {
    getCreditAccount: jest.fn(),
    initializeCreditAccount: jest.fn(),
    updateCreditTerms: jest.fn(),
    getCreditSales: jest.fn(),
    getCreditStatement: jest.fn(),
    getCreditRepayments: jest.fn(),
    allocateCreditRepayment: jest.fn(),
    recordCreditRepayment: jest.fn(),
    claimMpesaCreditRepayment: jest.fn(),
    lookupMpesaCreditRepayment: jest.fn(),
    writeOffCreditAccount: jest.fn()
  }
}));

jest.mock('../../hooks/usePermissions', () => ({
  usePermissions: () => ({ hasPermission: mockHasPermission })
}));

jest.mock('../../hooks/useCurrency', () => () => ({
  format: (value) => `KES ${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  getCode: () => ({ symbol: 'KSh' })
}));

const mockCustomer = {
  id: 42,
  name: 'Grace Muthoni',
  email: 'grace@example.com',
  phone: '+254711000001',
  location: 'Westlands, Nairobi',
  loyaltyPoints: 120,
  createdAt: '2026-01-15T08:00:00.000Z',
  totalPurchases: 15400
};

const mockCreditAccountActive = {
  id: 10,
  customerId: 42,
  organizationId: 1,
  creditLimit: 50000.00,
  currentBalance: 3200.00,
  availableCredit: 46800.00,
  status: 'active',
  paymentTermsDays: 30,
  notes: 'VIP credit account'
};

const mockCreditSalesResponse = {
  success: true,
  sales: [
    {
      id: 101,
      invoiceNumber: 'INV-00101',
      receiptNumber: 'R-ABCD-000101',
      createdAt: '2026-11-10T10:00:00.000Z',
      creditDueDate: '2026-12-10T10:00:00.000Z',
      total: 2000.00,
      amountPaid: 0.00,
      amountDue: 2000.00,
      paymentStatus: 'unpaid',
      paymentMethod: 'credit',
      cashierName: 'Cashier Alice',
      shop: { id: 1, name: 'Westlands Branch' }
    },
    {
      id: 102,
      invoiceNumber: 'INV-00102',
      receiptNumber: 'R-ABCD-000102',
      createdAt: '2026-10-01T14:30:00.000Z',
      creditDueDate: '2026-10-31T14:30:00.000Z', // Past date -> Overdue
      total: 1500.00,
      amountPaid: 300.00,
      amountDue: 1200.00,
      paymentStatus: 'partially_paid',
      paymentMethod: 'split',
      cashierName: 'Cashier Bob',
      shop: { id: 2, name: 'Kilimani Branch' }
    }
  ],
  pagination: {
    total: 2,
    page: 1,
    limit: 5,
    totalPages: 1
  },
  summary: {
    totalOutstanding: 3200.00,
    totalSalesCount: 2
  }
};

describe('CustomerDetailsCard: Credit Account Overview & Invoices (Gate 1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasPermission.mockReturnValue(true);

    // Default mock responses
    api.get.mockImplementation((url) => {
      if (url.includes('/api/customers/42')) {
        return Promise.resolve({
          data: {
            customer: mockCustomer,
            stats: {
              totalSpend: 15400,
              totalOrders: 6,
              averageOrderValue: 2566.67,
              firstOrderDate: '2026-01-15T08:00:00.000Z',
              lastOrderDate: '2026-11-10T10:00:00.000Z'
            },
            orderHistory: [],
            pagination: { currentPage: 1, totalPages: 1, totalOrders: 0 },
            favorites: []
          }
        });
      }
      return Promise.reject(new Error(`Unhandled GET: ${url}`));
    });

    customersAPI.getCreditAccount.mockResolvedValue({
      data: { success: true, account: mockCreditAccountActive }
    });

    customersAPI.getCreditSales.mockResolvedValue({
      data: mockCreditSalesResponse
    });
    customersAPI.getCreditRepayments.mockResolvedValue({
      data: { success: true, payments: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } }
    });
    customersAPI.allocateCreditRepayment.mockResolvedValue({ data: { success: true } });
  });

  it('opens the customer statement and loads the authorized ledger statement', async () => {
    customersAPI.getCreditStatement.mockResolvedValue({
      data: {
        success: true,
        statement: {
          customer: { id: 42, name: 'Grace Muthoni', email: 'grace@example.com', phone: '+254711000001' },
          account: { status: 'active', creditLimit: 50000, currentBalance: 3200, paymentTermsDays: 30 },
          scope: { type: 'organization', isOrgWide: true, shops: [{ id: 1, name: 'Westlands Branch' }] },
          period: { from: '2026-11-01', toExclusive: '2026-12-01' },
          summary: { transactionCount: 0, totalDebits: 0, totalCredits: 0, netMovement: 0, openingBalance: 0, closingBalance: 0 },
          transactions: []
        }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);
    fireEvent.click(await screen.findByRole('button', { name: /Customer Statement/i }));

    expect(await screen.findByRole('heading', { name: /Customer statement/i })).toBeInTheDocument();
    expect(await screen.findByText(/No credit ledger transactions were recorded in this period/i)).toBeInTheDocument();
    expect(customersAPI.getCreditStatement).toHaveBeenCalledWith(42, expect.objectContaining({ from: expect.any(String), to: expect.any(String) }));
    expect(screen.getByText(/No credit ledger transactions were recorded in this period/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /PDF/i }));
    await waitFor(() => expect(generatePDF).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /Excel/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Excel/i }));
    await waitFor(() => expect(generateExcel).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /CSV/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /CSV/i }));
    expect(downloadCSV).toHaveBeenCalledTimes(1);
    const printSpy = jest.spyOn(window, 'print').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: /Print/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);
    printSpy.mockRestore();
  });

  it('looks up a confirmed C2B receipt before claiming it and never accepts a client-supplied amount', async () => {
    customersAPI.lookupMpesaCreditRepayment.mockResolvedValue({
      data: {
        success: true,
        payment: {
          transactionId: 'QGH7XYZ123',
          amount: 750,
          msisdn: '254700000000',
          billRefNumber: 'CREDIT-01',
          receivedAt: '2026-11-25T08:00:00.000Z'
        }
      }
    });
    customersAPI.claimMpesaCreditRepayment.mockResolvedValue({
      data: {
        success: true,
        receipt: {
          receiptNumber: 'CRP-9002',
          paymentId: 9002,
          customerId: 42,
          amount: 750,
          paymentMethod: 'mpesa',
          paymentReference: 'QGH7XYZ123',
          paidAt: '2026-11-25T08:00:00.000Z',
          status: 'completed'
        },
        previousBalance: 3200,
        newBalance: 2450
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);
    fireEvent.click(await screen.findByRole('button', { name: /Claim M-Pesa Repayment/i }));
    fireEvent.change(screen.getByLabelText(/M-Pesa receipt code/i), { target: { value: 'qgh7xyz123' } });
    fireEvent.click(screen.getByRole('button', { name: /Find Confirmed Payment/i }));

    await waitFor(() => {
      expect(customersAPI.lookupMpesaCreditRepayment).toHaveBeenCalledWith(42, 'QGH7XYZ123');
    });
    expect(await screen.findByText(/Confirmed payment found/i)).toBeInTheDocument();
    expect(screen.getByText('KES 750.00')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Claim Verified Repayment/i }));

    await waitFor(() => {
      expect(customersAPI.claimMpesaCreditRepayment).toHaveBeenCalledWith(
        42,
        'QGH7XYZ123',
        { notes: null }
      );
    });
    expect(await screen.findByText('CRP-9002')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Amount received/i)).not.toBeInTheDocument();
  });

  it('records a cash repayment and displays a receipt without allocating it to invoices', async () => {
    customersAPI.recordCreditRepayment.mockResolvedValue({
      data: {
        success: true,
        receipt: {
          receiptNumber: 'CRP-9001',
          paymentId: 9001,
          customerId: 42,
          customerName: 'Grace Muthoni',
          amount: 1000,
          paymentMethod: 'cash',
          paymentReference: 'CASH-001',
          paidAt: '2026-11-25T08:00:00.000Z',
          status: 'completed'
        },
        previousBalance: 3200,
        newBalance: 2200
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    const collectButton = await screen.findByRole('button', { name: /Record Cash Repayment/i });
    fireEvent.click(collectButton);

    fireEvent.change(screen.getByLabelText(/Amount received/i), { target: { value: '1000.00' } });
    fireEvent.change(screen.getByLabelText(/Cash receipt reference/i), { target: { value: 'CASH-001' } });
    fireEvent.click(screen.getByRole('button', { name: /Record Cash Payment/i }));

    await waitFor(() => {
      expect(customersAPI.recordCreditRepayment).toHaveBeenCalledWith(
        42,
        {
          amount: '1000.00',
          paymentMethod: 'cash',
          paymentReference: 'CASH-001',
          notes: null
        },
        expect.any(String)
      );
    });

    expect(await screen.findByText('CRP-9001')).toBeInTheDocument();
    expect(screen.getByText(/Balance after/i)).toBeInTheDocument();
    expect(screen.getByText('KES 2,200.00')).toBeInTheDocument();
  });

  it('shows repayment allocation status and runs FIFO allocation for authorized managers', async () => {
    customersAPI.getCreditRepayments.mockResolvedValue({
      data: {
        success: true,
        payments: [{
          id: 9002,
          amount: 1500,
          allocatedAmount: 500,
          unallocatedAmount: 1000,
          paymentMethod: 'cash',
          status: 'completed',
          paidAt: '2026-11-25T08:00:00.000Z',
          allocations: [{ id: 1, saleId: 101, allocatedAmount: 500 }]
        }]
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('CRP-9002')).toBeInTheDocument();
    expect(screen.getByText('Invoice #101: KES 500.00')).toBeInTheDocument();
    const allocateButton = screen.getByRole('button', { name: 'Allocate FIFO' });
    fireEvent.click(allocateButton);

    await waitFor(() => {
      expect(customersAPI.allocateCreditRepayment).toHaveBeenCalledWith(42, 9002);
    });
    expect(customersAPI.getCreditRepayments).toHaveBeenCalled();
  });

  it('does not expose cash repayment collection without the dedicated permission', async () => {
    mockHasPermission.mockImplementation((perm) => perm === 'credit.view');

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledWith(42);
    });

    expect(screen.queryByRole('button', { name: /Record Cash Repayment/i })).not.toBeInTheDocument();
  });

  it('renders customer credit badge in header and tab bar when balance > 0', async () => {
    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} />);

    // Wait for credit account to load
    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledWith(42);
    });

    // Check header due badge
    expect(await screen.findByText(/Due: KES 3,200.00/i)).toBeInTheDocument();

    // Check tab button exists with Credit Account label
    const creditTab = screen.getByRole('button', { name: /Credit Account/i });
    expect(creditTab).toBeInTheDocument();
  });

  it('switches to Credit Account tab and displays credit metric cards', async () => {
    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} />);

    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledWith(42);
    });

    // Click Credit Account tab
    const creditTab = screen.getByRole('button', { name: /Credit Account/i });
    fireEvent.click(creditTab);

    // Verify metric tiles
    expect(await screen.findByText('ACTIVE')).toBeInTheDocument();
    expect(screen.getByText(/Terms:/i)).toHaveTextContent('Terms: 30 days');
    expect(screen.getByText('Outstanding Debt')).toBeInTheDocument();
    expect(screen.getAllByText('KES 3,200.00').length).toBeGreaterThan(0);
    expect(screen.getByText('Available Credit')).toBeInTheDocument();
    expect(screen.getByText('KES 46,800.00')).toBeInTheDocument();
    expect(screen.getByText(/Limit: KES 50,000.00/i)).toBeInTheDocument();
    expect(screen.getByText('Open Invoices')).toBeInTheDocument();
  });

  it('renders outstanding credit sales table with due dates, amounts, and overdue status', async () => {
    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalledWith(42, { page: 1, limit: 5, status: 'outstanding' });
    });

    // Verify invoice numbers
    expect(await screen.findByText('INV-00101')).toBeInTheDocument();
    expect(screen.getByText('INV-00102')).toBeInTheDocument();

    // Verify branches
    expect(screen.getByText('Westlands Branch')).toBeInTheDocument();
    expect(screen.getByText('Kilimani Branch')).toBeInTheDocument();

    // Verify payment status badges
    expect(screen.getByText('UNPAID')).toBeInTheDocument();
    expect(screen.getByText('PARTIAL')).toBeInTheDocument();

    // Verify overdue tag on sale 102
    expect(screen.getByText('OVERDUE')).toBeInTheDocument();
  });

  it('displays empty state when customer has no credit account established', async () => {
    customersAPI.getCreditAccount.mockRejectedValueOnce({
      response: { status: 404, data: { error: 'Credit account not found' } }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledWith(42);
    });

    expect(await screen.findByText('No Credit Account Established')).toBeInTheDocument();
    expect(screen.getByText(/Credit accounts can be authorized and initialized by a store manager/i)).toBeInTheDocument();
  });

  it('displays empty state when customer has credit account but zero outstanding credit sales', async () => {
    customersAPI.getCreditSales.mockResolvedValueOnce({
      data: {
        success: true,
        sales: [],
        pagination: { total: 0, page: 1, limit: 5, totalPages: 1 },
        summary: { totalOutstanding: 0, totalSalesCount: 0 }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalledWith(42, { page: 1, limit: 5, status: 'outstanding' });
    });

    expect(await screen.findByText('No outstanding credit sales')).toBeInTheDocument();
    expect(screen.getByText(/This customer has no open unpaid or partially paid credit invoices/i)).toBeInTheDocument();
  });

  it('displays reconciliation notice when account ledger balance and open invoices disagree (Rule 4 safeguard)', async () => {
    // Ledger balance = 4000.00, Invoices sum = 3200.00
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: {
        success: true,
        account: {
          ...mockCreditAccountActive,
          currentBalance: 4000.00
        }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalled();
    });

    // Check discrepancy notice is displayed
    expect(await screen.findByText(/Reconciliation Notice:/i)).toBeInTheDocument();
    expect(screen.getByText(/Customer ledger balance \(KES 4,000.00\) differs from total open credit invoices \(KES 3,200.00\)/i)).toBeInTheDocument();
  });

  it('displays branch scope informational notice when user has branch-scoped visibility and amounts differ', async () => {
    // Ledger balance = 4000.00 (org-wide), Branch invoices sum = 3200.00 (branch only)
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: {
        success: true,
        account: {
          ...mockCreditAccountActive,
          currentBalance: 4000.00
        }
      }
    });

    customersAPI.getCreditSales.mockResolvedValueOnce({
      data: {
        ...mockCreditSalesResponse,
        summary: {
          totalOutstanding: 3200.00,
          totalSalesCount: 2,
          isOrgWide: false
        }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalled();
    });

    // Check branch scope notice is displayed
    expect(await screen.findByText(/Branch Scope Notice:/i)).toBeInTheDocument();
    expect(screen.getByText(/Outstanding invoices reflect your authorized branch records only \(KES 3,200.00\), while customer credit account balance is organization-wide \(KES 4,000.00\)/i)).toBeInTheDocument();

    // Verify reconciliation warning is NOT displayed
    expect(screen.queryByText(/Reconciliation Notice:/i)).not.toBeInTheDocument();
  });

  it('allows switching sales filter between Outstanding, All, and Settled', async () => {
    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await waitFor(() => {
      expect(screen.getByText('ACTIVE')).toBeInTheDocument();
    });

    // Click 'All Credit Sales'
    const allBtn = screen.getByRole('button', { name: /All Credit Sales/i });
    fireEvent.click(allBtn);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalledWith(42, { page: 1, limit: 5, status: 'all' });
    });

    // Click 'Settled'
    const settledBtn = screen.getByRole('button', { name: /Settled/i });
    fireEvent.click(settledBtn);

    await waitFor(() => {
      expect(customersAPI.getCreditSales).toHaveBeenCalledWith(42, { page: 1, limit: 5, status: 'completed' });
    });
  });

  it('displays error state with retry button if fetching credit account fails', async () => {
    customersAPI.getCreditAccount.mockRejectedValueOnce({
      response: { status: 500, data: { error: 'Database connection failed' } }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('Database connection failed')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: /Retry/i });
    expect(retryBtn).toBeInTheDocument();

    // Now mock success on retry
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: { success: true, account: mockCreditAccountActive }
    });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.queryByText('Database connection failed')).not.toBeInTheDocument();
    });
  });

  it('does not mark invoice due today in Nairobi as OVERDUE', async () => {
    const todayNairobiStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    customersAPI.getCreditSales.mockResolvedValueOnce({
      data: {
        success: true,
        sales: [
          {
            id: 201,
            invoiceNumber: 'INV-DUE-TODAY',
            receiptNumber: 'R-TODAY-000201',
            createdAt: new Date().toISOString(),
            creditDueDate: `${todayNairobiStr}T12:00:00.000Z`,
            total: 1000.00,
            amountPaid: 0.00,
            amountDue: 1000.00,
            paymentStatus: 'unpaid',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Westlands Branch' }
          }
        ],
        pagination: { total: 1, page: 1, limit: 5, totalPages: 1 },
        summary: { totalOutstanding: 1000.00, totalSalesCount: 1 }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('INV-DUE-TODAY')).toBeInTheDocument();
    expect(screen.queryByText('OVERDUE')).not.toBeInTheDocument();
  });

  it('safely handles missing or invalid due dates without showing false OVERDUE tag', async () => {
    customersAPI.getCreditSales.mockResolvedValueOnce({
      data: {
        success: true,
        sales: [
          {
            id: 202,
            invoiceNumber: 'INV-INVALID-DATE',
            receiptNumber: 'R-INV-000202',
            createdAt: new Date().toISOString(),
            creditDueDate: 'invalid-date-value',
            total: 500.00,
            amountPaid: 0.00,
            amountDue: 500.00,
            paymentStatus: 'unpaid',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Westlands Branch' }
          }
        ],
        pagination: { total: 1, page: 1, limit: 5, totalPages: 1 },
        summary: { totalOutstanding: 500.00, totalSalesCount: 1 }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('INV-INVALID-DATE')).toBeInTheDocument();
    expect(screen.getByText('N/A')).toBeInTheDocument();
    expect(screen.queryByText('OVERDUE')).not.toBeInTheDocument();
  });

  it('displays negative credit balance as Prepaid Credit and supports editing payment terms', async () => {
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: {
        success: true,
        account: {
          ...mockCreditAccountActive,
          currentBalance: -250.00,
          availableCredit: 50250.00,
          prepaidBalance: 250.00,
          isPrepaid: true
        }
      }
    });
    customersAPI.updateCreditTerms.mockResolvedValueOnce({
      data: {
        success: true,
        account: {
          ...mockCreditAccountActive,
          currentBalance: -250.00,
          availableCredit: 50250.00,
          paymentTermsDays: 45
        }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('Prepaid Credit')).toBeInTheDocument();
    expect(screen.getByText(/Prepaid: KES 250.00/i)).toBeInTheDocument();
    expect(screen.getByText('KES 50,250.00')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const termsInput = screen.getByLabelText(/Payment terms days/i);
    fireEvent.change(termsInput, { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(customersAPI.updateCreditTerms).toHaveBeenCalledWith(42, { paymentTermsDays: 45 });
    });
    expect(await screen.findByText(/45 days/)).toBeInTheDocument();
  });

  it('allows cash repayment and overpayment into Prepaid credit on a suspended account', async () => {
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: {
        success: true,
        account: {
          ...mockCreditAccountActive,
          status: 'suspended',
          currentBalance: 500.00
        }
      }
    });
    customersAPI.recordCreditRepayment.mockResolvedValueOnce({
      data: {
        success: true,
        receipt: {
          receiptNumber: 'CRP-9099',
          paymentId: 9099,
          customerId: 42,
          customerName: 'Grace Muthoni',
          amount: 800,
          paymentMethod: 'cash',
          paidAt: '2026-11-26T10:00:00.000Z',
          status: 'completed'
        },
        previousBalance: 500,
        newBalance: -300
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    const cashBtn = await screen.findByRole('button', { name: /Record Cash Repayment/i });
    fireEvent.click(cashBtn);

    expect(screen.getByText(/This credit account is suspended\. Repayments are accepted/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Amount received/i), { target: { value: '800.00' } });
    expect(screen.getByText(/KES 300\.00 will be held as Prepaid credit/i)).toBeInTheDocument();

    const submitBtn = screen.getByRole('button', { name: /Record Cash Payment/i });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    // Explicit confirmation is required before submitting an overpayment
    expect(customersAPI.recordCreditRepayment).not.toHaveBeenCalled();
    expect(await screen.findByText(/Confirm overpayment as Prepaid credit/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Confirm Overpayment & Record/i }));

    expect(await screen.findByText('CRP-9099')).toBeInTheDocument();
    expect(screen.getByText(/KES 300\.00 \(Prepaid credit\)/i)).toBeInTheDocument();
  });

  it('submits immediately without overpayment prompt when amount <= outstanding balance and rejects amounts above upper bound', async () => {
    customersAPI.recordCreditRepayment.mockResolvedValueOnce({
      data: {
        success: true,
        receipt: {
          receiptNumber: 'CRP-9100',
          paymentId: 9100,
          customerId: 42,
          customerName: 'Grace Muthoni',
          amount: 1000,
          paymentMethod: 'cash',
          paidAt: '2026-11-26T10:00:00.000Z',
          status: 'completed'
        },
        previousBalance: 3200,
        newBalance: 2200
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);
    fireEvent.click(await screen.findByRole('button', { name: /Record Cash Repayment/i }));

    const amountInput = screen.getByLabelText(/Amount received/i);
    fireEvent.change(amountInput, { target: { value: '100000000.00' } });
    expect(screen.getByText(/Repayment amount cannot exceed 99,999,999\.99\./i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Record Cash Payment/i })).toBeDisabled();

    fireEvent.change(amountInput, { target: { value: '1000.00' } });
    fireEvent.click(screen.getByRole('button', { name: /Record Cash Payment/i }));

    await waitFor(() => {
      expect(customersAPI.recordCreditRepayment).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/Confirm overpayment as Prepaid credit/i)).not.toBeInTheDocument();
    expect(await screen.findByText('CRP-9100')).toBeInTheDocument();
  });

  it('hides the Credit Account tab and skips all credit API fetches when user lacks credit.view', async () => {
    mockHasPermission.mockImplementation((perm) => perm !== 'credit.view');

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    await screen.findByText('Top Frequently Bought Items');
    expect(screen.queryByRole('button', { name: /Credit Account/i })).not.toBeInTheDocument();
    expect(customersAPI.getCreditAccount).not.toHaveBeenCalled();
    expect(customersAPI.getCreditSales).not.toHaveBeenCalled();
    expect(customersAPI.getCreditRepayments).not.toHaveBeenCalled();
  });

  it('authorizes a new credit account from empty state with validation, prepaid 0 limit, and 409 error handling', async () => {
    customersAPI.getCreditAccount.mockRejectedValueOnce({ response: { status: 404 } });
    mockHasPermission.mockImplementation((perm) => perm === 'credit.view' || perm === 'credit.limit.manage');

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    const openInitBtn = await screen.findByRole('button', { name: /Authorize Credit Account/i });
    fireEvent.click(openInitBtn);

    const dialog = await screen.findByRole('dialog', { name: /Authorize Credit Account/i });
    expect(dialog).toHaveTextContent('Grace Muthoni');
    expect(dialog).toHaveTextContent('+254711000001');
    expect(screen.getByText(/0 is allowed for prepaid only accounts/i)).toBeInTheDocument();

    // Validation checks: > max limit and invalid days
    fireEvent.change(screen.getByLabelText(/Credit Limit/i), { target: { value: '100000000.00' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Authorize Credit Account/i }).slice(-1)[0]);
    expect(await screen.findByText(/Credit limit cannot exceed 99,999,999\.99\./i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Credit Limit/i), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText(/Payment Terms \(days\)/i), { target: { value: '0' } });
    fireEvent.click(screen.getAllByRole('button', { name: /Authorize Credit Account/i }).slice(-1)[0]);
    expect(await screen.findByText(/Payment terms must be a whole number between 1 and 365 days\./i)).toBeInTheDocument();

    // 409 ACCOUNT_ALREADY_EXISTS error handling + card refresh
    fireEvent.change(screen.getByLabelText(/Payment Terms \(days\)/i), { target: { value: '45' } });
    customersAPI.initializeCreditAccount.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          code: 'ACCOUNT_ALREADY_EXISTS',
          error: 'Customer already has a credit account',
          account: {
            id: 10,
            status: 'active',
            creditLimit: 5000,
            paymentTermsDays: 30
          }
        }
      }
    });
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: { success: true, account: { ...mockCreditAccountActive, creditLimit: 5000, paymentTermsDays: 30 } }
    });
    fireEvent.click(screen.getAllByRole('button', { name: /Authorize Credit Account/i }).slice(-1)[0]);
    const conflictAlert = await screen.findByText(/already has a credit account/i);
    expect(conflictAlert).toHaveTextContent(/KES 5,000\.00/i);
    expect(conflictAlert).toHaveTextContent(/30 days/i);
    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledTimes(2);
    });

    // Success initializes with credit limit 0 and refreshes
    customersAPI.initializeCreditAccount.mockResolvedValueOnce({
      data: { success: true, account: { ...mockCreditAccountActive, creditLimit: 0, currentBalance: 0 } }
    });
    customersAPI.getCreditAccount.mockResolvedValueOnce({
      data: { success: true, account: { ...mockCreditAccountActive, creditLimit: 0, currentBalance: 0 } }
    });
    fireEvent.click(screen.getAllByRole('button', { name: /Authorize Credit Account/i }).slice(-1)[0]);

    await waitFor(() => {
      expect(customersAPI.initializeCreditAccount).toHaveBeenLastCalledWith(mockCustomer.id, {
        creditLimit: 0,
        paymentTermsDays: 45
      });
    });
    await waitFor(() => {
      expect(customersAPI.getCreditAccount).toHaveBeenCalledTimes(3);
    });
  });

  it('warns when customer has no phone and blocks submission when customer is inactive', async () => {
    const inactiveNoPhone = { ...mockCustomer, id: 43, phone: '', active: false };
    api.get.mockResolvedValueOnce({
      data: {
        customer: inactiveNoPhone,
        stats: { totalSpend: 0, totalOrders: 0, averageOrderValue: 0 },
        orderHistory: [],
        pagination: { currentPage: 1, totalPages: 1, totalOrders: 0 },
        favorites: []
      }
    });
    customersAPI.getCreditAccount.mockRejectedValueOnce({ response: { status: 404 } });
    mockHasPermission.mockImplementation((perm) => perm === 'credit.view' || perm === 'credit.limit.manage');

    render(<CustomerDetailsCard customer={inactiveNoPhone} onClose={jest.fn()} initialTab="credit" />);

    fireEvent.click(await screen.findByRole('button', { name: /Authorize Credit Account/i }));

    expect(await screen.findByText(/M-Pesa repayment claims for this customer will require a manager override/i)).toBeInTheDocument();
    expect(screen.getByText(/This customer is inactive and ineligible for a credit account/i)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Authorize Credit Account/i }).slice(-1)[0]).toBeDisabled();
  });

  it('shows Write Off Debt button only with credit.writeoff permission and submits write-off request with Idempotency-Key', async () => {
    mockHasPermission.mockImplementation((perm) => perm !== 'credit.writeoff');

    const { rerender } = render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);
    await screen.findByText('Account Status');
    expect(screen.queryByRole('button', { name: /Write Off Debt/i })).not.toBeInTheDocument();

    mockHasPermission.mockReturnValue(true);
    customersAPI.writeOffCreditAccount.mockResolvedValueOnce({
      data: {
        success: true,
        writtenOffAmount: 1200,
        previousBalance: 3200,
        newBalance: 2000
      }
    });

    rerender(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);
    const writeOffBtn = await screen.findByRole('button', { name: /Write Off Debt/i });
    fireEvent.click(writeOffBtn);

    expect(await screen.findByRole('dialog', { name: /Write Off Bad Debt/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Write-Off Amount/i), { target: { value: '1200.00' } });
    fireEvent.change(screen.getByLabelText(/Write-Off Reason/i), {
      target: { value: 'Confirmed uncollectible account after 180 days' }
    });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Write-Off/i }));

    await waitFor(() => {
      expect(customersAPI.writeOffCreditAccount).toHaveBeenCalledTimes(1);
    });

    expect(customersAPI.writeOffCreditAccount).toHaveBeenCalledWith(
      mockCustomer.id,
      {
        amount: 1200,
        reason: 'Confirmed uncollectible account after 180 days'
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          'Idempotency-Key': expect.any(String)
        })
      })
    );
  });

  it('renders WRITTEN OFF and PARTIAL WRITE-OFF status badges cleanly without mislabeling written-off invoices as PAID', async () => {
    customersAPI.getCreditSales.mockResolvedValue({
      data: {
        success: true,
        sales: [
          {
            id: 201,
            invoiceNumber: 'INV-WO-FULL',
            createdAt: '2026-11-26T10:00:00.000Z',
            total: 500,
            amountPaid: 0,
            amountDue: 0,
            writtenOffAmount: 500,
            paymentStatus: 'completed',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Main Branch' }
          },
          {
            id: 202,
            invoiceNumber: 'INV-WO-PART',
            createdAt: '2026-11-26T10:00:00.000Z',
            total: 500,
            amountPaid: 0,
            amountDue: 200,
            writtenOffAmount: 300,
            paymentStatus: 'unpaid',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Main Branch' }
          },
          {
            id: 203,
            invoiceNumber: 'INV-PAID',
            createdAt: '2026-11-26T10:00:00.000Z',
            total: 400,
            amountPaid: 400,
            amountDue: 0,
            writtenOffAmount: 0,
            paymentStatus: 'completed',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Main Branch' }
          },
          {
            id: 204,
            invoiceNumber: 'INV-PARTIAL',
            createdAt: '2026-11-26T10:00:00.000Z',
            total: 400,
            amountPaid: 150,
            amountDue: 250,
            writtenOffAmount: 0,
            paymentStatus: 'partially_paid',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Main Branch' }
          },
          {
            id: 205,
            invoiceNumber: 'INV-UNPAID',
            createdAt: '2026-11-26T10:00:00.000Z',
            total: 400,
            amountPaid: 0,
            amountDue: 400,
            writtenOffAmount: 0,
            paymentStatus: 'unpaid',
            paymentMethod: 'credit',
            shop: { id: 1, name: 'Main Branch' }
          }
        ],
        pagination: { page: 1, limit: 5, total: 5, totalPages: 1 },
        summary: { totalOutstanding: 850, totalSalesCount: 3 }
      }
    });

    render(<CustomerDetailsCard customer={mockCustomer} onClose={jest.fn()} initialTab="credit" />);

    expect(await screen.findByText('WRITTEN OFF')).toBeInTheDocument();
    expect(screen.getByText('PARTIAL WRITE-OFF')).toBeInTheDocument();
    expect(screen.getByText('PAID')).toBeInTheDocument();
    expect(screen.getByText('PARTIAL')).toBeInTheDocument();
    expect(screen.getByText('UNPAID')).toBeInTheDocument();
  });
});
