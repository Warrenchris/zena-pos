import React, { useEffect, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  CheckCircleIcon,
  CloudArrowUpIcon,
  DevicePhoneMobileIcon,
  ExclamationTriangleIcon,
  GlobeAltIcon,
  InformationCircleIcon,
  ServerStackIcon,
  SparklesIcon,
} from '@heroicons/react/24/outline';
import { isNativeAndroid, isNativeApp, isNativeIOS } from '../../utils/capacitorEnv';
import {
  applyNativeUpdate,
  checkForAppUpdate,
  DEFAULT_APP_VERSION,
  downloadAndStageUpdate,
  getActiveAppVersion,
  isAutoUpdateEnabled,
  setAutoUpdateEnabled,
} from '../../utils/nativeUpdater';
import api, { appUpdateAPI } from '../../services/api';

const LAST_CHECK_KEY = 'zana.appUpdate.lastChecked';

export default function AppUpdateSettingsPanel({ currentUser }) {
  const [currentVersion, setCurrentVersion] = useState(DEFAULT_APP_VERSION);
  const [isChecking, setIsChecking] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [updateStatus, setUpdateStatus] = useState('idle'); // 'idle' | 'up-to-date' | 'update-available' | 'downloaded' | 'error'
  const [updateInfo, setUpdateInfo] = useState(null);
  const [stagedBundleId, setStagedBundleId] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);
  const [autoUpdate, setAutoUpdate] = useState(isAutoUpdateEnabled());
  const [lastChecked, setLastChecked] = useState(() => {
    return typeof window !== 'undefined' ? window.localStorage?.getItem(LAST_CHECK_KEY) || null : null;
  });

  // Super admin manifest inspector - only for true super_admin
  const isSuperAdmin = Boolean(currentUser?.isSuperAdmin || currentUser?.role === 'super_admin');
  const [adminManifest, setAdminManifest] = useState(null);
  const [loadingAdminManifest, setLoadingAdminManifest] = useState(false);

  useEffect(() => {
    let mounted = true;
    getActiveAppVersion().then((ver) => {
      if (mounted && ver) setCurrentVersion(ver);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const handleCheckForUpdates = async () => {
    setIsChecking(true);
    setErrorMessage(null);

    try {
      const result = await checkForAppUpdate({ api });
      const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setLastChecked(nowStr);
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(LAST_CHECK_KEY, nowStr);
      }

      setUpdateInfo(result);
      if (result.available) {
        setUpdateStatus('update-available');
      } else {
        setUpdateStatus('up-to-date');
      }
    } catch (err) {
      console.warn('[AppUpdateSettingsPanel] Check update failed:', err);
      setErrorMessage(
        err?.response?.data?.message ||
        err?.message ||
        'Unable to reach update server. Please check your internet connection.'
      );
      setUpdateStatus('error');
    } finally {
      setIsChecking(false);
    }
  };

  const handleDownloadUpdate = async () => {
    if (!updateInfo || !updateInfo.bundleUrl) return;
    setIsDownloading(true);
    setErrorMessage(null);

    try {
      const res = await downloadAndStageUpdate({
        bundleUrl: updateInfo.bundleUrl,
        version: updateInfo.latestVersion,
        checksum: updateInfo.checksum,
      });
      setStagedBundleId(res?.bundleId || null);
      setUpdateStatus('downloaded');
    } catch (err) {
      console.warn('[AppUpdateSettingsPanel] Download update failed:', err);
      setErrorMessage(err?.message || 'Failed to download update bundle. Please try again.');
      setUpdateStatus('error');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleApplyUpdate = async () => {
    await applyNativeUpdate({ bundleId: stagedBundleId });
  };

  const handleToggleAutoUpdate = (e) => {
    const nextVal = e.target.checked;
    setAutoUpdate(nextVal);
    setAutoUpdateEnabled(nextVal);
  };

  const handleFetchAdminManifest = async () => {
    setLoadingAdminManifest(true);
    try {
      const res = await appUpdateAPI.getAdminManifest();
      setAdminManifest(res?.data?.manifest || null);
    } catch (err) {
      console.warn('[AppUpdateSettingsPanel] Failed to load admin manifest:', err);
      setAdminManifest({ error: 'Manifest not found or inaccessible' });
    } finally {
      setLoadingAdminManifest(false);
    }
  };

  // Determine current platform
  const platformName = isNativeIOS()
    ? 'iOS Native App'
    : isNativeAndroid()
    ? 'Android Native App'
    : 'Web Browser / Progressive Web App';

  return (
    <div className="space-y-6">
      {/* Intro / Section Header */}
      <div>
        <h3 className="text-base font-bold text-text-primary">App Updates & Version</h3>
        <p className="text-small text-text-secondary mt-1">
          Check for live Over-The-Air (OTA) updates, manage automatic update preferences, and verify your app environment.
        </p>
      </div>

      {/* Environment Diagnostics Grid */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 ${isSuperAdmin ? 'lg:grid-cols-4' : 'lg:grid-cols-2'} gap-4`}>
        {/* Platform Card */}
        <div className="p-4 rounded-2xl border border-border-default bg-surface space-y-2">
          <div className="flex items-center gap-2 text-text-muted">
            {isNativeApp() ? (
              <DevicePhoneMobileIcon className="h-5 w-5 text-primary" />
            ) : (
              <GlobeAltIcon className="h-5 w-5 text-primary" />
            )}
            <span className="text-caption font-semibold uppercase tracking-wider">Installation</span>
          </div>
          <div className="text-small font-bold text-text-primary">{platformName}</div>
          <div className="text-caption text-text-muted">
            {isNativeApp() ? 'Native Shell with Hardware APIs' : 'Standard Web Application'}
          </div>
        </div>

        {/* Current Version Card */}
        <div className="p-4 rounded-2xl border border-border-default bg-surface space-y-2">
          <div className="flex items-center gap-2 text-text-muted">
            <SparklesIcon className="h-5 w-5 text-emerald-500" />
            <span className="text-caption font-semibold uppercase tracking-wider">Installed Version</span>
          </div>
          <div className="text-small font-bold text-text-primary flex items-center gap-2">
            <span>v{currentVersion}</span>
            <span className="text-caption font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
              Active
            </span>
          </div>
          <div className="text-caption text-text-muted">Zabi One Mobile Build</div>
        </div>

        {/* Super-admin only diagnostics: Delivery Mode & Server Status */}
        {isSuperAdmin && (
          <>
            {/* Update Channel */}
            <div className="p-4 rounded-2xl border border-border-default bg-surface space-y-2">
              <div className="flex items-center gap-2 text-text-muted">
                <CloudArrowUpIcon className="h-5 w-5 text-sky-500" />
                <span className="text-caption font-semibold uppercase tracking-wider">Delivery Mode</span>
              </div>
              <div className="text-small font-bold text-text-primary">
                {isNativeApp() ? 'Live Over-The-Air (OTA)' : 'Cloud Continuous Delivery'}
              </div>
              <div className="text-caption text-text-muted">Direct bundle deployment</div>
            </div>

            {/* Cloud Backend Server */}
            <div className="p-4 rounded-2xl border border-border-default bg-surface space-y-2">
              <div className="flex items-center gap-2 text-text-muted">
                <ServerStackIcon className="h-5 w-5 text-indigo-500" />
                <span className="text-caption font-semibold uppercase tracking-wider">Server Status</span>
              </div>
              <div className="text-small font-bold text-text-primary flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                <span>Online</span>
              </div>
              <div className="text-caption text-text-muted truncate">zena-pos.onrender.com</div>
            </div>
          </>
        )}
      </div>

      {/* Main Check for Updates Action Card */}
      <div className="p-5 sm:p-6 rounded-2xl border border-border-default bg-surface space-y-5 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h4 className="text-small font-bold text-text-primary flex items-center gap-2">
              <ArrowPathIcon className="h-5 w-5 text-primary" />
              Check for App Updates
            </h4>
            <p className="text-small text-text-secondary mt-1">
              Verify with the cloud server whether a new release or hotfix is ready for this device.
            </p>
            {lastChecked && (
              <p className="text-caption text-text-muted mt-1.5">Last checked today at {lastChecked}</p>
            )}
          </div>

          <button
            type="button"
            onClick={handleCheckForUpdates}
            disabled={isChecking || isDownloading}
            className="w-full sm:w-auto min-h-11 px-5 inline-flex items-center justify-center gap-2 rounded-xl text-small font-semibold text-white bg-primary hover:bg-primary-hover active:bg-primary-active transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm shrink-0"
          >
            <ArrowPathIcon className={`h-4 w-4 ${isChecking ? 'animate-spin' : ''}`} />
            {isChecking ? 'Checking...' : 'Check for Updates'}
          </button>
        </div>

        {/* Update Status Banner: Up to date */}
        {updateStatus === 'up-to-date' && (
          <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-start gap-3">
            <CheckCircleIcon className="h-5 w-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h5 className="text-small font-bold text-emerald-800 dark:text-emerald-300">
                You're on the latest version!
              </h5>
              <p className="text-small text-emerald-700 dark:text-emerald-400">
                Zabi One v{currentVersion} is completely up to date. You have all the newest features, security patches,
                and performance enhancements.
              </p>
            </div>
          </div>
        )}

        {/* Update Status Banner: Update Available */}
        {updateStatus === 'update-available' && updateInfo && (
          <div className="p-5 rounded-xl bg-sky-500/10 border border-sky-500/20 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <SparklesIcon className="h-6 w-6 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h5 className="text-base font-bold text-sky-900 dark:text-sky-200">
                      New Release Available: v{updateInfo.latestVersion}
                    </h5>
                    {updateInfo.mandatory && (
                      <span className="text-caption font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                        Required
                      </span>
                    )}
                  </div>
                  <p className="text-small text-sky-700 dark:text-sky-300 mt-1">
                    An update is ready for download over the air.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDownloadUpdate}
                disabled={isDownloading}
                className="min-h-10 px-4 inline-flex items-center justify-center gap-2 rounded-xl text-small font-semibold text-white bg-sky-600 hover:bg-sky-700 transition-all shadow-sm shrink-0 disabled:opacity-50"
              >
                <ArrowDownTrayIcon className={`h-4 w-4 ${isDownloading ? 'animate-bounce' : ''}`} />
                {isDownloading ? 'Downloading...' : 'Download Update'}
              </button>
            </div>

            {updateInfo.releaseNotes && (
              <div className="p-3.5 rounded-lg bg-surface border border-sky-500/20">
                <span className="text-caption font-semibold text-text-muted uppercase tracking-wider block mb-1">
                  What's New in v{updateInfo.latestVersion}
                </span>
                <p className="text-small text-text-primary whitespace-pre-line">{updateInfo.releaseNotes}</p>
              </div>
            )}
          </div>
        )}

        {/* Update Status Banner: Downloaded & Staged */}
        {updateStatus === 'downloaded' && (
          <div className="p-5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <CheckCircleIcon className="h-6 w-6 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <h5 className="text-base font-bold text-emerald-900 dark:text-emerald-200">
                    Update Ready to Apply!
                  </h5>
                  <p className="text-small text-emerald-700 dark:text-emerald-400 mt-0.5">
                    The latest update has been downloaded and verified. Restart the app now to activate it immediately.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleApplyUpdate}
                className="min-h-11 px-5 inline-flex items-center justify-center gap-2 rounded-xl text-small font-semibold text-white bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 transition-all shadow-sm shrink-0"
              >
                <ArrowPathIcon className="h-4 w-4" />
                Restart App Now
              </button>
            </div>
          </div>
        )}

        {/* Error Banner */}
        {updateStatus === 'error' && errorMessage && (
          <div className="p-4 rounded-xl bg-danger-muted border border-danger-border flex items-start gap-3">
            <ExclamationTriangleIcon className="h-5 w-5 text-danger shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h5 className="text-small font-bold text-danger">Check Update Failed</h5>
              <p className="text-small text-text-secondary">{errorMessage}</p>
            </div>
          </div>
        )}
      </div>

      {/* Automatic OTA Live Update Settings Card */}
      <div className="p-5 sm:p-6 rounded-2xl border border-border-default bg-surface space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <label htmlFor="toggle-auto-update" className="text-small font-bold text-text-primary cursor-pointer">
              Automatic Background Updates
            </label>
            <p className="text-small text-text-secondary">
              Automatically check for and silently stage over-the-air patches when Zabi One launches. Updates take
              effect seamlessly without requiring full app reinstallation.
            </p>
          </div>

          <label
            htmlFor="toggle-auto-update"
            className="touch-target inline-flex items-center cursor-pointer shrink-0 select-none"
          >
            <input
              id="toggle-auto-update"
              type="checkbox"
              checked={autoUpdate}
              onChange={handleToggleAutoUpdate}
              className="sr-only peer"
            />
            <div className="relative w-11 h-6 bg-surface-3 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-primary/30 rounded-full peer peer-checked:bg-primary transition-colors">
              <span
                className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow-sm border border-border-default transition-transform duration-200 ease-in-out ${
                  autoUpdate ? 'translate-x-5 border-white' : 'translate-x-0'
                }`}
              />
            </div>
          </label>
        </div>

        <div className="flex items-center gap-2 text-caption text-text-muted pt-2 border-t border-border-default">
          <InformationCircleIcon className="h-4 w-4 text-text-muted shrink-0" />
          <span>
            Native Android and iOS app shells preserve offline caching and local database state during OTA updates.
          </span>
        </div>
      </div>

      {/* Super Admin / Admin Manifest Details */}
      {isSuperAdmin && (
        <div className="p-5 sm:p-6 rounded-2xl border border-border-default bg-surface space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h4 className="text-small font-bold text-text-primary">Super-Admin OTA Server Manifest</h4>
              <p className="text-caption text-text-muted mt-0.5">
                Inspect the live server manifest published at{' '}
                <code className="text-caption font-mono bg-surface-2 px-1 py-0.5 rounded">
                  /api/public/app-updates/latest
                </code>
              </p>
            </div>

            <button
              type="button"
              onClick={handleFetchAdminManifest}
              disabled={loadingAdminManifest}
              className="min-h-9 px-3.5 inline-flex items-center justify-center gap-1.5 rounded-lg text-caption font-semibold text-text-primary bg-surface border border-border-default hover:bg-surface-2 transition-all disabled:opacity-50"
            >
              <ArrowPathIcon className={`h-3.5 w-3.5 ${loadingAdminManifest ? 'animate-spin' : ''}`} />
              {loadingAdminManifest ? 'Inspecting...' : 'Inspect Manifest'}
            </button>
          </div>

          {adminManifest && (
            <div className="p-3.5 rounded-xl bg-surface-2 border border-border-default overflow-x-auto">
              <pre className="text-caption font-mono text-text-secondary whitespace-pre-wrap">
                {JSON.stringify(adminManifest, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
