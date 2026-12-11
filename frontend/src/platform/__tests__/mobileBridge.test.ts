import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exitCapacitorApp,
  registerOpenWithHandler,
  subscribeCapacitorAppStateChange,
  subscribeCapacitorBackButton,
  subscribeNetworkStatus,
} from '../mobileBridge';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('mobileBridge Capacitor listener safety (v1.3.2)', () => {
  it('handles synchronous Capacitor 7 native-bridge addListener handles without throwing .then TypeError', () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const removeAppState = vi.fn(async () => {});
    const removeBack = vi.fn(() => {}); // also verify synchronous void remove()
    const removeNet = vi.fn(async () => {});

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          App: {
            addListener: (ev: string, cb: (payload: unknown) => void) => {
              handlers.set(`App:${ev}`, cb);
              // Exact shape returned synchronously by Capacitor 7 Android native-bridge.js
              return { remove: ev === 'backButton' ? removeBack : removeAppState };
            },
          },
          Network: {
            getStatus: async () => ({ connected: true, connectionType: 'wifi' }),
            addListener: (ev: string, cb: (payload: unknown) => void) => {
              handlers.set(`Network:${ev}`, cb);
              return { remove: removeNet };
            },
          },
        },
      },
    });

    const states: boolean[] = [];
    let backCount = 0;
    const netEvents: boolean[] = [];

    const unsubState = subscribeCapacitorAppStateChange((s) => states.push(s.isActive));
    const unsubBack = subscribeCapacitorBackButton(() => {
      backCount += 1;
    });
    const unsubNet = subscribeNetworkStatus((s) => netEvents.push(s.connected));

    handlers.get('App:appStateChange')?.({ isActive: true });
    handlers.get('App:backButton')?.({});
    handlers.get('Network:networkStatusChange')?.({ connected: false, connectionType: 'none' });

    expect(states).toEqual([true]);
    expect(backCount).toBe(1);
    expect(netEvents).toEqual([false]);

    // Unsubscribe must call sync/async remove() cleanly and suppress subsequent events
    unsubState();
    unsubBack();
    unsubNet();

    expect(removeAppState).toHaveBeenCalledTimes(1);
    expect(removeBack).toHaveBeenCalledTimes(1);
    expect(removeNet).toHaveBeenCalledTimes(1);

    handlers.get('App:appStateChange')?.({ isActive: true });
    handlers.get('App:backButton')?.({});
    expect(states).toEqual([true]);
    expect(backCount).toBe(1);
  });

  it('handles async Promise addListener handles and early unmount cleanup', async () => {
    let resolveHandle!: (h: { remove: () => Promise<void> }) => void;
    const removeLate = vi.fn(async () => {});
    const removeOpen = vi.fn(async () => {});

    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          App: {
            addListener: (ev: string) => {
              if (ev === 'appStateChange') {
                return new Promise<{ remove: () => Promise<void> }>((resolve) => {
                  resolveHandle = resolve;
                });
              }
              return Promise.resolve({ remove: removeOpen });
            },
          },
        },
      },
    });

    // Unsubscribe BEFORE the async addListener promise resolves -> remove() must still run on resolve
    const unsubState = subscribeCapacitorAppStateChange(() => {});
    unsubState();
    resolveHandle({ remove: removeLate });

    const unsubOpen = registerOpenWithHandler(() => {});
    await Promise.resolve();
    await Promise.resolve();
    unsubOpen();

    expect(removeLate).toHaveBeenCalledTimes(1);
    expect(removeOpen).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when addListener throws, returns undefined, or exitApp is synchronous', async () => {
    const exitSpy = vi.fn(() => {});
    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          App: {
            addListener: (ev: string) => {
              if (ev === 'appStateChange') throw new Error('bridge unavailable');
              return undefined;
            },
            exitApp: exitSpy,
          },
        },
      },
    });

    const unsubA = subscribeCapacitorAppStateChange(() => {});
    const unsubB = subscribeCapacitorBackButton(() => {});
    expect(() => unsubA()).not.toThrow();
    expect(() => unsubB()).not.toThrow();

    await expect(exitCapacitorApp()).resolves.toBeUndefined();
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });
});
