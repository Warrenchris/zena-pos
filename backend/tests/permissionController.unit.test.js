'use strict';

const permissionController = require('../src/controllers/permissionController');

describe('permissionController.getMyPermissions platform super_admin fallback', () => {
  it('returns an empty permission list without tenant authz context', async () => {
    const req = {
      user: {
        id: 'platform-root',
        role: 'super_admin',
        isEmployee: false
      }
    };
    const res = {
      set: jest.fn().mockReturnThis(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };

    await permissionController.getMyPermissions(req, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      role: 'super_admin',
      organizationId: null,
      permissions: []
    }));
  });
});
