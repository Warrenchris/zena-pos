/* eslint-env jest */
import { isNativeApp, isNativeAndroid, isNativeIOS } from '../capacitorEnv';

afterEach(() => {
  delete window.Capacitor;
});

describe('capacitorEnv', () => {
  describe('isNativeApp', () => {
    it('is false in a normal browser', () => {
      expect(isNativeApp()).toBe(false);
    });

    it('is true on Android or iOS native shells', () => {
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
      expect(isNativeApp()).toBe(true);

      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
      expect(isNativeApp()).toBe(true);
    });

    it('is false on web build of Capacitor', () => {
      window.Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' };
      expect(isNativeApp()).toBe(false);
    });
  });

  describe('isNativeAndroid', () => {
    it('is false in a normal browser', () => {
      expect(isNativeAndroid()).toBe(false);
    });

    it('is true inside the Android app shell', () => {
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
      expect(isNativeAndroid()).toBe(true);
    });

    it('is false on the web build of Capacitor and on iOS', () => {
      window.Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' };
      expect(isNativeAndroid()).toBe(false);
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
      expect(isNativeAndroid()).toBe(false);
    });

    it('assumes Android when the shell has no getPlatform (older/minimal shells)', () => {
      window.Capacitor = { isNativePlatform: () => true };
      expect(isNativeAndroid()).toBe(true);
    });
  });

  describe('isNativeIOS', () => {
    it('is false in a normal browser and on Android', () => {
      expect(isNativeIOS()).toBe(false);
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
      expect(isNativeIOS()).toBe(false);
    });

    it('is true inside the iOS app shell', () => {
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
      expect(isNativeIOS()).toBe(true);
    });
  });
});

