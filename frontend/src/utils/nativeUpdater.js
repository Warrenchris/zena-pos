import { isNativeApp } from './capacitorEnv';

export const PLUGIN_NAME = 'CapacitorUpdater';
export const DEFAULT_APP_VERSION = '1.0.0';
export const AUTO_UPDATE_STORAGE_KEY = 'zana.autoUpdate.enabled';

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
 * Reads the currently active app bundle version.
 */
export async function getActiveAppVersion() {
  if (!isNativeApp()) return DEFAULT_APP_VERSION;
  const plugin = getNativeUpdaterPlugin();
  if (!plugin || typeof plugin.current !== 'function') return DEFAULT_APP_VERSION;
  try {
    const current = await plugin.current();
    return current?.bundle?.version || DEFAULT_APP_VERSION;
  } catch {
    return DEFAULT_APP_VERSION;
  }
}

/**
 * Checks whether automatic background OTA updates are enabled in settings.
 */
export function isAutoUpdateEnabled() {
  if (typeof window === 'undefined' || !window.localStorage) return true;
  return window.localStorage.getItem(AUTO_UPDATE_STORAGE_KEY) !== 'false';
}

/**
 * Persists the automatic background OTA updates preference.
 */
export function setAutoUpdateEnabled(enabled) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  window.localStorage.setItem(AUTO_UPDATE_STORAGE_KEY, enabled ? 'true' : 'false');
}

/**
 * Checks for a published OTA bundle from the backend without immediately downloading it.
 * Suitable for explicit user-triggered "Check for Updates" button clicks.
 */
export async function checkForAppUpdate({ api } = {}) {
  const currentVersion = await getActiveAppVersion();

  try {
    let res;
    if (api && typeof api.get === 'function') {
      res = await api.get('/public/app-updates/latest').catch(() => api.get('/api/public/app-updates/latest'));
    } else {
      const baseUrl = 'https://zena-pos.onrender.com';
      const fetched = await fetch(`${baseUrl}/api/public/app-updates/latest`);
      res = { data: await fetched.json() };
    }

    const data = res?.data;
    if (!data || !data.available || !data.version || !data.bundleUrl) {
      return {
        available: false,
        currentVersion,
        latestVersion: currentVersion,
        releaseNotes: null,
        mandatory: false,
        bundleUrl: null,
      };
    }

    const hasNewerVersion = data.version !== currentVersion;
    return {
      available: hasNewerVersion,
      currentVersion,
      latestVersion: data.version,
      checksum: data.checksum || null,
      releaseNotes: data.releaseNotes || '',
      mandatory: Boolean(data.mandatory),
      bundleUrl: data.bundleUrl,
      updatedAt: data.updatedAt || null,
    };
  } catch (error) {
    console.warn('[nativeUpdater] checkForAppUpdate failed:', error);
    throw error;
  }
}

/**
 * Downloads and stages a specific bundle for activation.
 */
export async function downloadAndStageUpdate({ bundleUrl, version, checksum }) {
  if (!isNativeApp()) {
    return { success: true, isNative: false };
  }
  const plugin = getNativeUpdaterPlugin();
  if (!plugin || typeof plugin.download !== 'function') {
    throw new Error('Capacitor updater plugin is not available on this device');
  }

  const downloadOpts = { url: bundleUrl, version };
  if (checksum) {
    downloadOpts.checksum = checksum;
  }

  const bundle = await plugin.download(downloadOpts);
  if (!bundle || !bundle.id) {
    throw new Error('Failed to download update bundle');
  }

  if (typeof plugin.next === 'function') {
    await plugin.next({ id: bundle.id }).catch(() => {});
  }

  return { success: true, bundleId: bundle.id, isNative: true };
}

/**
 * Applies a staged update immediately, reloading the app.
 */
export async function applyNativeUpdate({ bundleId } = {}) {
  const plugin = getNativeUpdaterPlugin();
  if (plugin) {
    if (bundleId && typeof plugin.set === 'function') {
      await plugin.set({ id: bundleId });
      return;
    }
    if (typeof plugin.reload === 'function') {
      await plugin.reload();
      return;
    }
  }

  if (typeof window !== 'undefined' && window.location) {
    window.location.reload();
  }
}

/**
 * Checks for a published OTA bundle from the backend.
 * If available and newer than the currently active version, downloads it in the background,
 * stages it for the next app launch, and invokes onUpdateAvailable if provided.
 */
export async function checkAndDownloadNativeUpdate({ api, onUpdateAvailable } = {}) {
  if (!isNativeApp() || !isAutoUpdateEnabled()) return null;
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
    const downloadOpts = {
      url: update.bundleUrl,
      version: update.version,
    };
    if (update.checksum) {
      downloadOpts.checksum = update.checksum;
    }
    const bundle = await plugin.download(downloadOpts);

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

