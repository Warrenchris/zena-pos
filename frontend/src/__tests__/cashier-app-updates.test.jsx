import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { configureStore, combineReducers } from '@reduxjs/toolkit';
import authReducer from '../store/slices/authSlice';
import shopReducer from '../store/slices/shopSlice';
import settingsReducer from '../store/slices/settingsSlice';
import TopNavBar from '../components/navigation/TopNavBar';
import ModernSidebar from '../components/ModernSidebar';
import AppUpdateModal, { OPEN_APP_UPDATE_MODAL_EVENT } from '../components/modals/AppUpdateModal';
import NativeUpdatePrompt from '../components/pwa/NativeUpdatePrompt';
import * as nativeUpdater from '../utils/nativeUpdater';
import * as capacitorEnv from '../utils/capacitorEnv';

jest.mock('../components/navigation/BranchSwitcher', () => () => <div data-testid="branch-switcher" />);
jest.mock('../components/NotificationDropdown', () => () => <div data-testid="notification-dropdown" />);
jest.mock('../providers/ThemeProvider', () => ({
  useTheme: () => ({ resolvedTheme: 'light', toggleTheme: jest.fn() }),
}));

function makeStore(role = 'cashier') {
  return configureStore({
    reducer: combineReducers({
      auth: authReducer,
      shop: shopReducer,
      settings: settingsReducer,
    }),
    preloadedState: {
      auth: {
        token: 'mock-token',
        user: { id: 10, role, name: 'Cashier Jane', email: 'cashier@example.com' },
        shop: { id: 1, name: 'Main Shop' },
        loading: false,
        error: null,
      },
      shop: {
        shop: { id: 1, name: 'Main Shop' },
        accessibleShops: [{ id: 1, name: 'Main Shop', isCurrent: true }],
        loading: false,
      },
      settings: {
        businessName: 'Zana POS Store',
        settings: {},
        loading: false,
      },
    },
  });
}

describe('Cashier App Updates Feature', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  describe('TopNavBar Check for Updates access for Cashiers', () => {
    it('renders "Check for Updates" in user menu for cashier and dispatches open event', async () => {
      const store = makeStore('cashier');
      const openModalSpy = jest.fn();
      window.addEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);

      render(
        <Provider store={store}>
          <MemoryRouter>
            <TopNavBar onMenuClick={jest.fn()} isSidebarOpen={false} />
          </MemoryRouter>
        </Provider>
      );

      const userMenuBtn = screen.getByLabelText(/open user menu/i);
      fireEvent.click(userMenuBtn);

      const checkUpdatesBtn = await screen.findByRole('menuitem', { name: /check for updates/i });
      expect(checkUpdatesBtn).toBeInTheDocument();

      fireEvent.click(checkUpdatesBtn);
      expect(openModalSpy).toHaveBeenCalledTimes(1);

      window.removeEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);
    });
  });

  describe('ModernSidebar Updates access for Cashiers', () => {
    it('renders "Updates" button in mobile drawer footer for cashier', () => {
      window.innerWidth = 500;
      const store = makeStore('cashier');
      const openModalSpy = jest.fn();
      window.addEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);

      render(
        <Provider store={store}>
          <MemoryRouter>
            <ModernSidebar
              isOpen={true}
              onClose={jest.fn()}
              user={{ name: 'Cashier Jane', role: 'cashier' }}
              variant="cashier"
            />
          </MemoryRouter>
        </Provider>
      );

      const updatesBtn = screen.getByRole('button', { name: /check for app updates/i });
      expect(updatesBtn).toBeInTheDocument();

      fireEvent.click(updatesBtn);
      expect(openModalSpy).toHaveBeenCalledTimes(1);

      window.removeEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);
    });

    it('renders "App Updates" item in cashier navigation list', () => {
      const store = makeStore('cashier');
      const openModalSpy = jest.fn();
      window.addEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);

      render(
        <Provider store={store}>
          <MemoryRouter>
            <ModernSidebar
              isOpen={true}
              onClose={jest.fn()}
              user={{ name: 'Cashier Jane', role: 'cashier' }}
              variant="cashier"
            />
          </MemoryRouter>
        </Provider>
      );

      const appUpdatesNavItem = screen.getByRole('button', { name: /^App Updates$/i });
      expect(appUpdatesNavItem).toBeInTheDocument();

      fireEvent.click(appUpdatesNavItem);
      expect(openModalSpy).toHaveBeenCalledTimes(1);

      window.removeEventListener(OPEN_APP_UPDATE_MODAL_EVENT, openModalSpy);
    });
  });

  describe('AppUpdateModal workflow', () => {
    it('opens via global event and displays up-to-date status', async () => {
      jest.spyOn(nativeUpdater, 'getActiveAppVersion').mockResolvedValue('1.0.2');
      jest.spyOn(nativeUpdater, 'checkForAppUpdate').mockResolvedValue({
        available: false,
        currentVersion: '1.0.2',
        latestVersion: '1.0.2',
        releaseNotes: null,
      });

      render(<AppUpdateModal />);

      // Trigger open event
      fireEvent(window, new CustomEvent(OPEN_APP_UPDATE_MODAL_EVENT));

      expect(await screen.findByText('App Updates')).toBeInTheDocument();
      expect(await screen.findByText("You're on the latest version!")).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /check again/i })).toBeInTheDocument();
    });

    it('downloads and stages update when a newer version is available', async () => {
      jest.spyOn(nativeUpdater, 'getActiveAppVersion').mockResolvedValue('1.0.0');
      jest.spyOn(nativeUpdater, 'checkForAppUpdate').mockResolvedValue({
        available: true,
        currentVersion: '1.0.0',
        latestVersion: '1.0.2',
        checksum: '7035961eec4ae36b3dc5a3b352dacf515eedd0a5748c7f1a38243d0e63d27f01',
        releaseNotes: 'Performance improvements and bug fixes',
        bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.2.zip',
      });
      const downloadSpy = jest.spyOn(nativeUpdater, 'downloadAndStageUpdate').mockResolvedValue({
        success: true,
        bundleId: 'bundle-1.0.2',
      });
      const applySpy = jest.spyOn(nativeUpdater, 'applyNativeUpdate').mockResolvedValue();

      render(<AppUpdateModal isOpen={true} onClose={jest.fn()} />);

      expect(await screen.findByText(/New Update Ready: v1.0.2/i)).toBeInTheDocument();
      expect(screen.getByText('Performance improvements and bug fixes')).toBeInTheDocument();

      const downloadBtn = screen.getByRole('button', { name: /download & install update/i });
      fireEvent.click(downloadBtn);

      expect(downloadSpy).toHaveBeenCalledWith({
        bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.2.zip',
        version: '1.0.2',
        checksum: '7035961eec4ae36b3dc5a3b352dacf515eedd0a5748c7f1a38243d0e63d27f01',
      });

      const restartBtn = await screen.findByRole('button', { name: /restart now to apply update/i });
      expect(restartBtn).toBeInTheDocument();

      fireEvent.click(restartBtn);
      expect(applySpy).toHaveBeenCalledWith({ bundleId: 'bundle-1.0.2' });
    });
  });

  describe('NativeUpdatePrompt background check', () => {
    it('renders prompt when background OTA update is available on native platform', async () => {
      jest.spyOn(capacitorEnv, 'isNativeApp').mockReturnValue(true);
      const applyNowMock = jest.fn();

      jest.spyOn(nativeUpdater, 'checkAndDownloadNativeUpdate').mockImplementation(async ({ onUpdateAvailable }) => {
        onUpdateAvailable({
          version: '1.0.2',
          releaseNotes: 'Fresh update ready',
          applyNow: applyNowMock,
        });
      });

      render(<NativeUpdatePrompt />);

      // Fast-forward timeout
      await waitFor(() => {
        expect(screen.getByText(/Update Ready \(v1.0.2\)/i)).toBeInTheDocument();
      }, { timeout: 5000 });

      const restartBtn = screen.getByRole('button', { name: /restart now/i });
      fireEvent.click(restartBtn);
      expect(applyNowMock).toHaveBeenCalledTimes(1);
    });
  });
});
