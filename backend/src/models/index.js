const sequelize = require('../config/database');

// Import models
const User = require('./User');
const Category = require('./Category');
const Product = require('./Product');
const Customer = require('./Customer');
const Sale = require('./Sale');
const SaleItem = require('./SaleItem');
const Expense = require('./Expense');
const Shop = require('./Shop');
const Store = require('./Store');
const ActivityLog = require('./ActivityLog');
const Employee = require('./Employee');
const SystemSettings = require('./SystemSettings');
const Invoice = require('./Invoice');
const InvoiceItem = require('./InvoiceItem');
const PendingPayment = require('./PendingPayment');
const SaleRefund = require('./SaleRefund');
const HeldCart = require('./HeldCart');
const SalePayment = require('./SalePayment');
const Coupon = require('./Coupon');
const DiscountRule = require('./DiscountRule');
const Purchase = require('./Purchase');
const PurchaseOrder = require('./PurchaseOrder');
const Supplier = require('./Supplier');
const StockMovement = require('./StockMovement');
const PurchaseItem = require('./PurchaseItem');
const PurchaseOrderItem = require('./PurchaseOrderItem');
const Permission = require('./Permission');
const RolePermission = require('./RolePermission');
const Organization = require('./Organization');
const OrganizationMembership = require('./OrganizationMembership');
const ShopAccess = require('./ShopAccess');
const Inventory = require('./Inventory');
const Plan = require('./Plan');
const Subscription = require('./Subscription');
const SubscriptionInvoice = require('./SubscriptionInvoice');
const StockTransfer = require('./StockTransfer');
const BillingNotificationLog = require('./BillingNotificationLog');
const RefundIdempotency = require('./RefundIdempotency');
const InvoiceSequence = require('./InvoiceSequence');
const CreditNoteSequence = require('./CreditNoteSequence');
const CreditNote = require('./CreditNote');
const PlatformAuditLog = require('./PlatformAuditLog');
const MpesaIncomingPayment = require('./MpesaIncomingPayment');
const CustomerCreditAccount = require('./CustomerCreditAccount');
const CustomerCreditLedgerEntry = require('./CustomerCreditLedgerEntry');
const CustomerCreditPayment = require('./CustomerCreditPayment');
const CustomerCreditPaymentAllocation = require('./CustomerCreditPaymentAllocation');
const { DataTypes } = require('sequelize');
const Brand = require('./brand')(sequelize, DataTypes);
const Unit = require('./unit')(sequelize, DataTypes);

// Initialize Brand and Unit associations
if (typeof Brand.associate === 'function') {
  Brand.associate({ Shop, Product });
}
if (typeof Unit.associate === 'function') {
  Unit.associate({ Shop, Product });
}

// Define model associations
InvoiceSequence.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(InvoiceSequence, { foreignKey: 'shopId' });

// CreditNoteSequence associations
CreditNoteSequence.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(CreditNoteSequence, { foreignKey: 'shopId' });

// CreditNote associations
CreditNote.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(CreditNote, { foreignKey: 'shopId' });
CreditNote.belongsTo(Sale, { foreignKey: 'saleId' });
Sale.hasMany(CreditNote, { foreignKey: 'saleId' });
CreditNote.hasMany(SaleRefund, { foreignKey: 'creditNoteId', as: 'refunds' });
SaleRefund.belongsTo(CreditNote, { foreignKey: 'creditNoteId', as: 'creditNote' });

Product.belongsTo(Category, { foreignKey: 'categoryId' });
Category.hasMany(Product, { foreignKey: 'categoryId' });

Sale.belongsTo(User, { foreignKey: 'userId' });
Sale.belongsTo(Customer, { foreignKey: 'customerId' });
Sale.belongsTo(Employee, { foreignKey: 'employeeId' });
User.hasMany(Sale, { foreignKey: 'userId' });
Customer.hasMany(Sale, { foreignKey: 'customerId' });
Employee.hasMany(Sale, { foreignKey: 'employeeId' });

SaleItem.belongsTo(Sale, { foreignKey: 'saleId' });
SaleItem.belongsTo(Product, { foreignKey: 'productId' });
Sale.hasMany(SaleItem, { foreignKey: 'saleId' });
Product.hasMany(SaleItem, { foreignKey: 'productId' });

Expense.belongsTo(User, { as: 'recordedBy', foreignKey: 'userId' });
Expense.belongsTo(Employee, { as: 'employee', foreignKey: 'employeeId' });
User.hasMany(Expense, { foreignKey: 'userId' });
Employee.hasMany(Expense, { foreignKey: 'employeeId' });
Expense.belongsTo(Organization, { foreignKey: 'organizationId' });
Organization.hasMany(Expense, { foreignKey: 'organizationId' });

// Shop associations: each user belongs to a shop; shop has many users
const UserModel = User; // keep naming explicit
UserModel.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(UserModel, { foreignKey: 'shopId' });

// Multi-tenant associations - all entities belong to a shop
Product.belongsTo(Shop, { foreignKey: 'shopId' });
Category.belongsTo(Shop, { foreignKey: 'shopId' });
Customer.belongsTo(Shop, { foreignKey: 'shopId' });
Sale.belongsTo(Shop, { foreignKey: 'shopId' });
Expense.belongsTo(Shop, { foreignKey: 'shopId' });
ActivityLog.belongsTo(Shop, { foreignKey: 'shopId' });
Employee.belongsTo(Shop, { foreignKey: 'shopId' });
PendingPayment.belongsTo(Shop, { foreignKey: 'shopId' });
Purchase.belongsTo(Shop, { foreignKey: 'shopId' });
PurchaseOrder.belongsTo(Shop, { foreignKey: 'shopId' });

// Shop has many of each entity
Shop.hasMany(Product, { foreignKey: 'shopId' });
Shop.hasMany(Category, { foreignKey: 'shopId' });
Shop.hasMany(Customer, { foreignKey: 'shopId' });
Shop.hasMany(Sale, { foreignKey: 'shopId' });
Shop.hasMany(Expense, { foreignKey: 'shopId' });
Shop.hasMany(ActivityLog, { foreignKey: 'shopId' });
Shop.hasMany(Employee, { foreignKey: 'shopId' });
Shop.hasMany(PendingPayment, { foreignKey: 'shopId' });
Shop.hasMany(Purchase, { foreignKey: 'shopId' });
Shop.hasMany(PurchaseOrder, { foreignKey: 'shopId' });
Shop.hasOne(SystemSettings, { foreignKey: 'shopId' });
SystemSettings.belongsTo(Shop, { foreignKey: 'shopId' });

// SaleRefund associations
SaleRefund.belongsTo(Sale, { foreignKey: 'saleId', as: 'sale' });
SaleRefund.belongsTo(Product, { foreignKey: 'productId', as: 'product' });
SaleRefund.belongsTo(Shop, { foreignKey: 'shopId' });
Sale.hasMany(SaleRefund, { foreignKey: 'saleId', as: 'refunds' });
Shop.hasMany(SaleRefund, { foreignKey: 'shopId' });

// RefundIdempotency associations
if (typeof RefundIdempotency.associate === 'function') {
  RefundIdempotency.associate({ Shop, Sale });
}
Sale.hasMany(RefundIdempotency, { foreignKey: 'saleId', as: 'refundIdempotencies' });
Shop.hasMany(RefundIdempotency, { foreignKey: 'shopId' });

// InvoiceSequence associations
InvoiceSequence.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(InvoiceSequence, { foreignKey: 'shopId' });
Shop.hasMany(RefundIdempotency, { foreignKey: 'shopId' });

// HeldCart associations
HeldCart.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(HeldCart, { foreignKey: 'shopId' });

// Coupon associations
Coupon.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(Coupon, { foreignKey: 'shopId' });

// DiscountRule associations
DiscountRule.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(DiscountRule, { foreignKey: 'shopId' });

// ActivityLog employee associations
ActivityLog.belongsTo(User, { foreignKey: 'userId', constraints: false });
ActivityLog.belongsTo(Employee, { foreignKey: 'performedByEmployee', as: 'employee' });
Employee.hasMany(ActivityLog, { foreignKey: 'performedByEmployee', as: 'activityLogs' });

// SalePayment associations
SalePayment.belongsTo(Sale, { foreignKey: 'saleId', as: 'sale' });
SalePayment.belongsTo(Shop, { foreignKey: 'shopId' });
SalePayment.belongsTo(Employee, { foreignKey: 'processedBy', as: 'employee' });
Sale.hasMany(SalePayment, { foreignKey: 'saleId', as: 'payments' });
Shop.hasMany(SalePayment, { foreignKey: 'shopId' });
Employee.hasMany(SalePayment, { foreignKey: 'processedBy', as: 'payments' });

// Invoice associations
Invoice.belongsTo(User, { foreignKey: 'userId', as: 'user' });
Invoice.belongsTo(Employee, { foreignKey: 'employeeId', as: 'employee' });
Invoice.belongsTo(Organization, { foreignKey: 'organizationId', as: 'organization' });
User.hasMany(Invoice, { foreignKey: 'userId' });
Employee.hasMany(Invoice, { foreignKey: 'employeeId' });
Organization.hasMany(Invoice, { foreignKey: 'organizationId' });
Invoice.belongsTo(Shop, { foreignKey: 'shopId', as: 'shop' });
Invoice.belongsTo(Sale, { foreignKey: 'saleId', as: 'sale' });
Sale.hasMany(Invoice, { foreignKey: 'saleId', as: 'invoices' });
Invoice.hasMany(InvoiceItem, { foreignKey: 'invoiceId', as: 'items' });
InvoiceItem.belongsTo(Invoice, { foreignKey: 'invoiceId', as: 'invoice' });
InvoiceItem.belongsTo(Product, { foreignKey: 'productId', as: 'product' });

// Supplier associations
Supplier.belongsTo(Shop, { foreignKey: 'shopId' });
Shop.hasMany(Supplier, { foreignKey: 'shopId' });
Purchase.belongsTo(Supplier, { foreignKey: 'supplierId', as: 'supplier' });
Supplier.hasMany(Purchase, { foreignKey: 'supplierId', as: 'purchases' });
PurchaseOrder.belongsTo(Supplier, { foreignKey: 'supplierId', as: 'supplier' });
Supplier.hasMany(PurchaseOrder, { foreignKey: 'supplierId', as: 'purchaseOrders' });

// StockMovement associations
StockMovement.belongsTo(Shop, { foreignKey: 'shopId' });
StockMovement.belongsTo(Product, { foreignKey: 'productId', as: 'product' });
StockMovement.belongsTo(User, { foreignKey: 'userId', as: 'user' });
StockMovement.belongsTo(Employee, { foreignKey: 'employeeId', as: 'employee' });
Product.hasMany(StockMovement, { foreignKey: 'productId', as: 'stockMovements' });
Shop.hasMany(StockMovement, { foreignKey: 'shopId' });
Employee.hasMany(StockMovement, { foreignKey: 'employeeId', as: 'stockMovements' });

// PurchaseItems associations
Purchase.hasMany(PurchaseItem, { foreignKey: 'purchaseId', as: 'lineItems' });
PurchaseItem.belongsTo(Purchase, { foreignKey: 'purchaseId' });
PurchaseItem.belongsTo(Product, { foreignKey: 'productId', as: 'product' });
PurchaseItem.belongsTo(Shop, { foreignKey: 'shopId' });

// PurchaseOrderItems associations
PurchaseOrder.hasMany(PurchaseOrderItem, { foreignKey: 'purchaseOrderId', as: 'lineItems' });
PurchaseOrderItem.belongsTo(PurchaseOrder, { foreignKey: 'purchaseOrderId' });
PurchaseOrderItem.belongsTo(Product, { foreignKey: 'productId', as: 'product' });
PurchaseOrderItem.belongsTo(Shop, { foreignKey: 'shopId' });

// Organization & Membership associations (FINDING-12 Phase 1 & Phase 2)
Organization.hasMany(Shop, { foreignKey: 'organizationId' });
Shop.belongsTo(Organization, { foreignKey: 'organizationId' });

Organization.hasMany(Customer, { foreignKey: 'organizationId' });
Customer.belongsTo(Organization, { foreignKey: 'organizationId' });

Organization.hasMany(Supplier, { foreignKey: 'organizationId' });
Supplier.belongsTo(Organization, { foreignKey: 'organizationId' });

Organization.hasMany(OrganizationMembership, { foreignKey: 'organizationId' });
OrganizationMembership.belongsTo(Organization, { foreignKey: 'organizationId' });

OrganizationMembership.belongsTo(User, { foreignKey: 'userId' });
OrganizationMembership.belongsTo(Employee, { foreignKey: 'employeeId' });
User.hasMany(OrganizationMembership, { foreignKey: 'userId' });
Employee.hasMany(OrganizationMembership, { foreignKey: 'employeeId' });

OrganizationMembership.hasMany(ShopAccess, { foreignKey: 'membershipId' });
ShopAccess.belongsTo(OrganizationMembership, { foreignKey: 'membershipId' });

Shop.hasMany(ShopAccess, { foreignKey: 'shopId' });
ShopAccess.belongsTo(Shop, { foreignKey: 'shopId' });

// Organization & Catalog / Inventory associations (FINDING-12 Phase 3)
Organization.hasMany(Product, { foreignKey: 'organizationId' });
Product.belongsTo(Organization, { foreignKey: 'organizationId' });

Organization.hasMany(Category, { foreignKey: 'organizationId' });
Category.belongsTo(Organization, { foreignKey: 'organizationId' });

Organization.hasMany(StockMovement, { foreignKey: 'organizationId' });
StockMovement.belongsTo(Organization, { foreignKey: 'organizationId' });

Shop.hasMany(Inventory, { foreignKey: 'shopId' });
Inventory.belongsTo(Shop, { foreignKey: 'shopId' });

Product.hasMany(Inventory, { foreignKey: 'productId' });
Inventory.belongsTo(Product, { foreignKey: 'productId' });

// Organization & Subscription / Billing associations (FINDING-12 Phase 6)
Organization.hasOne(Subscription, { foreignKey: 'organizationId' });
Subscription.belongsTo(Organization, { foreignKey: 'organizationId' });
Subscription.belongsTo(Plan, { foreignKey: 'planId' });
Plan.hasMany(Subscription, { foreignKey: 'planId' });

Subscription.hasMany(SubscriptionInvoice, { foreignKey: 'subscriptionId' });
SubscriptionInvoice.belongsTo(Subscription, { foreignKey: 'subscriptionId' });
SubscriptionInvoice.belongsTo(Organization, { foreignKey: 'organizationId' });
SubscriptionInvoice.belongsTo(Plan, { foreignKey: 'planId' });

// BillingNotificationLog associations
Organization.hasMany(BillingNotificationLog, { foreignKey: 'organizationId' });
BillingNotificationLog.belongsTo(Organization, { foreignKey: 'organizationId' });
Subscription.hasMany(BillingNotificationLog, { foreignKey: 'subscriptionId' });
BillingNotificationLog.belongsTo(Subscription, { foreignKey: 'subscriptionId' });
SubscriptionInvoice.hasMany(BillingNotificationLog, { foreignKey: 'invoiceId' });
BillingNotificationLog.belongsTo(SubscriptionInvoice, { foreignKey: 'invoiceId' });

// MpesaIncomingPayment associations
MpesaIncomingPayment.belongsTo(Shop, { foreignKey: 'shopId' });
MpesaIncomingPayment.belongsTo(CustomerCreditPayment, { foreignKey: 'claimedByCreditPaymentId', as: 'claimedByCreditPayment' });
CustomerCreditPayment.hasOne(MpesaIncomingPayment, { foreignKey: 'claimedByCreditPaymentId', as: 'mpesaIncomingPayment' });
Shop.hasMany(MpesaIncomingPayment, { foreignKey: 'shopId' });
MpesaIncomingPayment.belongsTo(Sale, { foreignKey: 'claimedBySaleId', as: 'claimedBySale', constraints: false });

// PlatformAuditLog associations
Organization.hasMany(PlatformAuditLog, { foreignKey: 'organizationId', constraints: false });
PlatformAuditLog.belongsTo(Organization, { foreignKey: 'organizationId', constraints: false });
User.hasMany(PlatformAuditLog, { foreignKey: 'actorUserId', as: 'platformAuditLogs', constraints: false });
PlatformAuditLog.belongsTo(User, { foreignKey: 'actorUserId', as: 'actor', constraints: false });

// StockTransfer associations
StockTransfer.belongsTo(Organization, { foreignKey: 'organizationId' });
Organization.hasMany(StockTransfer, { foreignKey: 'organizationId' });
StockTransfer.belongsTo(Shop, { foreignKey: 'sourceShopId', as: 'sourceShop' });
StockTransfer.belongsTo(Shop, { foreignKey: 'destinationShopId', as: 'destinationShop' });
StockTransfer.belongsTo(Product, { foreignKey: 'productId', as: 'product' });
StockTransfer.belongsTo(User, { foreignKey: 'userId', as: 'user' });
StockTransfer.belongsTo(Employee, { foreignKey: 'employeeId', as: 'employee' });

// Customer Credit & Accounts Receivable associations (Stage 1 Foundation)
Customer.hasOne(CustomerCreditAccount, { foreignKey: 'customerId', as: 'creditAccount' });
CustomerCreditAccount.belongsTo(Customer, { foreignKey: 'customerId', as: 'customer' });

Organization.hasMany(CustomerCreditAccount, { foreignKey: 'organizationId', as: 'creditAccounts' });
CustomerCreditAccount.belongsTo(Organization, { foreignKey: 'organizationId', as: 'organization' });

Shop.hasMany(CustomerCreditAccount, { foreignKey: 'originatingShopId', as: 'originatedCreditAccounts' });
CustomerCreditAccount.belongsTo(Shop, { foreignKey: 'originatingShopId', as: 'originatingShop' });

CustomerCreditAccount.hasMany(CustomerCreditLedgerEntry, { foreignKey: 'creditAccountId', as: 'ledgerEntries' });
CustomerCreditLedgerEntry.belongsTo(CustomerCreditAccount, { foreignKey: 'creditAccountId', as: 'account' });

Customer.hasMany(CustomerCreditLedgerEntry, { foreignKey: 'customerId', as: 'creditLedgerEntries' });
CustomerCreditLedgerEntry.belongsTo(Customer, { foreignKey: 'customerId', as: 'customer' });

Organization.hasMany(CustomerCreditLedgerEntry, { foreignKey: 'organizationId', as: 'creditLedgerEntries' });
CustomerCreditLedgerEntry.belongsTo(Organization, { foreignKey: 'organizationId', as: 'organization' });

Shop.hasMany(CustomerCreditLedgerEntry, { foreignKey: 'shopId', as: 'creditLedgerEntries' });
CustomerCreditLedgerEntry.belongsTo(Shop, { foreignKey: 'shopId', as: 'shop' });

Sale.hasMany(CustomerCreditLedgerEntry, { foreignKey: 'saleId', as: 'creditLedgerEntries' });
CustomerCreditLedgerEntry.belongsTo(Sale, { foreignKey: 'saleId', as: 'sale' });

CustomerCreditPayment.hasOne(CustomerCreditLedgerEntry, { foreignKey: 'paymentId', as: 'ledgerEntry' });
CustomerCreditLedgerEntry.belongsTo(CustomerCreditPayment, { foreignKey: 'paymentId', as: 'payment' });

CustomerCreditAccount.hasMany(CustomerCreditPayment, { foreignKey: 'creditAccountId', as: 'payments' });
CustomerCreditPayment.belongsTo(CustomerCreditAccount, { foreignKey: 'creditAccountId', as: 'account' });

Customer.hasMany(CustomerCreditPayment, { foreignKey: 'customerId', as: 'creditPayments' });
CustomerCreditPayment.belongsTo(Customer, { foreignKey: 'customerId', as: 'customer' });

Organization.hasMany(CustomerCreditPayment, { foreignKey: 'organizationId', as: 'creditPayments' });
CustomerCreditPayment.belongsTo(Organization, { foreignKey: 'organizationId', as: 'organization' });

Shop.hasMany(CustomerCreditPayment, { foreignKey: 'shopId', as: 'creditPayments' });
CustomerCreditPayment.belongsTo(Shop, { foreignKey: 'shopId', as: 'shop' });

CustomerCreditPayment.hasMany(CustomerCreditPaymentAllocation, { foreignKey: 'paymentId', as: 'allocations' });
CustomerCreditPaymentAllocation.belongsTo(CustomerCreditPayment, { foreignKey: 'paymentId', as: 'payment' });

Sale.hasMany(CustomerCreditPaymentAllocation, { foreignKey: 'saleId', as: 'creditAllocations' });
CustomerCreditPaymentAllocation.belongsTo(Sale, { foreignKey: 'saleId', as: 'sale' });

CustomerCreditAccount.hasMany(CustomerCreditPaymentAllocation, { foreignKey: 'creditAccountId', as: 'allocations' });
CustomerCreditPaymentAllocation.belongsTo(CustomerCreditAccount, { foreignKey: 'creditAccountId', as: 'account' });

// Authorizer/Processor associations
CustomerCreditLedgerEntry.belongsTo(User, { foreignKey: 'recordedByUserId', as: 'recordedByUser' });
CustomerCreditLedgerEntry.belongsTo(Employee, { foreignKey: 'recordedByEmployeeId', as: 'recordedByEmployee' });
CustomerCreditPayment.belongsTo(User, { foreignKey: 'recordedByUserId', as: 'recordedByUser' });
CustomerCreditPayment.belongsTo(Employee, { foreignKey: 'recordedByEmployeeId', as: 'recordedByEmployee' });

// Export models and sequelize instance
module.exports = {
  sequelize,
  User,
  Category,
  Product,
  Customer,
  Sale,
  SaleItem,
  Expense,
  Shop,
  Store,
  ActivityLog,
  Employee,
  SystemSettings,
  Invoice,
  InvoiceItem,
  PendingPayment,
  SaleRefund,
  RefundIdempotency,
  InvoiceSequence,
  CreditNoteSequence,
  CreditNote,
  HeldCart,
  SalePayment,
  Coupon,
  DiscountRule,
  Purchase,
  PurchaseOrder,
  Supplier,
  StockMovement,
  PurchaseItem,
  PurchaseOrderItem,
  Permission,
  RolePermission,
  Organization,
  OrganizationMembership,
  ShopAccess,
  Inventory,
  Plan,
  Subscription,
  SubscriptionInvoice,
  StockTransfer,
  BillingNotificationLog,
  PlatformAuditLog,
  MpesaIncomingPayment,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  Brand,
  Unit
};
