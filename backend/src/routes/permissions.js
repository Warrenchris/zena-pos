const express = require('express');
const router = express.Router();
const { auth, authzContext } = require('../middleware/auth');
const permissionController = require('../controllers/permissionController');

const checkAdminOnly = (req, res, next) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Permission denied', details: 'Only admin users can manage role permissions' });
  }
  next();
};

// All routes require authentication
router.use(auth);

// Authenticated user's own effective permissions (available to all roles)
router.get('/me', authzContext, permissionController.getMyPermissions);

// Matrix administration requires admin role
router.use(checkAdminOnly);

// Get matrix
router.get('/matrix', permissionController.getPermissionMatrix);

// Update matrix
router.put('/matrix', permissionController.updatePermissionMatrix);

module.exports = router;
