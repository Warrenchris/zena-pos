const { validationResult } = require('express-validator');
const { Category } = require('../models');
const { requireTenantScope, buildTenantWhere } = require('../utils/tenantScope');

// Get all categories
exports.getAllCategories = async (req, res) => {
  try {
    const scope = await requireTenantScope(req, res);
    if (!scope) return;
    const where = buildTenantWhere(scope, { active: true }, { mode: 'orgOrShop' });

    const categories = await Category.findAll({ where });
    res.json(categories);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
};

// Get category by ID
exports.getCategoryById = async (req, res) => {
  try {
    const scope = await requireTenantScope(req, res);
    if (!scope) return;
    const where = buildTenantWhere(scope, { id: req.params.id, active: true }, { mode: 'orgOrShop' });

    const category = await Category.findOne({ where });
    
    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }
    
    res.json(category);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch category' });
  }
};

// Create category
exports.createCategory = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const scope = await requireTenantScope(req, res);
    if (!scope) return;
    const { shopId, organizationId } = scope;
    const { name, description, taxCategory } = req.body;
    const category = await Category.create({
      name,
      description,
      taxCategory: taxCategory || null,
      shopId,
      organizationId
    });
    res.status(201).json(category);
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(400).json({ error: 'Category name already exists' });
    }
    res.status(500).json({ error: 'Failed to create category' });
  }
};

// Update category
exports.updateCategory = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const scope = await requireTenantScope(req, res);
    if (!scope) return;
    const { name, description, taxCategory } = req.body;
    const where = buildTenantWhere(scope, { id: req.params.id, active: true }, { mode: 'orgOrShop' });

    const category = await Category.findOne({ where });

    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }

    const updateFields = { name, description };
    if (taxCategory !== undefined) {
      updateFields.taxCategory = taxCategory || null;
    }

    await category.update(updateFields);
    res.json(category);
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(400).json({ error: 'Category name already exists' });
    }
    res.status(500).json({ error: 'Failed to update category' });
  }
};

// Delete category (soft delete)
exports.deleteCategory = async (req, res) => {
  try {
    const scope = await requireTenantScope(req, res);
    if (!scope) return;
    const where = buildTenantWhere(scope, { id: req.params.id, active: true }, { mode: 'orgOrShop' });

    const category = await Category.findOne({ where });

    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }

    await category.update({ active: false });
    res.json({ message: 'Category deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete category' });
  }
};
