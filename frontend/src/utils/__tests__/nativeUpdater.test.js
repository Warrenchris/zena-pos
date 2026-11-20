import {
  getNativeUpdaterPlugin,
  notifyNativeAppReady,
  checkAndDownloadNativeUpdate,
  PLUGIN_NAME,
} from '../nativeUpdater';

const install = (overrides = {}) => {
  const plugin = {
    notifyAppReady: jest.fn().mockResolvedValue({}),
    current: jest.fn().mockResolvedValue({ bundle: { version: '1.0.0' } }),
    download: jest.fn().mockResolvedValue({ id: 'bundle-123' }),
    next: jest.fn().mockResolvedValue({}),
    set: jest.fn().mockResolvedValue({}),
    reload: jest.fn().mockResolvedValue({}),
  };
  const cap = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    registerPlugin: jest.fn(() => plugin),
    Plugins: { [PLUGIN_NAME]: plugin },
    ...overrides,
  };
  window.Capacitor = cap;
  return { cap, plugin };
};

afterEach(() => {
  delete window.Capacitor;
});

describe('nativeUpdater', () => {
  it('returns null when not in native app', () => {
    expect(getNativeUpdaterPlugin()).toBeNull();
  });

  it('works in iOS native shell as well as Android', () => {
    const { plugin } = install({ getPlatform: () => 'ios' });
    expect(getNativeUpdaterPlugin()).toBe(plugin);
  });

  it('notifies native layer on notifyNativeAppReady', async () => {
    const { plugin } = install();
    await notifyNativeAppReady();
    expect(plugin.notifyAppReady).toHaveBeenCalled();
  });

  it('downloads and stages update when a newer version is available', async () => {
    const { plugin } = install();
    const mockApi = {
      get: jest.fn().mockResolvedValue({
        data: {
          available: true,
          version: '1.0.1',
          bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.1.zip',
          releaseNotes: 'Bug fixes',
        },
      }),
    };

    let onUpdateCalled = false;
    let applyNowFn = null;

    const bundle = await checkAndDownloadNativeUpdate({
      api: mockApi,
      onUpdateAvailable: ({ applyNow }) => {
        onUpdateCalled = true;
        applyNowFn = applyNow;
      },
    });

    expect(bundle).toEqual({ id: 'bundle-123' });
    expect(plugin.download).toHaveBeenCalledWith({
      url: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.1.zip',
      version: '1.0.1',
    });
    expect(plugin.next).toHaveBeenCalledWith({ id: 'bundle-123' });
    expect(onUpdateCalled).toBe(true);

    // Verify applyNow calls plugin.set
    await applyNowFn();
    expect(plugin.set).toHaveBeenCalledWith({ id: 'bundle-123' });
  });

  it('skips download when currently installed version matches latest version', async () => {
    const { plugin } = install();
    plugin.current.mockResolvedValue({ bundle: { version: '1.0.1' } });

    const mockApi = {
      get: jest.fn().mockResolvedValue({
        data: {
          available: true,
          version: '1.0.1',
          bundleUrl: 'https://zena-pos.onrender.com/uploads/updates/bundle-1.0.1.zip',
        },
      }),
    };

    const bundle = await checkAndDownloadNativeUpdate({ api: mockApi });
    expect(bundle).toBeNull();
    expect(plugin.download).not.toHaveBeenCalled();
  });
});
