import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore, combineReducers } from '@reduxjs/toolkit';
import authReducer from '../store/slices/authSlice';
import shopReducer from '../store/slices/shopSlice';
import settingsReducer from '../store/slices/settingsSlice';
import Settings from '../pages/Settings';
import AppUpdateSettingsPanel from '../components/settings/AppUpdateSettingsPanel';
import * as nativeUpdater from '../utils/nativeUpdater';
import { appUpdateAPI } from '../services/api';

jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
  },
  settingsAPI: {
    getAll: jest.fn().mockResolvedValue({ data: {} }),
    update: jest.fn(),
    reset: jest.fn(),
    getCurrency: jest.fn().mockResolvedValue({ data: {} }),
  },
  appUpdateAPI: {
    getLatest: jest.fn(),
    getAdminManifest: jest.fn(),
    publishAdminManifest: jest.fn(),
  },
  authAPI: {},
  shopAPI: {},
}));

function renderWithStore(ui, initialRole = 'admin') {
  const store = configureStore({
    reducer: combineReducers({
      auth: authReducer,
      shop: shopReducer,
      settings: settingsReducer,
    }),
    preloadedState: {
      auth: {
        user: { id: 1, name: 'Warren', role: initialRole },
        token: 'test-token',
        isAuthenticated: true,
      },
    },
  });

  return render(<Provider store={store}>{ui}</Provider>);
}

describe('Settings > App Updates Tab & Feature', () => {
  beforeEach(() => {
    window.localStorage.clear();
    jest.clearAllMocks();
  });

  it('renders App Updates tab in Settings and switches to it', async () => {
    renderWithStore(<Settings />);

    const updateTabBtn = screen.getByRole('button', { name: /App Updates/i });
    expect(updateTabBtn).toBeInTheDocument();

    fireEvent.click(updateTabBtn);

    expect(await screen.findByText('App Updates & Version')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Check for Updates/i })).toBeInTheDocument();
  });

  it('switches to App Updates tab when clicking Check for Updates from General tab', async () => {
    renderWithStore(<Settings />);

    const quickJumpBtn = screen.getByRole('button', { name: /Check for Updates/i });
    expect(quickJumpBtn).toBeInTheDocument();

    fireEvent.click(quickJumpBtn);

    expect(await screen.findByText('App Updates & Version')).toBeInTheDocument();
    expect(screen.getByText('Installed Version')).toBeInTheDocument();
  });

  it('checks for updates and reports up-to-date when server has no new version', async () => {
    jest.spyOn(nativeUpdater, 'checkForAppUpdate').mockResolvedValueOnce({
      available: false,
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      releaseNotes: null,
    });

    renderWithStore(<AppUpdateSettingsPanel currentUser={{ role: 'admin' }} />);

    const checkBtn = screen.getByRole('button', { name: /Check for Updates/i });
    fireEvent.click(checkBtn);

    expect(await screen.findByText("You're on the latest version!")).toBeInTheDocument();
  });

  it('shows update available banner, downloads update, and displays restart button', async () => {
    jest.spyOn(nativeUpdater, 'checkForAppUpdate').mockResolvedValueOnce({
      available: true,
      currentVersion: '1.0.0',
      latestVersion: '1.0.1',
      releaseNotes: 'Fixed receipt alignment and faster barcode scanner',
      mandatory: false,
      bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.1.zip',
    });

    jest.spyOn(nativeUpdater, 'downloadAndStageUpdate').mockResolvedValueOnce({
      success: true,
      bundleId: 'bundle-xyz',
    });

    const applySpy = jest.spyOn(nativeUpdater, 'applyNativeUpdate').mockResolvedValueOnce();

    renderWithStore(<AppUpdateSettingsPanel currentUser={{ role: 'admin' }} />);

    fireEvent.click(screen.getByRole('button', { name: /Check for Updates/i }));

    expect(await screen.findByText(/New Release Available: v1.0.1/i)).toBeInTheDocument();
    expect(screen.getByText(/Fixed receipt alignment and faster barcode scanner/i)).toBeInTheDocument();

    const downloadBtn = screen.getByRole('button', { name: /Download Update/i });
    fireEvent.click(downloadBtn);

    expect(await screen.findByText('Update Ready to Apply!')).toBeInTheDocument();

    const restartBtn = screen.getByRole('button', { name: /Restart App Now/i });
    fireEvent.click(restartBtn);

    expect(applySpy).toHaveBeenCalledWith({ bundleId: 'bundle-xyz' });
  });

  it('toggles automatic background updates preference in localStorage', () => {
    renderWithStore(<AppUpdateSettingsPanel currentUser={{ role: 'admin' }} />);

    const toggle = screen.getByLabelText(/Automatic Background Updates/i);
    expect(toggle.checked).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(window.localStorage.getItem('zana.autoUpdate.enabled')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(window.localStorage.getItem('zana.autoUpdate.enabled')).toBe('true');
  });

  it('renders Super-Admin OTA Server Manifest inspector when user is super_admin', async () => {
    appUpdateAPI.getAdminManifest.mockResolvedValueOnce({
      data: {
        manifest: {
          version: '1.0.0',
          bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.0.zip',
          releaseNotes: 'Initial release',
        },
      },
    });

    renderWithStore(<AppUpdateSettingsPanel currentUser={{ role: 'super_admin' }} />, 'super_admin');

    const inspectBtn = screen.getByRole('button', { name: /Inspect Manifest/i });
    expect(inspectBtn).toBeInTheDocument();

    fireEvent.click(inspectBtn);

    expect(await screen.findByText(/bundle-1.0.0.zip/i)).toBeInTheDocument();
  });
});
