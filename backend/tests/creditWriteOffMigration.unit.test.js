const migration = require('../migrations/20261128100000-add-credit-writeoff-permission');
const { DEFAULT_PERMISSIONS, managerPermNames, cashierPermNames } = require('../src/services/rolePermissionSeeder');

const createMockQueryInterface = (initialSeededOrgIds = [10, 20]) => {
  const state = {
    permissions: [],
    rolePermissions: [],
    seededOrgIds: [...initialSeededOrgIds]
  };
  let nextPermId = 100;
  let nextRpId = 1000;

  for (const orgId of initialSeededOrgIds) {
    state.rolePermissions.push({ id: nextRpId++, organizationId: orgId, role: 'admin', permissionId: 1 });
    state.rolePermissions.push({ id: nextRpId++, organizationId: orgId, role: 'manager', permissionId: 1 });
  }

  const queryInterface = {
    sequelize: {
      query: jest.fn(async (sql, { replacements = [] } = {}) => {
        if (sql.includes('SELECT id FROM `Permissions` WHERE `name` = ?')) {
          return [state.permissions.filter((p) => p.name === replacements[0]).map((p) => ({ id: p.id }))];
        }
        if (sql.includes('INSERT INTO `Permissions`')) {
          state.permissions.push({
            id: nextPermId++,
            name: replacements[0],
            description: replacements[1]
          });
          return [[]];
        }
        if (sql.includes('SELECT DISTINCT rp.`organizationId` FROM `RolePermissions` rp')) {
          const ids = [...new Set(state.rolePermissions.map((rp) => rp.organizationId))];
          return [ids.map((organizationId) => ({ organizationId }))];
        }
        if (sql.includes('SELECT id FROM `RolePermissions` WHERE `organizationId` = ? AND `role` = ? AND `permissionId` = ?')) {
          const [orgId, role, permId] = replacements;
          return [
            state.rolePermissions
              .filter((rp) => rp.organizationId === orgId && rp.role === role && rp.permissionId === permId)
              .map((rp) => ({ id: rp.id }))
          ];
        }
        if (sql.includes('INSERT INTO `RolePermissions`')) {
          const [orgId, role, permId] = replacements;
          state.rolePermissions.push({ id: nextRpId++, organizationId: orgId, role, permissionId: permId });
          return [[]];
        }
        if (sql.includes('DELETE FROM `RolePermissions` WHERE `permissionId` = ?')) {
          const [permId] = replacements;
          state.rolePermissions = state.rolePermissions.filter((rp) => rp.permissionId !== permId);
          return [[]];
        }
        throw new Error(`Unexpected SQL in mock queryInterface: ${sql}`);
      })
    }
  };

  return { queryInterface, state };
};

describe('credit.writeoff permission seeder & migration', () => {
  test('rolePermissionSeeder includes credit.writeoff only for admin (managers opt-in, cashiers excluded)', () => {
    expect(DEFAULT_PERMISSIONS.some((p) => p.name === 'credit.writeoff')).toBe(true);
    expect(managerPermNames).not.toContain('credit.writeoff');
    expect(cashierPermNames).not.toContain('credit.writeoff');
  });

  test('migration up is idempotent, grants admin only on seeded orgs, and down reverses credit.writeoff grants cleanly', async () => {
    const { queryInterface, state } = createMockQueryInterface([10, 20]);

    await migration.up(queryInterface);
    expect(state.permissions).toHaveLength(1);
    const writeoffPermId = state.permissions[0].id;

    const grantedAfterFirstUp = state.rolePermissions.filter((rp) => rp.permissionId === writeoffPermId);
    expect(grantedAfterFirstUp).toEqual([
      expect.objectContaining({ organizationId: 10, role: 'admin', permissionId: writeoffPermId }),
      expect.objectContaining({ organizationId: 20, role: 'admin', permissionId: writeoffPermId })
    ]);
    expect(state.rolePermissions.some((rp) => rp.permissionId === writeoffPermId && rp.role !== 'admin')).toBe(false);

    // Running up a second time does not duplicate Permission or RolePermissions rows
    await migration.up(queryInterface);
    expect(state.permissions).toHaveLength(1);
    expect(state.rolePermissions.filter((rp) => rp.permissionId === writeoffPermId)).toHaveLength(2);

    // down removes only credit.writeoff mappings and preserves existing role permissions
    await migration.down(queryInterface);
    expect(state.rolePermissions.filter((rp) => rp.permissionId === writeoffPermId)).toHaveLength(0);
    expect(state.rolePermissions.filter((rp) => rp.permissionId === 1)).toHaveLength(4);
  });
});
