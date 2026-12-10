import { browserNetInfo } from '../useNetworkStatus';

function fakeWindow(onLine: boolean) {
  const handlers: Record<string, Array<() => void>> = {};
  const win = {
    navigator: { onLine },
    addEventListener: (t: string, h: () => void) => { (handlers[t] ??= []).push(h); },
    removeEventListener: (t: string, h: () => void) => { handlers[t] = (handlers[t] ?? []).filter((x) => x !== h); },
  };
  return { win, fire: (t: string) => (handlers[t] ?? []).forEach((h) => h()), handlers };
}

describe('browserNetInfo (web connectivity, 12-10)', () => {
  it('reports online from navigator.onLine without any network probe', async () => {
    const { win } = fakeWindow(true);
    const s = await browserNetInfo(win as never).fetch();
    expect(s.isConnected).toBe(true);
    expect(s.isInternetReachable).toBeNull(); // unknown = online in stateToOnline, never a false "offline"
  });
  it('follows the browser online/offline events and unsubscribes', () => {
    const f = fakeWindow(true);
    const seen: Array<boolean | null> = [];
    const unsub = browserNetInfo(f.win as never).addEventListener((s) => seen.push(s.isConnected));
    f.win.navigator.onLine = false; f.fire('offline');
    f.win.navigator.onLine = true; f.fire('online');
    expect(seen).toEqual([false, true]);
    unsub();
    expect((f.handlers.online ?? []).length + (f.handlers.offline ?? []).length).toBe(0);
  });
});
