import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ModernSidebar from '../components/ModernSidebar';
import TopNavBar from '../components/navigation/TopNavBar';

jest.mock('../components/NotificationDropdown', () => () => (
  <div data-testid="notification-dropdown" />
));

jest.mock('react-redux', () => ({
  useSelector: jest.fn(),
  useDispatch: jest.fn(),
}));

jest.mock('../store/slices/shopSlice', () => ({
  fetchMyShop: jest.fn(() => ({ type: 'shop/fetchMyShop' })),
  fetchAccessibleShops: jest.fn(() => ({ type: 'shop/fetchAccessibleShops' })),
}));

jest.mock('../store/slices/authSlice', () => ({
  logout: jest.fn(() => ({ type: 'auth/logout' })),
}));

const mockedSelectors = {
  auth: {
    user: { name: 'Ada Lovelace', email: 'ada@example.com', role: 'admin' },
    shop: null,
  },
  shop: {
    shop: { name: 'Flagship Shop' },
    loading: false,
    error: null,
  },
};

const { useSelector, useDispatch } = jest.requireMock('react-redux');

jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: jest.fn(() => jest.fn()),
  };
});

describe('Responsive navigation primitives', () => {
  beforeEach(() => {
    useSelector.mockImplementation((selector) => selector(mockedSelectors));
    useDispatch.mockReturnValue(jest.fn());
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('exposes navigation semantics on ModernSidebar and closes with Escape', () => {
    const handleClose = jest.fn();

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen
          onClose={handleClose}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const navigation = screen.getByRole('navigation', { name: /zabi one admin/i });
    expect(navigation).toHaveAttribute('aria-hidden', 'false');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the authenticated mobile top bar compact and gives primary actions mobile-sized targets', () => {
    render(
      <MemoryRouter>
        <TopNavBar onMenuClick={jest.fn()} isSidebarOpen={false} />
      </MemoryRouter>
    );

    const header = document.querySelector('header');
    expect(header.className).toContain('px-2');
    expect(header.className).toContain('sm:px-6');

    const posLink = screen.getByRole('link', { name: 'Open POS terminal' });
    expect(posLink.className).toContain('min-w-11');
    expect(posLink.className).toContain('sm:min-w-0');

    const themeButton = screen.getByRole('button', { name: /toggle theme/i });
    expect(themeButton.className).toContain('h-11');
    expect(themeButton.className).toContain('sm:h-9');
  });

  it('triggers onMenuClick when mobile menu button is clicked in TopNavBar', () => {
    const handleMenuClick = jest.fn();
    render(
      <MemoryRouter>
        <TopNavBar onMenuClick={handleMenuClick} isSidebarOpen={false} />
      </MemoryRouter>
    );

    const menuButton = screen.getByLabelText(/open navigation menu/i);
    expect(menuButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(menuButton);
    expect(handleMenuClick).toHaveBeenCalledTimes(1);
  });

  it('renders floating tooltip when collapsed sidebar nav item is hovered and cleans up on leave', () => {
    window.innerWidth = 1280;

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen
          isCollapsed
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const posLink = screen.getByRole('link', { name: 'POS Terminal' });
    expect(posLink).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.mouseEnter(posLink);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toBeInTheDocument();
    expect(tooltip).toHaveTextContent('POS Terminal');
    expect(tooltip).toHaveTextContent('• Sales & Orders');
    expect(posLink).toHaveAttribute('aria-describedby', 'sidebar-collapsed-tooltip');

    fireEvent.mouseLeave(posLink);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('supports keyboard navigation with focus and blur for collapsed sidebar tooltips', () => {
    window.innerWidth = 1280;

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen
          isCollapsed
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const dashboardLink = screen.getByRole('link', { name: 'Dashboard' });

    fireEvent.focus(dashboardLink);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Dashboard');

    fireEvent.blur(dashboardLink);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('dismisses collapsed tooltip on Escape key', () => {
    window.innerWidth = 1280;

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen
          isCollapsed
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const dashboardLink = screen.getByRole('link', { name: 'Dashboard' });
    fireEvent.mouseEnter(dashboardLink);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('does not display floating tooltip when sidebar is expanded', () => {
    window.innerWidth = 1280;

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen
          isCollapsed={false}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const dashboardLink = screen.getByRole('link', { name: 'Dashboard' });
    fireEvent.mouseEnter(dashboardLink);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('locks body scroll when mobile drawer is open and restores overflow when closed', () => {
    window.innerWidth = 375;
    const { rerender } = render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          onClose={jest.fn()}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    expect(document.body.style.overflow).toBe('hidden');

    rerender(
      <MemoryRouter>
        <ModernSidebar
          isOpen={false}
          onClose={jest.fn()}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    expect(document.body.style.overflow).toBe('');
  });

  it('closes mobile drawer when a navigation item is clicked', () => {
    window.innerWidth = 375;
    const handleClose = jest.fn();

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          onClose={handleClose}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const posLink = screen.getByRole('link', { name: 'POS Terminal' });
    fireEvent.click(posLink);
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('renders mobile account footer with Settings and Sign Out, and dispatches logout on Sign Out', () => {
    window.innerWidth = 375;
    const handleClose = jest.fn();
    const mockDispatch = jest.fn();
    useDispatch.mockReturnValue(mockDispatch);

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          onClose={handleClose}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const settingsLink = screen.getByRole('link', { name: /settings/i });
    expect(settingsLink).toBeInTheDocument();

    const signOutBtn = screen.getByRole('button', { name: /sign out/i });
    expect(signOutBtn).toBeInTheDocument();

    fireEvent.click(signOutBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'auth/logout' }));
  });

  it('closes mobile drawer when close button is clicked', () => {
    window.innerWidth = 375;
    const handleClose = jest.fn();

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          onClose={handleClose}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const closeButton = screen.getByLabelText(/close navigation menu/i);
    fireEvent.click(closeButton);
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('renders centered icon logo and floating edge expand button when collapsed on desktop', () => {
    window.innerWidth = 1280;
    const handleToggleCollapse = jest.fn();

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          isCollapsed={true}
          onToggleCollapse={handleToggleCollapse}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const logo = screen.getByRole('img', { name: 'Zabi One' });
    expect(logo).toBeInTheDocument();
    expect(logo).toHaveAttribute('viewBox', '0 0 398 420'); // icon variant viewBox

    const expandButton = screen.getByRole('button', { name: /expand sidebar/i });
    expect(expandButton).toBeInTheDocument();
    expect(expandButton).toHaveAttribute('aria-expanded', 'false');
    expect(expandButton.className).toContain('absolute');
    expect(expandButton.className).toContain('-right-3.5');

    fireEvent.click(expandButton);
    expect(handleToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it('renders horizontal logo and inline collapse button when expanded on desktop', () => {
    window.innerWidth = 1280;
    const handleToggleCollapse = jest.fn();

    render(
      <MemoryRouter>
        <ModernSidebar
          isOpen={true}
          isCollapsed={false}
          onToggleCollapse={handleToggleCollapse}
          user={{ name: 'Ada Lovelace', email: 'ada@example.com' }}
          variant="admin"
        />
      </MemoryRouter>
    );

    const logo = screen.getByRole('img', { name: 'Zabi One' });
    expect(logo).toBeInTheDocument();
    expect(logo).toHaveAttribute('viewBox', '0 0 574 198'); // horizontal variant viewBox

    const collapseButton = screen.getByRole('button', { name: /collapse sidebar/i });
    expect(collapseButton).toBeInTheDocument();
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
    expect(collapseButton.className).not.toContain('absolute');

    fireEvent.click(collapseButton);
    expect(handleToggleCollapse).toHaveBeenCalledTimes(1);
  });
});

