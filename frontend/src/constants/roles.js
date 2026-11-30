export const SYSTEM_ROLES = {
  ADMIN: 'admin',
  MANAGER: 'manager',
  ORG_ADMIN: 'org_admin',
  CASHIER: 'cashier',
  EMPLOYEE: 'employee'
};

export const ROLE_PERMISSIONS = {
  [SYSTEM_ROLES.ADMIN]: {
    name: 'Administrator',
    description: 'Full system access',
    permissions: ['all']
  },
  [SYSTEM_ROLES.MANAGER]: {
    name: 'Manager',
    description: 'Store management and reporting',
    permissions: [
      'view_dashboard',
      'manage_products',
      'manage_categories',
      'manage_employees',
      'view_reports',
      'manage_sales',
      'manage_expenses',
      'view_customers',
      'process_refunds',
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ]
  },
  [SYSTEM_ROLES.ORG_ADMIN]: {
    name: 'Org Admin',
    description: 'Delegated org admin with manager-equivalent shop access',
    permissions: [
      'view_dashboard',
      'manage_products',
      'manage_categories',
      'manage_employees',
      'view_reports',
      'manage_sales',
      'manage_expenses',
      'view_customers',
      'process_refunds',
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ]
  },
  [SYSTEM_ROLES.CASHIER]: {
    name: 'Cashier',
    description: 'Sales and basic operations',
    permissions: [
      'access_pos',
      'create_sales',
      'view_products',
      'view_own_sales',
      'credit.view'
    ]
  },
  [SYSTEM_ROLES.EMPLOYEE]: {
    name: 'Employee',
    description: 'Sales and basic operations',
    permissions: [
      'access_pos',
      'create_sales',
      'view_products',
      'view_own_sales',
      'credit.view'
    ]
  }
};