const { Op } = require('sequelize');
const { Invoice, InvoiceItem, Sale, SaleItem, User, Employee, Shop, Product, Customer, SystemSettings } = require('../models');
const { logActivity } = require('../middleware/logger');

// Helper: always restrict to user's shop
const shopWhere = (req) => ({ shopId: req.user.shopId });

// List invoices for user's shop with optional filters
exports.getInvoices = async (req, res) => {
  try {
    const where = { ...shopWhere(req) };
    if (req.query.status) where.status = req.query.status;
    if (req.query.search)
      where.invoiceNumber = { [Op.like]: `%${req.query.search}%` };
    if (req.query.startDate && req.query.endDate) {
      where.createdAt = {
        [Op.between]: [new Date(req.query.startDate), new Date(req.query.endDate)]
      };
    }
    if (req.query.userId) where.userId = req.query.userId;
    if (req.query.employeeId) where.employeeId = req.query.employeeId;

    const hasManageSales = Boolean(req.authz?.permissions?.has && req.authz.permissions.has('manage_sales'));
    if (!hasManageSales) {
      delete where.userId;
      delete where.employeeId;
      where[Op.or] = [
        { userId: req.user.id },
        { employeeId: String(req.user.id) }
      ];
    }
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const { count, rows } = await Invoice.findAndCountAll({
      where,
      include: [
        { model: User, as: 'user', attributes: ['id', 'name', 'email'] },
        { model: Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName', 'email'] },
        { model: Shop, as: 'shop' }
      ],
      order: [['createdAt','DESC']],
      limit,
      offset
    });
    res.json({ total: count, invoices: rows, currentPage: page, totalPages: Math.ceil(count/limit) });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({ error: 'Failed to fetch invoices', details: error.message });
  }
};

// Get invoice with items and sale (must belong to user's shop)
exports.getInvoiceById = async (req, res) => {
  try {
    const invoice = await Invoice.findOne({
      where: { id: req.params.id, ...shopWhere(req) },
      include: [
        { model: User, as: 'user', attributes: ['id', 'name', 'email'] },
        { model: Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName', 'email'] },
        { model: Shop, as: 'shop' },
        { model: InvoiceItem, as: 'items', include: [{ model: Product, as: 'product' }] },
        { model: Sale, as: 'sale' },
      ],
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    res.json(invoice);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
};

// Create invoice from saleId (must belong to your shop, auto-copy sale items)
exports.createInvoice = async (req, res) => {
  try {
    const { saleId, paymentMethod, paymentDate } = req.body;
    if (!saleId) return res.status(400).json({ error: 'saleId required' });
    // Sale must exist AND belong to user's shop
    const sale = await Sale.findOne({ where: { id: saleId, shopId: req.user.shopId } });
    if (!sale) return res.status(400).json({ error: 'Sale not found for this shop' });

    // Generate unique invoice number: INV-{timestamp}-{shopId}
    const invoiceNumber = `INV-${Date.now()}-${req.user.shopId}`;
    const subtotal = sale.subtotal ?? (sale.total - (sale.tax ?? 0) + (sale.discount ?? 0));
    const tax = sale.tax ?? 0;
    const discount = sale.discount ?? 0;
    const total = sale.total ?? 0;

    const resolvedUserId = !req.user.isEmployee ? req.user.id : null;
    const resolvedEmployeeId = req.user.isEmployee ? req.user.id : null;
    const resolvedOrgId = req.organizationId || req.user?.organizationId || sale.organizationId || null;

    // Create Invoice
    const invoice = await Invoice.create({
      invoiceNumber,
      saleId,
      userId: resolvedUserId,
      employeeId: resolvedEmployeeId,
      organizationId: resolvedOrgId,
      shopId: req.user.shopId,
      subtotal,
      tax,
      discount,
      total,
      status: 'pending',
      paymentMethod: paymentMethod || sale.paymentMethod || null,
      paymentDate: paymentDate || null,
    });

    // Copy SaleItems to InvoiceItems
    const saleItems = await SaleItem.findAll({ where: { saleId: sale.id } });
    for (const sItem of saleItems) {
      const price = Number(sItem.unitPrice ?? sItem.price ?? sItem.originalPrice ?? 0);
      const quantity = Number(sItem.quantity || 1);
      const totalItem = Number(sItem.subtotal ?? (price * quantity));

      await InvoiceItem.create({
        invoiceId: invoice.id,
        productId: sItem.productId,
        quantity,
        price,
        total: totalItem,
      });
    }

    // Return invoice with associations
    const result = await Invoice.findOne({
      where: { id: invoice.id },
      include: [
        { model: User, as: 'user', attributes: ['id', 'name', 'email'] },
        { model: Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName', 'email'] },
        { model: Shop, as: 'shop' },
        { model: InvoiceItem, as: 'items', include: [{ model: Product, as: 'product' }] },
        { model: Sale, as: 'sale' },
      ],
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('Error creating invoice:', error);
    res.status(500).json({ error: 'Failed to create invoice', details: error.message });
  }
};

// Update invoice status only if belongs to your shop
exports.updateInvoice = async (req, res) => {
  try {
    const invoice = await Invoice.findOne({ where: { id: req.params.id, ...shopWhere(req) } });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    
    if (req.body.status === 'paid') {
      return res.status(400).json({ error: 'Cannot set status to paid via PUT. Use the mark-paid endpoint.' });
    }

    // Only allow updating status, payment info
    if (req.body.status) invoice.status = req.body.status;
    if (req.body.paymentMethod) invoice.paymentMethod = req.body.paymentMethod;
    // paymentDate from client is deliberately ignored
    await invoice.save();
    res.json(invoice);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update invoice' });
  }
};

// Mark invoice as paid
exports.markInvoiceAsPaid = async (req, res) => {
  const t = await Invoice.sequelize.transaction();
  try {
    const invoice = await Invoice.findOne({
      where: { id: req.params.id, ...shopWhere(req) },
      lock: t.LOCK ? t.LOCK.UPDATE : true,
      transaction: t
    });

    if (!invoice) {
      await t.rollback();
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (invoice.status === 'paid') {
      await t.rollback();
      return res.status(200).json(invoice);
    }

    if (invoice.status === 'canceled') {
      await t.rollback();
      return res.status(409).json({ error: 'Cannot mark a canceled invoice as paid' });
    }

    invoice.status = 'paid';
    invoice.paymentMethod = req.body.paymentMethod;
    invoice.paymentDate = new Date();
    await invoice.save({ transaction: t });

    await logActivity({
      shopId: invoice.shopId,
      performedBy: req.user.id,
      performedByType: req.user.isEmployee ? 'employee' : 'user',
      action: 'MARK_INVOICE_PAID',
      entity: 'Invoice',
      entityId: invoice.id,
      details: `${invoice.invoiceNumber} paid via ${req.body.paymentMethod}`
    }, t);

    await t.commit();
    return res.status(200).json(invoice);
  } catch (error) {
    await t.rollback();
    console.error('Error marking invoice as paid:', error);
    return res.status(500).json({ error: 'Failed to mark invoice as paid', details: error.message });
  }
};

// Delete invoice (must be in your shop)
exports.deleteInvoice = async (req, res) => {
  try {
    const invoice = await Invoice.findOne({ where: { id: req.params.id, ...shopWhere(req) } });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    await invoice.destroy();
    res.json({ message: 'Invoice deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete invoice' });
  }
};

// Generate PDF
// Build Invoice PDF Document
exports.buildInvoicePdfDoc = require('../services/invoicePdfService').buildInvoicePdfDoc;

exports.generatePDF = async (req, res) => {
  try {
    const where = req.user?.role === 'super_admin' ? { id: req.params.id } : { id: req.params.id, ...shopWhere(req) };
    const invoice = await Invoice.findOne({
      where,
      include: [
        { model: Shop, as: 'shop' },
        { model: InvoiceItem, as: 'items', include: [{ model: Product, as: 'product' }] },
        { model: Sale, as: 'sale', include: [{ model: Customer, attributes: ['id', 'name'] }] },
        { model: User, as: 'user', attributes: ['id', 'name', 'email'] },
        { model: Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName'] },
      ]
    });

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const settings = (await SystemSettings.findOne({ where: { shopId: invoice.shopId } })) || {};
    const doc = exports.buildInvoicePdfDoc(invoice, settings);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=invoice-' + invoice.invoiceNumber + '.pdf');
    doc.pipe(res);
    doc.end();
  } catch (error) {
    console.error('Error generating PDF:', error);
    res.status(500).json({ error: 'Failed to generate PDF' });
  }
};

// Send invoice by email - temporarily disabled
exports.sendByEmail = async (req, res) => {
  return res.status(501).json({
    message: 'Email service is temporarily disabled'
  });
};

// Get invoice statistics
exports.getStatistics = async (req, res) => {
  try {
    const where = { ...shopWhere(req) };
    
    // Date range filter
    if (req.query.startDate && req.query.endDate) {
      where.createdAt = {
        [Op.between]: [new Date(req.query.startDate), new Date(req.query.endDate)]
      };
    }

    const stats = await Invoice.findAll({
      where,
      attributes: [
        [Invoice.sequelize.fn('COUNT', Invoice.sequelize.col('id')), 'total'],
        [Invoice.sequelize.fn('SUM', Invoice.sequelize.col('total')), 'totalAmount'],
        [Invoice.sequelize.fn('COUNT', 
          Invoice.sequelize.literal("CASE WHEN status = 'paid' THEN 1 END")), 
        'paidCount'],
        [Invoice.sequelize.fn('COUNT', 
          Invoice.sequelize.literal("CASE WHEN status = 'pending' THEN 1 END")), 
        'pendingCount']
      ]
    });

    res.json(stats[0]);
  } catch (error) {
    console.error('Error fetching invoice statistics:', error);
    res.status(500).json({ error: 'Failed to fetch invoice statistics' });
  }
};