import React, { useEffect, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  CheckCircleIcon,
  DevicePhoneMobileIcon,
  ExclamationTriangleIcon,
  GlobeAltIcon,
  SparklesIcon,
} from '@heroicons/react/24/outline';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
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
import api from '../../services/api';

export const OPEN_APP_UPDATE_MODAL_EVENT = 'zana:open-update-modal';

/**
 * Triggers opening the global AppUpdateModal from anywhere in the app.
 */
export function openAppUpdateModal() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_APP_UPDATE_MODAL_EVENT));
  }
}

export default function AppUpdateModal({ isOpen: controlledIsOpen, onClose: controlledOnClose }) {
  const [internalIsOpen, setInternalIsOpen] = useState(false);
  const isOpen = controlledIsOpen !== undefined ? controlledIsOpen : internalIsOpen;

  const [currentVersion, setCurrentVersion] = useState(DEFAULT_APP_VERSION);
  const [isChecking, setIsChecking] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [updateStatus, setUpdateStatus] = useState('idle'); // 'idle' | 'up-to-date' | 'update-available' | 'downloaded' | 'error'
  const [updateInfo, setUpdateInfo] = useState(null);
  const [stagedBundleId, setStagedBundleId] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);
  const [autoUpdate, setAutoUpdate] = useState(isAutoUpdateEnabled());
  const [lastChecked, setLastChecked] = useState(null);

  // Listen to global open event
  useEffect(() => {
    const handleOpen = () => {
      setInternalIsOpen(true);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(OPEN_APP_UPDATE_MODAL_EVENT, handleOpen);
      return () => window.removeEventListener(OPEN_APP_UPDATE_MODAL_EVENT, handleOpen);
    }
  }, []);

  const handleClose = () => {
    if (controlledOnClose) {
      controlledOnClose();
    } else {
      setInternalIsOpen(false);
    }
  };

  // Read active version on mount
  useEffect(() => {
    let mounted = true;
    getActiveAppVersion().then((ver) => {
      if (mounted && ver) setCurrentVersion(ver);
    });
    return () => {
      mounted = false;
    };
  }, []);

  // When modal is opened, automatically check for updates if not already checking
  useEffect(() => {
    if (isOpen && updateStatus === 'idle' && !isChecking) {
      performCheck();
    }
  }, [isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const performCheck = async () => {
    setIsChecking(true);
    setErrorMessage(null);

    try {
      const result = await checkForAppUpdate({ api });
      const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setLastChecked(nowStr);
      setUpdateInfo(result);

      if (result.available) {
        setUpdateStatus('update-available');
      } else {
        setUpdateStatus('up-to-date');
      }
    } catch (err) {
      console.warn('[AppUpdateModal] Check update failed:', err);
      setErrorMessage(
        err?.response?.data?.message ||
        err?.message ||
        'Unable to reach update server. Please verify your internet connection.'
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
      console.warn('[AppUpdateModal] Download update failed:', err);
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

  const platformName = isNativeIOS()
    ? 'iOS Native App'
    : isNativeAndroid()
    ? 'Android Native App'
    : 'Web Browser / Progressive Web App';

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="App Updates"
      description="Check for live updates and keep your POS terminal up to date."
      size="md"
    >
      <div className="space-y-5">
        {/* Current Environment Card */}
        <div className="bg-surface-2/60 border border-border-default/60 rounded-2xl p-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              {isNativeApp() ? (
                <DevicePhoneMobileIcon className="h-5 w-5" />
              ) : (
                <GlobeAltIcon className="h-5 w-5" />
              )}
            </div>
            <div>
              <p className="text-small font-semibold text-text-primary">{platformName}</p>
              <p className="text-caption text-text-secondary">
                Installed Version: <span className="font-mono font-medium text-text-primary">v{currentVersion}</span>
              </p>
            </div>
          </div>
          {lastChecked && (
            <span className="text-[11px] text-text-muted hidden sm:inline">
              Checked {lastChecked}
            </span>
          )}
        </div>

        {/* State Display: Checking */}
        {isChecking && (
          <div className="bg-surface border border-border-default rounded-2xl p-6 text-center space-y-3 animate-fadeIn">
            <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center mx-auto">
              <ArrowPathIcon className="h-5 w-5 animate-spin" />
            </div>
            <p className="text-body font-semibold text-text-primary">Checking for updates...</p>
            <p className="text-caption text-text-secondary">
              Connecting to cloud server to verify release versions.
            </p>
          </div>
        )}

        {/* State Display: Up-To-Date */}
        {!isChecking && updateStatus === 'up-to-date' && (
          <div className="bg-success/5 border border-success/30 rounded-2xl p-6 text-center space-y-3 animate-fadeIn">
            <div className="w-10 h-10 rounded-full bg-success/15 text-success flex items-center justify-center mx-auto">
              <CheckCircleIcon className="h-6 w-6" />
            </div>
            <div>
              <p className="text-body font-bold text-text-primary">You&apos;re on the latest version!</p>
              <p className="text-caption text-text-secondary mt-1">
                Version <span className="font-mono font-medium text-text-primary">v{currentVersion}</span> is current. No action needed.
              </p>
            </div>
            <div className="pt-2">
              <Button
                variant="outline"
                size="sm"
                leftIcon={ArrowPathIcon}
                onClick={performCheck}
                loading={isChecking}
              >
                Check Again
              </Button>
            </div>
          </div>
        )}

        {/* State Display: Update Available */}
        {!isChecking && (updateStatus === 'update-available' || updateStatus === 'downloaded') && (
          <div className="bg-primary/5 border border-primary/30 rounded-2xl p-5 space-y-4 animate-fadeIn">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-primary text-white flex items-center justify-center shrink-0 shadow-sm">
                <SparklesIcon className="h-5 w-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-body font-bold text-text-primary">
                    New Update Ready: v{updateInfo?.latestVersion}
                  </p>
                  <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                    Live OTA
                  </span>
                </div>
                {updateInfo?.releaseNotes && (
                  <p className="text-caption text-text-secondary mt-1 leading-relaxed">
                    {updateInfo.releaseNotes}
                  </p>
                )}
              </div>
            </div>

            {updateStatus === 'update-available' && (
              <div className="pt-1">
                <Button
                  variant="primary"
                  size="md"
                  className="w-full"
                  leftIcon={ArrowDownTrayIcon}
                  onClick={handleDownloadUpdate}
                  loading={isDownloading}
                >
                  {isDownloading ? 'Downloading Update Bundle...' : 'Download & Install Update'}
                </Button>
              </div>
            )}

            {updateStatus === 'downloaded' && (
              <div className="space-y-3 pt-1">
                <div className="bg-success/10 border border-success/30 rounded-xl p-3 flex items-center gap-2 text-success text-caption font-semibold">
                  <CheckCircleIcon className="h-4 w-4 shrink-0" />
                  <span>Update downloaded and staged! Ready to activate.</span>
                </div>
                <Button
                  variant="primary"
                  size="md"
                  className="w-full"
                  leftIcon={ArrowPathIcon}
                  onClick={handleApplyUpdate}
                >
                  Restart Now to Apply Update
                </Button>
              </div>
            )}
          </div>
        )}

        {/* State Display: Error */}
        {!isChecking && updateStatus === 'error' && (
          <div className="bg-danger/10 border border-danger/30 rounded-2xl p-5 space-y-3 animate-fadeIn">
            <div className="flex items-start gap-3">
              <ExclamationTriangleIcon className="h-5 w-5 text-danger shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-small font-semibold text-danger">Check Update Failed</p>
                <p className="text-caption text-danger/90 mt-0.5 break-words">
                  {errorMessage || 'Unable to download update.'}
                </p>
              </div>
            </div>
            <div className="pt-1">
              <Button
                variant="outline"
                size="sm"
                leftIcon={ArrowPathIcon}
                onClick={performCheck}
              >
                Try Again
              </Button>
            </div>
          </div>
        )}

        {/* Automatic Updates Toggle (for native apps) */}
        {isNativeApp() && (
          <div className="bg-surface border border-border-default rounded-2xl p-4 flex items-center justify-between gap-4">
            <div className="flex-1 min-w-0">
              <p className="text-small font-semibold text-text-primary">Automatic Background Updates</p>
              <p className="text-caption text-text-secondary mt-0.5">
                Silently download and stage updates when Zana POS launches.
              </p>
            </div>
            <label
              htmlFor="modal-auto-update-switch"
              className="relative inline-flex items-center cursor-pointer shrink-0"
            >
              <input
                id="modal-auto-update-switch"
                type="checkbox"
                checked={autoUpdate}
                onChange={handleToggleAutoUpdate}
                className="sr-only peer"
                aria-label="Automatic Background Updates"
              />
              <div className="relative w-11 h-6 bg-surface-2 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-primary/40 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white peer-checked:bg-primary border border-border-default transition-colors">
                <div className="absolute top-0.5 left-0.5 bg-white border border-border-default rounded-full h-5 w-5 transition-transform peer-checked:translate-x-5" />
              </div>
            </label>
          </div>
        )}
      </div>
    </Modal>
  );
}
