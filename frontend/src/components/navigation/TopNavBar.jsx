import React from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Link, useNavigate } from 'react-router-dom';
import { Menu, Transition } from '@headlessui/react';
import {
  BuildingStorefrontIcon,
  ChevronDownIcon,
  MagnifyingGlassIcon,
  Squares2X2Icon,
  ArrowRightOnRectangleIcon,
  ArrowPathIcon,
  UserIcon,
  SunIcon,
  MoonIcon,
} from '@heroicons/react/24/outline';
import { ShoppingCartIcon } from '@heroicons/react/24/solid';
import { logout } from '../../store/slices/authSlice';
import NotificationDropdown from '../NotificationDropdown';
import BranchSwitcher from './BranchSwitcher';
import { useTheme } from '../../providers/ThemeProvider';
import { isManagerTier } from '../../utils/roles';
import { openAppUpdateModal } from '../modals/AppUpdateModal';

const TopNavBar = ({ onMenuClick, className = '', isSidebarOpen }) => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { resolvedTheme, toggleTheme } = useTheme();

  const user = useSelector((state) => state.auth?.user);

  const handleLogout = () => {
    dispatch(logout());
    navigate('/login');
  };

  return (
    <header className={`sticky top-2 sm:top-4 z-30 px-2 sm:px-6 mb-3 sm:mb-6 ${className}`}>
      <div className="mx-auto w-full max-w-[1440px] min-w-0 bg-surface border border-border-default shadow-floating rounded-2xl h-14 px-2 sm:px-4 flex items-center justify-between gap-1 sm:gap-4 transition-colors duration-200">
        
        {/* Left Side: Mobile Menu Toggle & Brand */}
        <div className="flex min-w-0 items-center gap-1 sm:gap-3 shrink-0">
          <button
            type="button"
            className="touch-target lg:hidden p-2.5 rounded-xl text-text-secondary hover:text-text-primary hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-primary/40 transition-colors"
            onClick={() => onMenuClick && onMenuClick()}
            aria-label="Open navigation menu"
            aria-expanded={Boolean(isSidebarOpen)}
          >
            <Squares2X2Icon className="h-5 w-5" />
          </button>

          <Link to="/" aria-label="Zana POS home" className="flex min-w-0 items-center gap-2 lg:hidden">
            <div className="w-8 h-8 bg-primary/10 border border-primary/20 rounded-xl flex items-center justify-center text-primary shadow-2xs">
              <BuildingStorefrontIcon className="h-4 w-4" />
            </div>
            <span className="hidden min-[440px]:inline text-body font-bold text-text-primary tracking-tight">
              Zana POS
            </span>
          </Link>
        </div>

        {/* Center: Global Search Bar */}
        <div className="hidden lg:flex flex-1 max-w-lg items-center">
          <div className="relative w-full">
            <div className="pointer-events-none absolute inset-y-0 left-0 pl-3.5 flex items-center">
              <MagnifyingGlassIcon className="h-4 w-4 text-text-muted" aria-hidden="true" />
            </div>
            <label htmlFor="global-search" className="sr-only">Search</label>
            <input
              id="global-search"
              type="search"
              placeholder="Search products, sales, customers (Press ⌘K)..."
              className="block w-full rounded-xl border border-border-default bg-surface-2 py-2 pl-10 pr-12 text-small text-text-primary placeholder-text-muted focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary transition-all duration-150"
            />
            <div className="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none">
              <kbd className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-mono text-text-muted bg-surface border border-border-default rounded-md shadow-2xs">
                ⌘K
              </kbd>
            </div>
          </div>
        </div>

        {/* Right Side Actions — Baseline Aligned Height */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-2.5">
          
          {/* Store / Workspace Switcher */}
          <div className="hidden md:block">
            <BranchSwitcher variant="topbar" />
          </div>

          {/* Quick POS Terminal Button */}
          <Link
            to="/pos"
            aria-label="Open POS terminal"
            className="h-11 min-w-11 sm:h-9 sm:min-w-0 inline-flex items-center justify-center sm:justify-start gap-1.5 px-2 sm:px-3.5 rounded-xl text-small font-semibold text-white bg-primary hover:bg-primary-hover active:bg-primary-active shadow-sm transition-all duration-150"
          >
            <ShoppingCartIcon className="h-4 w-4" aria-hidden="true" />
            <span className="hidden md:inline">POS Terminal</span>
          </Link>

          {/* Light / Dark Mode Toggle Button */}
          <button
            type="button"
            onClick={toggleTheme}
            className="h-11 w-11 sm:h-9 sm:w-9 flex shrink-0 items-center justify-center rounded-xl border border-border-default bg-surface hover:bg-surface-2 text-text-secondary hover:text-text-primary transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-primary/40 shadow-2xs"
            title={`Switch to ${resolvedTheme === 'dark' ? 'Light' : 'Dark'} mode`}
            aria-label="Toggle theme"
          >
            {resolvedTheme === 'dark' ? (
              <SunIcon className="h-4 w-4 text-amber-400 transition-transform duration-200 rotate-0 hover:rotate-45" />
            ) : (
              <MoonIcon className="h-4 w-4 text-text-secondary transition-transform duration-200 rotate-0 hover:-rotate-12" />
            )}
          </button>

          {/* Notifications Dropdown */}
          <NotificationDropdown />

          {/* User Profile Menu */}
          <Menu as="div" className="relative">
            <Menu.Button aria-label="Open user menu" className="h-11 min-w-11 sm:h-9 sm:min-w-0 flex shrink-0 items-center gap-2 px-2 border border-border-default rounded-xl bg-surface hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-primary/40 transition-colors shadow-2xs">
              <div className="w-6 h-6 rounded-lg bg-primary text-white font-semibold text-caption flex items-center justify-center shadow-2xs">
                {user?.name?.[0]?.toUpperCase() || 'U'}
              </div>
              <ChevronDownIcon className="h-3.5 w-3.5 text-text-muted hidden sm:block" />
            </Menu.Button>

            <Transition
              enter="transition duration-150 ease-out"
              enterFrom="transform scale-95 opacity-0"
              enterTo="transform scale-100 opacity-100"
              leave="transition duration-100 ease-in"
              leaveFrom="transform scale-100 opacity-100"
              leaveTo="transform scale-95 opacity-0"
            >
              <Menu.Items className="absolute right-0 mt-2 w-56 origin-top-right rounded-2xl bg-surface border border-border-default shadow-modal p-1.5 z-50 focus:outline-none">
                <div className="px-3.5 py-2.5 border-b border-border-default mb-1">
                  <p className="text-small font-semibold text-text-primary">{user?.name || 'User'}</p>
                  <p className="text-caption text-text-muted truncate">{user?.email}</p>
                </div>
                {isManagerTier(user?.role) && (
                  <Menu.Item>
                    {({ active }) => (
                      <Link to="/settings" className={`flex items-center gap-2.5 px-3 py-2 text-small rounded-xl ${active ? 'bg-surface-2 text-text-primary' : 'text-text-secondary'}`}>
                        <UserIcon className="h-4 w-4 text-text-muted" />
                        Profile & Settings
                      </Link>
                    )}
                  </Menu.Item>
                )}
                <Menu.Item>
                  {({ active }) => (
                    <button
                      type="button"
                      onClick={openAppUpdateModal}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 text-small rounded-xl transition-colors ${active ? 'bg-surface-2 text-text-primary' : 'text-text-secondary'}`}
                    >
                      <ArrowPathIcon className="h-4 w-4 text-text-muted" />
                      Check for Updates
                    </button>
                  )}
                </Menu.Item>
                <Menu.Item>
                  {({ active }) => (
                    <button onClick={handleLogout} className={`w-full flex items-center gap-2.5 px-3 py-2 text-small rounded-xl text-danger font-medium ${active ? 'bg-danger/10' : ''}`}>
                      <ArrowRightOnRectangleIcon className="h-4 w-4" />
                      Sign Out
                    </button>
                  )}
                </Menu.Item>
              </Menu.Items>
            </Transition>
          </Menu>

        </div>
      </div>
    </header>
  );
};

export default TopNavBar;