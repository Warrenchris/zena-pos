import { useSelector } from 'react-redux';
import { useCallback } from 'react';
import { ROLE_PERMISSIONS } from '../constants/roles';

export const usePermissions = () => {
  const { user } = useSelector((state) => state.auth);
  const userRole = user?.role || 'cashier';

  const hasPermission = (permission) => {
    if (!user) return false;

    const normalizedRole = String(userRole || 'cashier').toLowerCase();
    const roleEntry = ROLE_PERMISSIONS[normalizedRole];
    const rolePerms = Array.isArray(roleEntry?.permissions) ? roleEntry.permissions : [];

    // Owner / Admin always has all permissions
    if (
      normalizedRole === 'admin' ||
      user.orgRole === 'owner' ||
      rolePerms.includes('all') ||
      (Array.isArray(user.permissions) && user.permissions.includes('all'))
    ) {
      return true;
    }

    // Server-supplied array is authoritative (grants and revokes) when managedPermissions includes the permission.
    if (
      Array.isArray(user.managedPermissions) &&
      user.managedPermissions.includes(permission) &&
      Array.isArray(user.permissions)
    ) {
      return user.permissions.includes(permission);
    }

    // Legacy grant-only fallback when permissions is present without a covering managedPermissions list.
    if (Array.isArray(user.permissions) && user.permissions.includes(permission)) {
      return true;
    }

    // Fallback to static ROLE_PERMISSIONS for non-managed permissions or missing server list.
    return rolePerms.includes(permission);
  };

  const getRoutesByRole = useCallback(() => {
    switch (userRole) {
      case 'admin':
        return [
          { path: '/dashboard', label: 'Dashboard' },
          { path: '/pos', label: 'POS' },
          { path: '/sales', label: 'Sales' },
          { path: '/invoices', label: 'Invoices' },
          { path: '/products', label: 'Products' },
          { path: '/categories', label: 'Categories' },
          { path: '/customers', label: 'Customers' },
          { path: '/purchases', label: 'Purchases' },
          { path: '/purchase-orders', label: 'Purchase Orders' },
          { path: '/purchase-returns', label: 'Purchase Returns' },
          { path: '/stock/manage', label: 'Stock Management' },
          { path: '/stock/adjustment', label: 'Stock Adjustment' },
          { path: '/stock/transfer', label: 'Stock Transfer' },
          { path: '/expenses', label: 'Expenses' },
          { path: '/coupons', label: 'Coupons' },
          { path: '/discounts', label: 'Discounts' },
          { path: '/brands', label: 'Brands' },
          { path: '/units', label: 'Units' },
          { path: '/variants', label: 'Variants' },
          { path: '/warranties', label: 'Warranties' },
          { path: '/print/barcode', label: 'Print Barcode' },
          { path: '/print/qr', label: 'Print QR' },
          { path: '/quotations', label: 'Quotations' },
          { path: '/gift-cards', label: 'Gift Cards' },
          // Support both canonical and admin-aliased employees routes
          { path: '/employees', label: 'Employees' },
          { path: '/admin/employees', label: 'Employees' },
          { path: '/admin/users', label: 'Users' },
          { path: '/admin/company', label: 'Company Profile' },
          // AI & Analytics
          { path: '/admin/ai', label: 'AI Services' },
          { path: '/ai/forecasting', label: 'AI Forecasting' },
          { path: '/ai/insights', label: 'AI Insights' },
          { path: '/ai/finance', label: 'AI Finance' },
          { path: '/settings', label: 'Settings' },
          { path: '/billing', label: 'Billing & Plans' },
          { path: '/reports', label: 'Reports' },
        ];
      case 'org_admin':
      case 'manager':
        return [
          { path: '/dashboard', label: 'Dashboard' },
          { path: '/sales', label: 'Sales' },
          { path: '/invoices', label: 'Invoices' },
          { path: '/products', label: 'Products' },
          { path: '/categories', label: 'Categories' },
          { path: '/customers', label: 'Customers' },
          { path: '/purchases', label: 'Purchases' },
          { path: '/purchase-orders', label: 'Purchase Orders' },
          { path: '/purchase-returns', label: 'Purchase Returns' },
          { path: '/stock/manage', label: 'Stock Management' },
          { path: '/stock/adjustment', label: 'Stock Adjustment' },
          { path: '/stock/transfer', label: 'Stock Transfer' },
          { path: '/expenses', label: 'Expenses' },
          { path: '/coupons', label: 'Coupons' },
          { path: '/discounts', label: 'Discounts' },
          { path: '/brands', label: 'Brands' },
          { path: '/units', label: 'Units' },
          { path: '/variants', label: 'Variants' },
          { path: '/warranties', label: 'Warranties' },
          { path: '/print/barcode', label: 'Print Barcode' },
          { path: '/print/qr', label: 'Print QR' },
          { path: '/quotations', label: 'Quotations' },
          { path: '/gift-cards', label: 'Gift Cards' },
          ...(userRole === 'org_admin' ? [
            { path: '/pos', label: 'POS' },
            { path: '/sales/returns', label: 'Sales Returns' },
            { path: '/ai/forecasting', label: 'AI Forecasting' },
            { path: '/ai/insights', label: 'AI Insights' },
            { path: '/ai/finance', label: 'AI Finance' },
            { path: '/admin/users', label: 'User Access' },
            { path: '/admin/company', label: 'Company Profile' },
          ] : []),
          // Managers can manage employees per role permissions
          { path: '/employees', label: 'Employees' },
          { path: '/settings', label: 'Settings' },
          { path: '/billing', label: 'Billing & Plans' },
          { path: '/reports', label: 'Reports' },
        ];
      case 'cashier':
      case 'employee':
        return [
          { path: '/dashboard', label: 'POS' },
          { path: '/my-sales', label: 'My Sales' },
          { path: '/products', label: 'Products' },
          { path: '/customers', label: 'Customers' },
          { path: '/invoices', label: 'Invoices' },
          { path: '/sales/returns', label: 'Sales Return' },
        ];
      default:
        return [];
    }
  }, [userRole]);

  return {
    hasPermission,
    getRoutesByRole,
    userRole
  };
};
