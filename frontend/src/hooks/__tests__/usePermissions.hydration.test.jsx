import React from 'react';
import { render, screen } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { usePermissions } from '../usePermissions';
import authReducer, {
  logout,
  refreshMyPermissions,
  setCredentials
} from '../../store/slices/authSlice';
import { cacheProfile, readCachedProfile } from '../../offline/authCache';
import api, {
  permissionsAPI,
  registerPermissionRefreshHandler,
  resetPermissionRefreshThrottle
} from '../../services/api';

const MANAGED_SIX = [
  'credit.view',
  'credit.report.view',
  'credit.limit.manage',
  'credit.sale',
  'credit.repayment.collect',
  'credit.payment.allocate'
];

function PermissionProbe({ permission }) {
  const { hasPermission } = usePermissions();
  return <div data-testid="result">{String(hasPermission(permission))}</div>;
}

function renderWithUser(user, permission) {
  const store = configureStore({
    reducer: { auth: authReducer },
    preloadedState: {
      auth: {
        user,
        shop: user?.shop || null,
        token: user ? 'tok.test.123456789012345678901234' : null,
        loading: false,
        error: null
      }
    }
  });
  return render(
    <Provider store={store}>
      <PermissionProbe permission={permission} />
    </Provider>
  );
}

describe('usePermissions dynamic hydration & gradual rollout rules', () => {
  beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
    resetPermissionRefreshThrottle();
  });

  test('owner and admin always return true even when permissions array is empty', () => {
    renderWithUser(
      { id: 1, role: 'admin', orgRole: 'owner', permissions: [], managedPermissions: MANAGED_SIX },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');

    const { unmount } = renderWithUser(
      { id: 2, role: 'manager', orgRole: 'owner', permissions: [], managedPermissions: MANAGED_SIX },
      'credit.limit.manage'
    );
    expect(screen.getAllByTestId('result')[1]).toHaveTextContent('true');
    unmount();
  });

  test('platform super_admin with empty permissions cannot use credit or legacy operational permissions', () => {
    const superAdmin = {
      id: 'platform-root',
      role: 'super_admin',
      permissions: [],
      managedPermissions: MANAGED_SIX
    };

    const { unmount: unmountCreditSale } = renderWithUser(superAdmin, 'credit.sale');
    expect(screen.getByTestId('result')).toHaveTextContent('false');
    unmountCreditSale();

    const { unmount: unmountCreditView } = renderWithUser(superAdmin, 'credit.view');
    expect(screen.getByTestId('result')).toHaveTextContent('false');
    unmountCreditView();

    renderWithUser(superAdmin, 'create_sales');
    expect(screen.getByTestId('result')).toHaveTextContent('false');
  });

  test('owner/admin with server permissions [all] keeps full permission access', () => {
    const owner = {
      id: 'org-owner',
      role: 'admin',
      orgRole: 'owner',
      permissions: ['all'],
      managedPermissions: MANAGED_SIX
    };

    const { unmount: unmountCreditSale } = renderWithUser(owner, 'credit.sale');
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountCreditSale();

    const { unmount: unmountCreditView } = renderWithUser(owner, 'credit.view');
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountCreditView();

    renderWithUser(owner, 'create_sales');
    expect(screen.getByTestId('result')).toHaveTextContent('true');
  });

  test('delegated org_admin uses the backend manager-equivalent permission array', () => {
    const orgAdmin = {
      id: 'delegated-org-admin',
      role: 'org_admin',
      orgRole: 'admin',
      permissions: [
        'view_dashboard',
        'manage_products',
        'manage_categories',
        'manage_employees',
        'view_reports',
        'manage_sales',
        'manage_expenses',
        'view_customers',
        'manage_customers',
        'manage_settings',
        'process_refunds',
        'manage_coupons',
        'manage_discounts',
        'manage_held_carts',
        'credit.view',
        'credit.report.view',
        'credit.limit.manage',
        'credit.sale',
        'credit.repayment.collect',
        'credit.payment.allocate'
      ],
      managedPermissions: MANAGED_SIX
    };

    const { unmount: unmountCreditSale } = renderWithUser(orgAdmin, 'credit.sale');
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountCreditSale();

    const { unmount: unmountCreateSales } = renderWithUser(orgAdmin, 'create_sales');
    expect(screen.getByTestId('result')).toHaveTextContent('false');
    unmountCreateSales();
  });

  test('grants a server-managed credit.* permission dynamically to cashier', () => {
    renderWithUser(
      {
        id: 'emp-1',
        role: 'cashier',
        orgRole: 'member',
        permissions: ['create_sales', 'credit.view', 'credit.sale'],
        managedPermissions: MANAGED_SIX
      },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
  });

  test('revokes a server-managed credit.* permission dynamically even if present in static ROLE_PERMISSIONS', () => {
    renderWithUser(
      {
        id: 'emp-2',
        role: 'manager',
        orgRole: 'member',
        permissions: ['manage_sales'],
        managedPermissions: MANAGED_SIX
      },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('false');
  });

  test('keeps non-managed permissions (create_sales) on static ROLE_PERMISSIONS even if missing from server array', () => {
    renderWithUser(
      {
        id: 'emp-3',
        role: 'cashier',
        orgRole: 'member',
        permissions: ['credit.view'],
        managedPermissions: MANAGED_SIX
      },
      'create_sales'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
  });

  test('old cached profile without permissions or managedPermissions behaves identically to static ROLE_PERMISSIONS', () => {
    renderWithUser(
      { id: 'emp-4', role: 'cashier', orgRole: 'member' },
      'create_sales'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
  });

  test('legacy profile with permissions array but without managedPermissions still grants listed permissions (grant-only fallback)', () => {
    const { unmount: unmountGranted } = renderWithUser(
      { id: 'emp-legacy-1', role: 'cashier', permissions: ['credit.view', 'credit.sale'] },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountGranted();

    const { unmount: unmountUnlisted } = renderWithUser(
      { id: 'emp-legacy-2', role: 'cashier', permissions: ['credit.view'] },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('false');
    unmountUnlisted();

    // Grant-only without managedPermissions: static role permissions remain intact
    const { unmount: unmountStatic } = renderWithUser(
      { id: 'mgr-legacy-1', role: 'manager', permissions: ['credit.view'] },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountStatic();
  });

  test('missing permissions array falls back to static ROLE_PERMISSIONS even when managedPermissions is present', () => {
    const { unmount: unmountManager } = renderWithUser(
      { id: 'mgr-no-perms', role: 'manager', orgRole: 'member', managedPermissions: MANAGED_SIX },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
    unmountManager();

    const { unmount: unmountCashier } = renderWithUser(
      { id: 'cashier-no-perms', role: 'cashier', orgRole: 'member', managedPermissions: MANAGED_SIX },
      'credit.sale'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('false');
    unmountCashier();

    renderWithUser(
      { id: 'cashier-static', role: 'cashier', orgRole: 'member', managedPermissions: MANAGED_SIX },
      'create_sales'
    );
    expect(screen.getByTestId('result')).toHaveTextContent('true');
  });
});

describe('authSlice permission hydration, cache cleanup & offline fallback', () => {
  const token = 'header.payload.signature_12345678901234567890';

  beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
    resetPermissionRefreshThrottle();
  });

  test('refreshMyPermissions skips tenant API for a platform super_admin', async () => {
    const getMyPermissions = jest.spyOn(permissionsAPI, 'getMyPermissions');
    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: { id: 'platform-root', role: 'super_admin', isEmployee: false, permissions: [] },
          shop: null,
          token,
          loading: false,
          error: null
        }
      }
    });

    await store.dispatch(refreshMyPermissions());

    expect(getMyPermissions).not.toHaveBeenCalled();
    expect(store.getState().auth.user.permissions).toEqual([]);
  });

  test('refreshMyPermissions hydrates user permissions and updates authCache', async () => {
    jest.spyOn(permissionsAPI, 'getMyPermissions').mockResolvedValueOnce({
      data: {
        success: true,
        permissions: ['create_sales', 'credit.view', 'credit.sale'],
        managedPermissions: MANAGED_SIX
      }
    });

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: { id: 'emp-1', role: 'cashier', organizationId: 1 },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    await store.dispatch(refreshMyPermissions());

    expect(store.getState().auth.user.permissions).toEqual(['create_sales', 'credit.view', 'credit.sale']);
    expect(store.getState().auth.user.managedPermissions).toEqual(MANAGED_SIX);

    const cached = readCachedProfile(token);
    expect(cached.user.permissions).toEqual(['create_sales', 'credit.view', 'credit.sale']);
    expect(cached.user.managedPermissions).toEqual(MANAGED_SIX);
  });

  test('refreshMyPermissions fails soft offline without clearing user or token', async () => {
    jest.spyOn(permissionsAPI, 'getMyPermissions').mockRejectedValueOnce(new Error('Network Error'));

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: { id: 'emp-1', role: 'cashier', organizationId: 1 },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    await store.dispatch(refreshMyPermissions());

    expect(store.getState().auth.user).toEqual({ id: 'emp-1', role: 'cashier', organizationId: 1 });
    expect(store.getState().auth.token).toBe(token);
  });

  test('logout clears persisted permissions and managedPermissions from authCache', () => {
    cacheProfile(token, {
      user: {
        id: 'emp-1',
        role: 'cashier',
        organizationId: 1,
        permissions: ['credit.sale'],
        managedPermissions: MANAGED_SIX
      },
      shop: { id: 4, organizationId: 1 }
    });
    expect(readCachedProfile(token)).not.toBeNull();

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: { id: 'emp-1', role: 'cashier', organizationId: 1, permissions: ['credit.sale'], managedPermissions: MANAGED_SIX },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    store.dispatch(logout());
    expect(readCachedProfile(token)).toBeNull();
    expect(store.getState().auth.user).toBeNull();
  });

  test('switching organizations strips stale permissions/managedPermissions and clears old cached profile', () => {
    const newToken = 'header.payload.new_sig_98765432109876543210';
    cacheProfile(token, {
      user: {
        id: 'emp-1',
        role: 'cashier',
        organizationId: 1,
        permissions: ['credit.sale'],
        managedPermissions: MANAGED_SIX
      },
      shop: { id: 4, organizationId: 1 }
    });

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: {
            id: 'emp-1',
            role: 'cashier',
            organizationId: 1,
            permissions: ['credit.sale'],
            managedPermissions: MANAGED_SIX
          },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    store.dispatch(setCredentials({
      token: newToken,
      user: { id: 'emp-1', role: 'cashier', organizationId: 2, shop: { id: 9, organizationId: 2 } }
    }));

    expect(readCachedProfile(token)).toBeNull();
    expect(store.getState().auth.user.permissions).toBeUndefined();
    expect(store.getState().auth.user.managedPermissions).toBeUndefined();
  });

  test('403 PERMISSION_DENIED refresh is throttled and never loops on /api/permissions/me', async () => {
    const refreshSpy = jest.fn().mockResolvedValue(undefined);
    registerPermissionRefreshHandler(refreshSpy);

    const rejectedHandler = api.interceptors.response.handlers.find(
      (h) => h && typeof h.rejected === 'function' && h.rejected.toString().includes('PERMISSION_DENIED')
    ).rejected;

    // 403 on /api/permissions/me itself must NEVER trigger refresh
    await expect(
      rejectedHandler({
        config: { url: '/api/permissions/me' },
        response: { status: 403, data: { code: 'PERMISSION_DENIED' } }
      })
    ).rejects.toBeDefined();
    expect(refreshSpy).toHaveBeenCalledTimes(0);

    // Platform super_admin tenant-isolation denials must never trigger permission refresh.
    await expect(
      rejectedHandler({
        config: { url: '/api/platform/tenants' },
        response: { status: 403, data: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' } }
      })
    ).rejects.toBeDefined();
    expect(refreshSpy).toHaveBeenCalledTimes(0);

    // Burst of two 403 PERMISSION_DENIED responses triggers only ONE refresh within cooldown
    await expect(
      rejectedHandler({
        config: { url: '/api/sales' },
        response: { status: 403, data: { code: 'PERMISSION_DENIED' } }
      })
    ).rejects.toBeDefined();
    await expect(
      rejectedHandler({
        config: { url: '/api/sales' },
        response: { status: 403, data: { code: 'PERMISSION_DENIED' } }
      })
    ).rejects.toBeDefined();

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    registerPermissionRefreshHandler(null);
  });

  test('after boot hydration (GET /api/permissions/me), manager credit permissions are in Redux and hasPermission returns true for all six', async () => {
    jest.spyOn(permissionsAPI, 'getMyPermissions').mockResolvedValueOnce({
      data: {
        success: true,
        role: 'manager',
        organizationId: 1,
        permissions: ['view_dashboard', 'manage_sales', ...MANAGED_SIX],
        managedPermissions: MANAGED_SIX
      }
    });

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: { id: 'mgr-1', role: 'manager', orgRole: 'member', organizationId: 1 },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    await store.dispatch(refreshMyPermissions());

    expect(store.getState().auth.user.permissions).toEqual(expect.arrayContaining(MANAGED_SIX));
    expect(store.getState().auth.user.managedPermissions).toEqual(MANAGED_SIX);

    function ManagerCreditProbe() {
      const { hasPermission } = usePermissions();
      return (
        <div>
          {MANAGED_SIX.map((perm) => (
            <span key={perm} data-testid={`perm-${perm}`}>
              {String(hasPermission(perm))}
            </span>
          ))}
        </div>
      );
    }

    render(
      <Provider store={store}>
        <ManagerCreditProbe />
      </Provider>
    );

    for (const perm of MANAGED_SIX) {
      expect(screen.getByTestId(`perm-${perm}`)).toHaveTextContent('true');
    }
  });

  test('user never loses UI access to non-credit screens when permissions is empty or GET /api/permissions/me fails', async () => {
    jest.spyOn(permissionsAPI, 'getMyPermissions').mockRejectedValueOnce(new Error('503 Service Unavailable'));

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          user: {
            id: 'cashier-1',
            role: 'cashier',
            orgRole: 'member',
            organizationId: 1,
            permissions: [],
            managedPermissions: MANAGED_SIX
          },
          shop: { id: 4, organizationId: 1 },
          token,
          loading: false,
          error: null
        }
      }
    });

    // Even when boot refresh fails AND permissions array is empty:
    await store.dispatch(refreshMyPermissions());

    function NonCreditAccessProbe() {
      const { hasPermission, getRoutesByRole } = usePermissions();
      const routePaths = getRoutesByRole().map((r) => r.path);
      return (
        <div>
          <span data-testid="create-sales">{String(hasPermission('create_sales'))}</span>
          <span data-testid="access-pos">{String(hasPermission('access_pos'))}</span>
          <span data-testid="view-own-sales">{String(hasPermission('view_own_sales'))}</span>
          <span data-testid="view-products">{String(hasPermission('view_products'))}</span>
          <span data-testid="routes">{routePaths.join(',')}</span>
        </div>
      );
    }

    render(
      <Provider store={store}>
        <NonCreditAccessProbe />
      </Provider>
    );

    expect(screen.getByTestId('create-sales')).toHaveTextContent('true');
    expect(screen.getByTestId('access-pos')).toHaveTextContent('true');
    expect(screen.getByTestId('view-own-sales')).toHaveTextContent('true');
    expect(screen.getByTestId('view-products')).toHaveTextContent('true');
    expect(screen.getByTestId('routes').textContent).toContain('/dashboard');
    expect(screen.getByTestId('routes').textContent).toContain('/customers');
  });
});
