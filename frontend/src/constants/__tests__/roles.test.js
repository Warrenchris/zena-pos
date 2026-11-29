import { ROLE_PERMISSIONS, SYSTEM_ROLES } from '../roles';

describe('credit checkout role permissions', () => {
  test.each([SYSTEM_ROLES.ADMIN, SYSTEM_ROLES.MANAGER, SYSTEM_ROLES.ORG_ADMIN])(
    '%s can create credit sales', (role) => {
      const permissions = ROLE_PERMISSIONS[role].permissions;
      expect(permissions.includes('all') || permissions.includes('credit.sale')).toBe(true);
    }
  );

  test.each([SYSTEM_ROLES.CASHIER, SYSTEM_ROLES.EMPLOYEE])(
    '%s cannot create credit sales', (role) => {
      expect(ROLE_PERMISSIONS[role].permissions).not.toContain('credit.sale');
    }
  );

  test.each([SYSTEM_ROLES.ADMIN, SYSTEM_ROLES.MANAGER, SYSTEM_ROLES.ORG_ADMIN])(
    '%s can view portfolio receivables reports (credit.report.view)', (role) => {
      const permissions = ROLE_PERMISSIONS[role].permissions;
      expect(permissions.includes('all') || permissions.includes('credit.report.view')).toBe(true);
    }
  );

  test.each([SYSTEM_ROLES.CASHIER, SYSTEM_ROLES.EMPLOYEE])(
    '%s cannot view portfolio receivables reports (credit.report.view)', (role) => {
      expect(ROLE_PERMISSIONS[role].permissions).not.toContain('credit.report.view');
    }
  );
});
