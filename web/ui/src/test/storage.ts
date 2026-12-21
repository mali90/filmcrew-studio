// An in-memory localStorage for specs that read or write one. Node ≥ 25 ships a global `localStorage`
// that is undefined without a flag and shadows jsdom's, so a spec that needs one brings its own; on
// Node 20/22 this simply replaces jsdom's for the test. Components must still treat a missing or
// throwing store as "nothing remembered" (private mode), as useFirstPaidConfirm does.
export function installStorage(seed: Record<string, string> = {}): () => void {
  const store = new Map<string, string>(Object.entries(seed));
  const stub = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: stub });
  return () => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete (globalThis as Record<string, unknown>).localStorage;
  };
}

/** The first paid click of this browser is behind us: no confirm dialog stands between a click and its order. */
export const PAID_CONFIRMED = { 'kva-paid-confirmed': '1' } as const;
