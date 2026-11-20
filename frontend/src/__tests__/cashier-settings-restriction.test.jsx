import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { configureStore, combineReducers } from '@reduxjs/toolkit';
import authReducer from '../store/slices/authSlice';
import shopReducer from '../store/slices/shopSlice';
import settingsReducer from '../store/slices/settingsSlice';
import CompanySettings from '../pages/CompanySettings';
import Settings from '../pages/Settings';
import ModernSidebar from '../components/ModernSidebar';
import TopNavBar from '../components/navigation/TopNavBar';
import Sidebar from '../components/Sidebar';
import { usePermissions } from '../hooks/usePermissions';
import { shopAPI } from '../services/api';

jest.mock('../services/api', () => ({
  shopAPI: {
    getMine: jest.fn().mockResolvedValue({
      data: {
        id: 1,
        name: 'Acme Supermarket',
        address: '123 Market St',
        phone: '+254700000000',
        kraPin: 'P051234567Z',
        registrationNumber: 'REG-12345',
      },
    }),
    updateMine: jest.fn(),
  },
  settingsAPI: {
    getAll: jest.fn().mockResolvedValue({ data: {} }),
    update: jest.fn(),
    reset: jest.fn(),
    getCurrency: jest.fn().mockResolvedValue({ data: {} }),
  },
  authAPI: {},
}));

jest.mock('../components/navigation/BranchSwitcher', () => () => <div data-testid="branch-switcher" />);
jest.mock('../components/NotificationDropdown', () => () => <div data-testid="notification-dropdown" />);
jest.mock('../providers/ThemeProvider', () => ({
  useTheme: () => ({ resolvedTheme: 'light', toggleTheme: jest.fn() }),
}));

function makeStore(role = 'cashier') {
  return configureStore({
    reducer: combineReducers({
      auth: authReducer,
      shop: shopReducer,
      settings: settingsReducer,
    }),
    preloadedState: {
      auth: {
        token: 'mock-token',
        user: { id: 10, role, name: role === 'cashier' ? 'Cashier Jane' : 'Admin Bob', email: `${role}@example.com` },
        shop: { id: 1, name: 'Main Shop' },
        loading: false,
        error: null,
      },
      shop: {
        shop: { id: 1, name: 'Main Shop' },
        accessibleShops: [{ id: 1, name: 'Main Shop', isCurrent: true }],
        loading: false,
      },
      settings: {
        businessName: 'Zana POS Store',
        settings: {},
        loading: false,
      },
    },
  });
}

describe('Cashier Company Profile & Settings Access Restrictions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('CompanySettings page', () => {
    it('redirects cashier to /dashboard and does not load company details', () => {
      const store = makeStore('cashier');

      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/admin/company']}>
            <Routes>
              <Route path="/admin/company" element={<CompanySettings />} />
              <Route path="/dashboard" element={<div>Dashboard Destination</div>} />
            </Routes>
          </MemoryRouter>
        </Provider>
      );

      expect(screen.getByText('Dashboard Destination')).toBeInTheDocument();
      expect(screen.queryByText('Company Details')).toBeNull();
      expect(shopAPI.getMine).not.toHaveBeenCalled();
    });

    it('renders company details for admin users', async () => {
      const store = makeStore('admin');

      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/admin/company']}>
            <Routes>
              <Route path="/admin/company" element={<CompanySettings />} />
              <Route path="/dashboard" element={<div>Dashboard Destination</div>} />
            </Routes>
          </MemoryRouter>
        </Provider>
      );

      expect(await screen.findByText('Company Details')).toBeInTheDocument();
      expect(shopAPI.getMine).toHaveBeenCalled();
    });
  });

  describe('Settings page', () => {
    it('redirects cashier to /dashboard and does not render settings', () => {
      const store = makeStore('cashier');

      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/settings']}>
            <Routes>
              <Route path="/settings" element={<Settings />} />
              <Route path="/dashboard" element={<div>Dashboard Destination</div>} />
            </Routes>
          </MemoryRouter>
        </Provider>
      );

      expect(screen.getByText('Dashboard Destination')).toBeInTheDocument();
      expect(screen.queryByText('System Settings')).toBeNull();
    });

    it('renders system settings for admin users', async () => {
      const store = makeStore('admin');

      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/settings']}>
            <Routes>
              <Route path="/settings" element={<Settings />} />
              <Route path="/dashboard" element={<div>Dashboard Destination</div>} />
            </Routes>
          </MemoryRouter>
        </Provider>
      );

      expect(await screen.findByText('System Settings')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /save changes/i })).toBeInTheDocument();
    });
  });

  describe('ModernSidebar navigation', () => {
    it('does not display Settings in sidebar or mobile footer for cashier', () => {
      const store = makeStore('cashier');
      render(
        <Provider store={store}>
          <MemoryRouter>
            <ModernSidebar
              isOpen={true}
              onClose={jest.fn()}
              user={{ name: 'Cashier Jane', role: 'cashier' }}
              variant="cashier"
            />
          </MemoryRouter>
        </Provider>
      );

      expect(screen.queryByRole('link', { name: /settings/i })).toBeNull();
    });

    it('displays Settings for admin variant', () => {
      const store = makeStore('admin');
      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/settings']}>
            <ModernSidebar
              isOpen={true}
              onClose={jest.fn()}
              user={{ name: 'Admin Bob', role: 'admin' }}
              variant="admin"
            />
          </MemoryRouter>
        </Provider>
      );

      expect(screen.getAllByRole('link', { name: /settings/i }).length).toBeGreaterThan(0);
    });
  });

  describe('TopNavBar user dropdown', () => {
    it('does not offer Profile & Settings to cashiers', () => {
      const store = makeStore('cashier');

      render(
        <Provider store={store}>
          <MemoryRouter>
            <TopNavBar onMenuClick={jest.fn()} isSidebarOpen={false} />
          </MemoryRouter>
        </Provider>
      );

      // Open user dropdown menu
      const userMenuBtn = screen.getByLabelText(/open user menu/i);
      fireEvent.click(userMenuBtn);

      expect(screen.getByText('Cashier Jane')).toBeInTheDocument();
      expect(screen.getByText('Sign Out')).toBeInTheDocument();
      expect(screen.queryByText('Profile & Settings')).toBeNull();
    });

    it('offers Profile & Settings to admin users', () => {
      const store = makeStore('admin');

      render(
        <Provider store={store}>
          <MemoryRouter>
            <TopNavBar onMenuClick={jest.fn()} isSidebarOpen={false} />
          </MemoryRouter>
        </Provider>
      );

      const userMenuBtn = screen.getByLabelText(/open user menu/i);
      fireEvent.click(userMenuBtn);

      expect(screen.getByText('Admin Bob')).toBeInTheDocument();
      expect(screen.getByText('Profile & Settings')).toBeInTheDocument();
      expect(screen.getByText('Sign Out')).toBeInTheDocument();
    });
  });

  describe('Sidebar (legacy)', () => {
    it('does not render Settings for cashier', () => {
      const store = makeStore('cashier');

      render(
        <Provider store={store}>
          <MemoryRouter>
            <Sidebar />
          </MemoryRouter>
        </Provider>
      );

      expect(screen.queryByText('Settings')).toBeNull();
    });

    it('renders Settings for admin', () => {
      const store = makeStore('admin');

      render(
        <Provider store={store}>
          <MemoryRouter>
            <Sidebar />
          </MemoryRouter>
        </Provider>
      );

      expect(screen.getByText('Settings')).toBeInTheDocument();
    });
  });

  describe('usePermissions hook', () => {
    it('excludes /settings from cashier allowed routes', () => {
      let permissionsResult;
      function TestHook() {
        permissionsResult = usePermissions();
        return null;
      }

      const store = makeStore('cashier');
      render(
        <Provider store={store}>
          <TestHook />
        </Provider>
      );

      const routes = permissionsResult.getRoutesByRole().map((r) => r.path);
      expect(routes).not.toContain('/settings');
      expect(routes).not.toContain('/admin/company');
      expect(routes).toContain('/dashboard');
      expect(routes).toContain('/my-sales');
    });

    it('includes /settings and /admin/company for admin allowed routes', () => {
      let permissionsResult;
      function TestHook() {
        permissionsResult = usePermissions();
        return null;
      }

      const store = makeStore('admin');
      render(
        <Provider store={store}>
          <TestHook />
        </Provider>
      );

      const routes = permissionsResult.getRoutesByRole().map((r) => r.path);
      expect(routes).toContain('/settings');
      expect(routes).toContain('/admin/company');
    });
  });
});
