import React, { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useDispatch } from 'react-redux';
import ZabiLogo from './brand/ZabiLogo';
import { logout } from '../store/slices/authSlice';
import { isManagerTier } from '../utils/roles';
import BranchSwitcher from './navigation/BranchSwitcher';
import { 
  HomeIcon,
  UserGroupIcon,
  UserIcon,
  LightBulbIcon,
  PresentationChartLineIcon,
  CubeIcon,
  PlusIcon,
  TagIcon,
  FolderIcon,
  BuildingStorefrontIcon,
  ScaleIcon,
  ArchiveBoxIcon,
  ShoppingCartIcon,
  GiftIcon,
  CreditCardIcon,
  ShoppingBagIcon,
  ClipboardDocumentListIcon,
  CurrencyDollarIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  XMarkIcon,
  CogIcon,
  BuildingOfficeIcon,
  BanknotesIcon,
  DocumentTextIcon,
  Squares2X2Icon,
  ShieldCheckIcon,
  PrinterIcon,
  QrCodeIcon,
  DocumentDuplicateIcon,
  TicketIcon,
  ArrowUturnLeftIcon,
  ChartBarIcon,
  ChevronLeftIcon,
  ChevronRightIcon as CollapseRightIcon,
  ArrowRightOnRectangleIcon,
  ArrowPathIcon
} from '@heroicons/react/24/outline';
import { openAppUpdateModal } from './modals/AppUpdateModal';

const ModernSidebar = ({
  isOpen,
  onClose,
  user,
  variant = 'admin',
  isCollapsed = false,
  onToggleCollapse
}) => {
  const location = useLocation();
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const [expandedSections, setExpandedSections] = useState({});
  const [isDesktop, setIsDesktop] = useState(
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : false
  );
  const [hoveredTooltip, setHoveredTooltip] = useState(null);
  const sidebarLabelId = useId();
  const closeButtonRef = useRef(null);
  const canManageSettings = variant !== 'cashier' && (user?.role ? isManagerTier(user.role) : variant === 'admin');

  const handleLogout = () => {
    onClose?.();
    dispatch(logout());
    navigate('/login');
  };

  const handleNavClick = () => {
    if (!isDesktop) {
      onClose?.();
    }
  };

  // Navigation Groups Structure
  const menuSections = [
    {
      title: 'Sales & Orders',
      items: [
        { name: 'Dashboard', path: '/dashboard', icon: HomeIcon },
        { name: 'POS Terminal', path: '/pos', icon: ShoppingCartIcon },
        { name: 'Sales Orders', path: '/sales', icon: BanknotesIcon },
        { name: 'Invoices', path: '/invoices', icon: DocumentTextIcon },
        { name: 'Sales Returns', path: '/sales/returns', icon: ArrowUturnLeftIcon },
        { name: 'Quotations', path: '/quotations', icon: DocumentDuplicateIcon },
      ]
    },
    {
      title: 'Inventory Catalog',
      items: [
        { name: 'Products', path: '/products', icon: CubeIcon },
        { name: 'Create Product', path: '/products/create', icon: PlusIcon },
        { name: 'Categories', path: '/categories', icon: TagIcon },
        { name: 'Sub Categories', path: '/categories/sub', icon: FolderIcon },
        { name: 'Brands', path: '/brands', icon: BuildingStorefrontIcon },
        { name: 'Units', path: '/units', icon: ScaleIcon },
        { name: 'Variants', path: '/variants', icon: Squares2X2Icon },
        { name: 'Warranties', path: '/warranties', icon: ShieldCheckIcon },
        { name: 'Print Barcode', path: '/print/barcode', icon: PrinterIcon },
        { name: 'Print QR', path: '/print/qr', icon: QrCodeIcon },
        { name: 'Stock Management', path: '/stock/manage', icon: ArchiveBoxIcon },
      ]
    },
    {
      title: 'Customers & Team',
      items: [
        { name: 'Customers', path: '/customers', icon: UserGroupIcon },
        { name: 'Employees', path: '/employees', icon: UserIcon },
      ]
    },
    {
      title: 'Finance & Operations',
      items: [
        { name: 'Purchases', path: '/purchases', icon: ShoppingBagIcon },
        { name: 'Purchase Orders', path: '/purchase-orders', icon: ClipboardDocumentListIcon },
        { name: 'Expenses', path: '/expenses', icon: CurrencyDollarIcon },
        { name: 'Coupons & Discounts', path: '/coupons', icon: GiftIcon },
        { name: 'Gift Cards', path: '/gift-cards', icon: TicketIcon },
      ]
    },
    {
      title: 'Analytics & Intelligence',
      items: [
        { name: 'Sales Forecasting', path: '/ai/forecasting', icon: ChartBarIcon },
        { name: 'Market Insights', path: '/ai/insights', icon: LightBulbIcon },
        { name: 'Financial Analysis', path: '/ai/finance', icon: PresentationChartLineIcon },
        { name: 'Reports', path: '/reports', icon: ChartBarIcon },
      ]
    },
    {
      title: 'Settings',
      items: [
        { name: 'Settings', path: '/settings', icon: CogIcon },
        // Billing: owner-only (non-owners land on a dead-end page)
        ...(user?.orgRole === 'owner' ? [{ name: 'Billing & Plans', path: '/billing', icon: CreditCardIcon }] : []),
        // User Access & Company Profile: owner or org admin
        ...(['owner', 'admin'].includes(user?.orgRole)
          ? [
              { name: 'User Access', path: '/admin/users', icon: UserIcon },
              { name: 'Company Profile', path: '/admin/company', icon: BuildingOfficeIcon },
            ]
          : []),
      ]
    }
  ];

  const cashierSections = [
    {
      title: 'Main',
      items: [
        { name: 'POS Terminal', path: '/dashboard', icon: ShoppingCartIcon },
        { name: 'My Sales', path: '/my-sales', icon: BanknotesIcon },
        { name: 'Products Catalog', path: '/products', icon: CubeIcon },
        { name: 'App Updates', onClick: openAppUpdateModal, icon: ArrowPathIcon },
      ]
    },
    {
      title: 'Operations',
      items: [
        { name: 'Customers', path: '/customers', icon: UserGroupIcon },
        { name: 'Invoices', path: '/invoices', icon: DocumentTextIcon },
        { name: 'Sales Returns', path: '/sales/returns', icon: ArrowUturnLeftIcon }
      ]
    },
    ...(user?.orgRole === 'owner' ? [
      {
        title: 'Account',
        items: [
          { name: 'Billing & Plans', path: '/billing', icon: CreditCardIcon },
        ]
      }
    ] : [])
  ];

  const sidebarSections = variant === 'admin' ? menuSections : cashierSections;

  const isActive = (path) => {
    return location.pathname === path || (path !== '/dashboard' && location.pathname.startsWith(path + '/'));
  };

  const toggleSection = (sectionTitle) => {
    setExpandedSections(prev => ({
      ...prev,
      [sectionTitle]: !prev[sectionTitle]
    }));
  };

  useEffect(() => {
    const newExpandedSections = {};
    sidebarSections.forEach(section => {
      const hasActiveItem = section.items.some(item => isActive(item.path));
      if (hasActiveItem) {
        newExpandedSections[section.title] = true;
      }
    });
    if (Object.keys(newExpandedSections).length === 0 && sidebarSections.length > 0) {
      newExpandedSections[sidebarSections[0].title] = true;
    }
    setExpandedSections(newExpandedSections);
  }, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setHoveredTooltip(null);
  }, [location.pathname, isCollapsed]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleResize = () => {
      setIsDesktop(window.innerWidth >= 1024);
      setHoveredTooltip(null);
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setHoveredTooltip(null);
        if (isOpen) {
          onClose?.();
        }
      }
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('keydown', handleKeyDown);
    handleResize();
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  // Lock body scroll on mobile when drawer is open
  useEffect(() => {
    if (typeof document === 'undefined') return;

    if (isOpen && !isDesktop) {
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = prevOverflow;
      };
    } else {
      document.body.style.overflow = '';
    }
  }, [isOpen, isDesktop]);

  // Focus close button on mobile drawer open for accessibility
  useEffect(() => {
    if (isOpen && !isDesktop) {
      const timer = setTimeout(() => {
        closeButtonRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isOpen, isDesktop]);

  const handleItemHover = (e, item, sectionTitle) => {
    if (!isCollapsed || !isDesktop) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setHoveredTooltip({
      name: item.name,
      category: sectionTitle,
      top: rect.top + rect.height / 2,
      left: Math.max(rect.right + 12, 104),
    });
  };

  const handleItemLeave = () => {
    setHoveredTooltip(null);
  };

  const renderNavItem = (item, sectionTitle) => {
    if (item.onClick) {
      if (isCollapsed && isDesktop) {
        const isItemHovered = hoveredTooltip?.name === item.name;
        return (
          <div key={item.name} className="flex justify-center my-1">
            <button
              type="button"
              onClick={item.onClick}
              aria-label={item.name}
              title={item.name}
              aria-describedby={isItemHovered ? 'sidebar-collapsed-tooltip' : undefined}
              onMouseEnter={(e) => handleItemHover(e, item, sectionTitle)}
              onMouseLeave={handleItemLeave}
              onFocus={(e) => handleItemHover(e, item, sectionTitle)}
              onBlur={handleItemLeave}
              className="flex items-center justify-center w-10 h-10 rounded-xl transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 text-text-secondary hover:bg-surface-2 hover:text-text-primary"
            >
              <item.icon className="h-5 w-5 shrink-0" />
            </button>
          </div>
        );
      }

      return (
        <button
          key={item.name}
          type="button"
          onClick={() => {
            handleNavClick();
            item.onClick();
          }}
          className="w-full group relative flex items-center px-3 py-2 text-small rounded-xl transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 text-text-secondary hover:bg-surface-2 hover:text-text-primary font-normal text-left"
        >
          <item.icon
            className="mr-3 shrink-0 h-5 w-5 transition-colors duration-150 text-text-muted group-hover:text-text-secondary"
          />
          <span className="truncate">{item.name}</span>
        </button>
      );
    }

    const active = isActive(item.path);

    if (isCollapsed && isDesktop) {
      const isItemHovered = hoveredTooltip?.name === item.name;
      return (
        <div key={item.path} className="flex justify-center my-1">
          <Link
            to={item.path}
            aria-current={active ? 'page' : undefined}
            aria-label={item.name}
            title={item.name}
            aria-describedby={isItemHovered ? 'sidebar-collapsed-tooltip' : undefined}
            onMouseEnter={(e) => handleItemHover(e, item, sectionTitle)}
            onMouseLeave={handleItemLeave}
            onFocus={(e) => handleItemHover(e, item, sectionTitle)}
            onBlur={handleItemLeave}
            className={`flex items-center justify-center w-10 h-10 rounded-xl transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
              active
                ? 'bg-primary text-white shadow-md'
                : 'text-text-secondary hover:bg-surface-2 hover:text-text-primary'
            }`}
          >
            <item.icon className="h-5 w-5 shrink-0" />
          </Link>
        </div>
      );
    }

    return (
      <Link
        key={item.path}
        to={item.path}
        onClick={handleNavClick}
        aria-current={active ? 'page' : undefined}
        className={`group relative flex items-center px-3 py-2 text-small rounded-xl transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
          active
            ? 'bg-primary/10 text-primary font-semibold border-l-2 border-primary pl-2.5 shadow-2xs'
            : 'text-text-secondary hover:bg-surface-2 hover:text-text-primary font-normal'
        }`}
      >
        <item.icon
          className={`mr-3 shrink-0 h-5 w-5 transition-colors duration-150 ${
            active
              ? 'text-primary'
              : 'text-text-muted group-hover:text-text-secondary'
          }`}
        />
        <span className="truncate">{item.name}</span>
      </Link>
    );
  };

  const renderSection = (section) => {
    const isExpanded = expandedSections[section.title];

    if (isCollapsed && isDesktop) {
      return (
        <div key={section.title} className="py-2 border-b border-border-default/50 last:border-b-0">
          <div className="space-y-1">
            {section.items.map(item => renderNavItem(item, section.title))}
          </div>
        </div>
      );
    }

    return (
      <div key={section.title} className="mb-2.5">
        <button
          onClick={() => toggleSection(section.title)}
          className="flex items-center justify-between w-full px-3 py-1.5 text-caption font-semibold text-text-muted uppercase tracking-wider hover:text-text-secondary transition-colors duration-150 group rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-expanded={Boolean(isExpanded)}
          aria-controls={`sidebar-section-${section.title}`}
        >
          <span className="flex items-center">
            {section.title}
          </span>
          {isExpanded ? (
            <ChevronDownIcon className="h-4 w-4 text-text-muted transition-transform duration-200" />
          ) : (
            <ChevronRightIcon className="h-4 w-4 text-text-muted transition-transform duration-200" />
          )}
        </button>
        
        <div
          id={`sidebar-section-${section.title}`}
          className={`overflow-hidden transition-all duration-200 ease-out ${
            isExpanded ? 'max-h-[800px] opacity-100 mt-1' : 'max-h-0 opacity-0'
          }`}
          role="group"
          aria-hidden={!isExpanded}
        >
          <div className="space-y-0.5 pl-1">
            {section.items.map(item => renderNavItem(item, section.title))}
          </div>
        </div>
      </div>
    );
  };

  const sidebarWidthClass = isDesktop
    ? isCollapsed
      ? 'lg:w-20'
      : 'lg:w-64 2xl:w-72'
    : 'w-[min(340px,86vw)] sm:w-[340px]';

  return (
    <>
      {/* Mobile Backdrop Overlay */}
      <div 
        className={`fixed inset-0 bg-stone-950/50 backdrop-blur-xs transition-opacity duration-300 ease-in-out motion-reduce:transition-none lg:hidden ${
          isOpen ? 'opacity-100 z-40' : 'opacity-0 pointer-events-none invisible'
        }`}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Floating Card Sidebar Shell (Desktop) / Slide-out Drawer (Mobile) */}
      <div
        className={`fixed z-40 bg-surface flex flex-col overflow-hidden transition-all duration-300 ease-in-out motion-reduce:transition-none
          ${sidebarWidthClass}
          ${/* Mobile: Slide-out drawer from left, full viewport height */ ''}
          inset-y-0 left-0 border-r border-border-default shadow-2xl
          ${/* Desktop: Floating card layout */ ''}
          lg:inset-y-auto lg:top-4 lg:bottom-4 lg:left-4 lg:border lg:border-border-default lg:shadow-floating lg:rounded-2xl
          ${/* Transform & Visibility */ ''}
          ${isOpen
            ? 'translate-x-0 opacity-100 visible'
            : '-translate-x-full opacity-0 invisible pointer-events-none lg:translate-x-0 lg:opacity-100 lg:visible lg:pointer-events-auto'
          }
        `}
        role="navigation"
        aria-labelledby={sidebarLabelId}
        aria-hidden={!isOpen && !isDesktop}
      >
        {/* Sidebar Header with Brand & Desktop Collapse Toggle */}
        <div className={`flex items-center justify-between h-14 border-b border-border-default bg-surface shrink-0 ${isCollapsed && isDesktop ? 'px-3 justify-center' : 'px-4'}`}>
          <h1 id={sidebarLabelId} className="sr-only">
            {variant === 'admin' ? 'Zabi One Admin' : 'Zabi One'}
          </h1>
          <div className="flex items-center gap-2.5 overflow-hidden">
            {isCollapsed && isDesktop ? (
              <div className="flex items-center justify-center">
                <ZabiLogo variant="icon" className="h-8 w-auto text-text-primary" />
              </div>
            ) : (
              <div className="flex flex-col min-w-0 justify-center">
                <div className="flex items-center gap-2">
                  <ZabiLogo variant="horizontal" className="h-8 w-auto text-text-primary shrink-0" />
                  {variant === 'admin' && (
                    <span className="px-2 py-0.5 text-caption font-semibold uppercase tracking-wider bg-primary/10 text-primary border border-primary/20 rounded-md">
                      Admin
                    </span>
                  )}
                </div>
                <p className="text-caption text-text-muted font-medium truncate">
                  {user?.organization?.name || (variant === 'admin' ? 'Enterprise' : 'Terminal')}
                </p>
              </div>
            )}
          </div>

          {/* Desktop Collapse Toggle */}
          <button
            type="button"
            onClick={onToggleCollapse}
            className="touch-target hidden lg:flex p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors focus:outline-none focus:ring-2 focus:ring-primary/40"
            title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label="Toggle sidebar collapse"
          >
            {isCollapsed ? (
              <CollapseRightIcon className="h-4 w-4" />
            ) : (
              <ChevronLeftIcon className="h-4 w-4" />
            )}
          </button>

          {/* Mobile Close Button */}
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="touch-target lg:hidden p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors duration-150 focus:outline-none focus:ring-2 focus:ring-primary/40"
            aria-label="Close navigation menu"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        {/* Branch Switcher / Store Badge for Mobile & Sidebar */}
        {(!isCollapsed || !isDesktop) && (
          <div className="px-3 pt-3 pb-2 border-b border-border-default/60 shrink-0">
            <BranchSwitcher variant="sidebar" onSwitch={() => { if (!isDesktop) onClose?.(); }} />
          </div>
        )}

        {/* Navigation Groups Container */}
        <div
          onScroll={handleItemLeave}
          className={`flex-1 overflow-y-auto scrollbar-thin space-y-2 ${isCollapsed && isDesktop ? 'px-2 py-3' : 'px-3 py-3'}`}
        >
          <nav aria-label="Primary navigation">
            {sidebarSections.map(renderSection)}
          </nav>
        </div>

        {/* Anchored User Profile & Utility Footer */}
        <div className={`border-t border-border-default bg-surface-2/40 shrink-0 ${isCollapsed && isDesktop ? 'p-2.5 flex justify-center' : 'p-3.5'}`}>
          <div className="flex items-center gap-2.5">
            <div className="flex-shrink-0">
              <div
                title={isCollapsed && isDesktop ? (user?.name || 'User Profile') : undefined}
                className="w-8 h-8 rounded-xl bg-primary text-white font-bold text-caption flex items-center justify-center shadow-2xs"
              >
                {user?.name?.[0]?.toUpperCase() || 'U'}
              </div>
            </div>
            {(!isCollapsed || !isDesktop) && (
              <div className="flex-1 min-w-0">
                <p className="text-small font-semibold text-text-primary truncate">{user?.name || 'User'}</p>
                <p className="text-caption text-text-muted truncate">{user?.email}</p>
              </div>
            )}
          </div>

          {/* Mobile-only Account & Logout Actions */}
          {!isDesktop && (
            <div className="mt-3 pt-2.5 border-t border-border-default/60 flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  openAppUpdateModal();
                }}
                className="flex-1 touch-target flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-caption font-semibold text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors border border-border-default/60"
                title="Check for App Updates"
                aria-label="Check for App Updates"
              >
                <ArrowPathIcon className="h-4 w-4" />
                <span>Updates</span>
              </button>
              {canManageSettings && (
                <Link
                  to="/settings"
                  onClick={handleNavClick}
                  className="flex-1 touch-target flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-caption font-semibold text-text-secondary hover:text-text-primary hover:bg-surface-2 transition-colors border border-border-default/60"
                >
                  <CogIcon className="h-4 w-4" />
                  <span>Settings</span>
                </Link>
              )}
              <button
                type="button"
                onClick={handleLogout}
                className="flex-1 touch-target flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-caption font-semibold text-danger hover:bg-danger/10 transition-colors border border-danger/20"
                title="Sign Out"
                aria-label="Sign Out"
              >
                <ArrowRightOnRectangleIcon className="h-4 w-4" />
                <span>Sign Out</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Floating Hover Tooltip for Collapsed Mode (Rendered outside overflow-hidden sidebar shell) */}
      {isCollapsed && isDesktop && hoveredTooltip && (
        <div
          role="tooltip"
          id="sidebar-collapsed-tooltip"
          style={{
            top: `${hoveredTooltip.top}px`,
            left: `${hoveredTooltip.left}px`,
          }}
          className="fixed z-50 -translate-y-1/2 pointer-events-none transition-all duration-150 ease-out flex items-center"
        >
          <div className="w-1.5 h-1.5 bg-text-primary rotate-45 -mr-0.5 shrink-0" />
          <div className="bg-text-primary text-surface text-caption font-semibold px-3 py-1.5 rounded-xl shadow-floating whitespace-nowrap flex items-center gap-1.5 border border-border-default/20">
            <span>{hoveredTooltip.name}</span>
            {hoveredTooltip.category && (
              <span className="text-[10px] opacity-75 font-normal tracking-wide">
                • {hoveredTooltip.category}
              </span>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default ModernSidebar;
