import React, { useEffect, useState } from 'react';
import { SparklesIcon } from '@heroicons/react/24/outline';
import Button from '../ui/Button';
import { isNativeApp } from '../../utils/capacitorEnv';
import { checkAndDownloadNativeUpdate } from '../../utils/nativeUpdater';
import api from '../../services/api';

/**
 * Background OTA update prompt for native Android and iOS applications.
 * Automatically checks for published bundles on app start and notifies cashiers
 * when a bundle is staged and ready for instant reload.
 */
export default function NativeUpdatePrompt() {
  const [readyUpdate, setReadyUpdate] = useState(null);

  useEffect(() => {
    if (!isNativeApp()) return;

    let cancelled = false;

    // Small delay so initial screen loads smoothly before background network check
    const timer = setTimeout(() => {
      checkAndDownloadNativeUpdate({
        api,
        onUpdateAvailable: ({ version, releaseNotes, applyNow }) => {
          if (!cancelled) {
            setReadyUpdate({ version, releaseNotes, applyNow });
          }
        },
      }).catch((err) => {
        console.warn('[NativeUpdatePrompt] Background OTA check failed:', err);
      });
    }, 4000);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  if (!readyUpdate) return null;

  return (
    <div
      role="alert"
      className="fixed bottom-4 right-4 z-[70] max-w-sm rounded-2xl border border-primary/30 bg-surface p-4 shadow-xl space-y-3 animate-slideIn"
    >
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <SparklesIcon className="h-5 w-5" />
        </div>
        <div>
          <p className="text-small font-semibold text-text-primary">
            Update Ready (v{readyUpdate.version})
          </p>
          <p className="text-caption text-text-secondary mt-0.5 leading-relaxed">
            A new version was downloaded in the background. Tap to apply when you&apos;re between sales.
          </p>
        </div>
      </div>
      <div className="flex gap-2 justify-end">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setReadyUpdate(null)}
        >
          Later
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={readyUpdate.applyNow}
        >
          Restart Now
        </Button>
      </div>
    </div>
  );
}
