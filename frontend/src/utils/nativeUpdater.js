import { isNativeApp } from './capacitorEnv';

export const PLUGIN_NAME = 'CapacitorUpdater';

let cachedFor = null;
let cachedPlugin = null;

/**
 * Access to the native CapacitorUpdater plugin (Android and iOS native shells).
 * Accessed via window.Capacitor global so web builds have zero Capacitor dependencies.
 */
export function getNativeUpdaterPlugin() {
  const cap = typeof window !== 'undefined' ? window.Capacitor : undefined;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
  if (typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'android' && cap.getPlatform() !== 'ios') return null;

  if (cachedFor === cap) return cachedPlugin;
  let plugin = null;
  try {
    plugin = typeof cap.registerPlugin === 'function'
      ? cap.registerPlugin(PLUGIN_NAME)
      : cap.Plugins?.[PLUGIN_NAME] || null;
  } catch {
    plugin = null;
  }
  cachedFor = cap;
  cachedPlugin = plugin;
  return plugin;
}

/**
 * Confirms to native shell that JavaScript loaded successfully.
 * Crucial: Cancels the automatic 10-15s rollback timer on app start.
 */
export async function notifyNativeAppReady() {
  if (!isNativeApp()) return;
  const plugin = getNativeUpdaterPlugin();
  if (!plugin || typeof plugin.notifyAppReady !== 'function') return;

  try {
    await plugin.notifyAppReady();
  } catch (err) {
    console.warn('[nativeUpdater] notifyAppReady error:', err);
  }
}

/**
 * Checks for a published OTA bundle from the backend.
 * If available and newer than the currently active version, downloads it in the background,
 * stages it for the next app launch, and invokes onUpdateAvailable if provided.
 */
export async function checkAndDownloadNativeUpdate({ api, onUpdateAvailable } = {}) {
  if (!isNativeApp()) return null;
  const plugin = getNativeUpdaterPlugin();
  if (!plugin || typeof plugin.download !== 'function') return null;

  try {
    // 1. Fetch latest published manifest from public endpoint
    const response = await api.get('/public/app-updates/latest');
    const update = response.data;

    if (!update || !update.available || !update.version || !update.bundleUrl) {
      return null;
    }

    // 2. Check current version to avoid re-downloading same bundle
    const current = await plugin.current().catch(() => null);
    const activeVersion = current?.bundle?.version;

    if (activeVersion && activeVersion === update.version) {
      return null;
    }

    // 3. Download the bundle in background
    const bundle = await plugin.download({
      url: update.bundleUrl,
      version: update.version,
    });

    if (!bundle || !bundle.id) {
      return null;
    }

    // 4. Stage it so on the next app restart it activates automatically
    if (typeof plugin.next === 'function') {
      await plugin.next({ id: bundle.id }).catch(() => {});
    }

    // 5. Notify callback with applyNow function for immediate reload
    if (typeof onUpdateAvailable === 'function') {
      onUpdateAvailable({
        version: update.version,
        releaseNotes: update.releaseNotes,
        applyNow: async () => {
          if (typeof plugin.set === 'function') {
            await plugin.set({ id: bundle.id });
          } else if (typeof plugin.reload === 'function') {
            await plugin.reload();
          }
        },
      });
    }

    return bundle;
  } catch (err) {
    console.warn('[nativeUpdater] checkAndDownloadNativeUpdate failed:', err);
    return null;
  }
}
