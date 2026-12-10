/**
 * Lightweight wrappers around @react-native-community/netinfo.
 *
 * Exposes both a React hook for UI (`useIsOnline`) and an imperative
 * API (`subscribeToReconnect`) for stores / services that want to kick
 * background recovery when the device comes back online.
 *
 * We intentionally treat "unknown" as online so the UI doesn't flash
 * an offline banner at boot before the first NetInfo event fires.
 */

import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

type NetInfoState = {
  isConnected: boolean | null;
  isInternetReachable: boolean | null;
};

type NetInfoModule = {
  addEventListener: (cb: (s: NetInfoState) => void) => () => void;
  fetch: () => Promise<NetInfoState>;
};

/**
 * 2026-12-10: on the web, NetInfo is not used at all. Its web reachability probe (HEAD /) is fired by several
 * listeners at once; each new probe aborts the previous one and an aborted probe marks the internet unreachable,
 * so the PWA settled on "offline" with the network fine (seen live: 3 aborted + 1 × 200, banner stuck). Because
 * the chat skips the network when offline, every web user got the on-device bot instead of Aimee. Browsers already
 * know: navigator.onLine plus the window online/offline events.
 */
const IS_WEB = Platform.OS === 'web' && typeof window !== 'undefined';

/** Browser connectivity as a NetInfo-shaped module (no network probe). Exported for tests. */
export function browserNetInfo(win: Pick<Window, 'addEventListener' | 'removeEventListener'> & { navigator: { onLine: boolean } }): NetInfoModule {
  const state = (): NetInfoState => ({ isConnected: win.navigator.onLine !== false, isInternetReachable: null });
  return {
    fetch: () => Promise.resolve(state()),
    addEventListener: (cb) => {
      const fire = () => cb(state());
      win.addEventListener('online', fire);
      win.addEventListener('offline', fire);
      return () => {
        win.removeEventListener('online', fire);
        win.removeEventListener('offline', fire);
      };
    },
  };
}

let NetInfo: NetInfoModule | null = IS_WEB ? browserNetInfo(window) : null;
if (!NetInfo) try {
   
  const mod = require('@react-native-community/netinfo');
  NetInfo = (mod?.default ?? mod) as NetInfoModule;
} catch {
  // Running in Expo Go / web / jest without the native module — we'll
  // assume online so functionality isn't gated by a missing dep.
}

function stateToOnline(s: NetInfoState | null): boolean {
  if (!s) return true;
  // Treat null (unknown) as online so we don't flash offline at boot.
  const connected = s.isConnected !== false;
  const reachable = s.isInternetReachable !== false;
  return connected && reachable;
}

export function useIsOnline(): boolean {
  const [online, setOnline] = useState<boolean>(true);

  useEffect(() => {
    if (!NetInfo) return;
    let cancelled = false;
    NetInfo.fetch().then((s) => {
      if (!cancelled) setOnline(stateToOnline(s));
    }).catch(() => {});
    const unsub = NetInfo.addEventListener((s) => {
      if (!cancelled) setOnline(stateToOnline(s));
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, []);

  return online;
}

/**
 * Imperative reconnect subscription. Calls `onReconnect` each time the
 * device transitions from offline to online. Returns an unsubscribe fn.
 */
export function subscribeToReconnect(onReconnect: () => void): () => void {
  if (!NetInfo) return () => {};
  let previouslyOnline = true;
  return NetInfo.addEventListener((s) => {
    const online = stateToOnline(s);
    if (online && !previouslyOnline) {
      previouslyOnline = true;
      try { onReconnect(); } catch {}
    } else if (!online) {
      previouslyOnline = false;
    }
  });
}

/** One-shot "are we online right now?" check for imperative code paths. */
export async function isCurrentlyOnline(): Promise<boolean> {
  if (!NetInfo) return true;
  try {
    const s = await NetInfo.fetch();
    return stateToOnline(s);
  } catch {
    return true;
  }
}
