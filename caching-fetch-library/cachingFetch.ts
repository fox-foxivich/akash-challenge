// You may edit this file, add new files to support this file,
// and/or add new dependencies to the project as you see fit.
// However, you must not change the surface API presented from this file,
// and you should not need to change any other files in the project to complete the challenge

import { useEffect, useSyncExternalStore } from 'react';

type UseCachingFetch = (url: string) => {
  isLoading: boolean;
  data: unknown;
  error: Error | null;
};

// ---------------------------------------------------------------------------
// Cache store
// ---------------------------------------------------------------------------

type CacheEntry =
  | { status: 'pending'; promise: Promise<SettledEntry> }
  | { status: 'success'; data: unknown }
  | { status: 'error'; error: Error };

type SettledEntry = Exclude<CacheEntry, { status: 'pending' }>;

// One module-level cache keyed by URL. Entries are replaced (never mutated),
// so each entry object is a stable snapshot for useSyncExternalStore.
const cache = new Map<string, CacheEntry>();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const toError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

const fetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Request to ${url} failed: ${response.status} ${response.statusText}`,
    );
  }
  return response.json();
};

/**
 * Starts a request for `url`, or joins the one already in flight, so that any
 * number of concurrent callers produce exactly one network request.
 */
const loadUrl = (url: string): Promise<SettledEntry> => {
  const existing = cache.get(url);
  if (existing?.status === 'pending') return existing.promise;

  const promise: Promise<SettledEntry> = fetchJson(url).then(
    (data): SettledEntry => ({ status: 'success', data }),
    (error): SettledEntry => ({ status: 'error', error: toError(error) }),
  );
  cache.set(url, { status: 'pending', promise });

  promise.then((settled) => {
    // Only write the result if this request is still the current one: the
    // cache may have been wiped (or the URL refetched) while it was in flight.
    const current = cache.get(url);
    if (current?.status === 'pending' && current.promise === promise) {
      cache.set(url, settled);
      notify();
    }
  });

  return promise;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * 1. Implement a caching fetch hook. The hook should return an object with the following properties:
 * - isLoading: a boolean that is true when the fetch is in progress and false otherwise
 * - data: the data returned from the fetch, or null if the fetch has not completed
 * - error: an error object if the fetch fails, or null if the fetch is successful
 *
 * This hook is called three times on the client:
 *  - 1 in App.tsx
 *  - 2 in Person.tsx
 *  - 3 in Name.tsx
 *
 * Acceptance Criteria:
 * 1. The application at /appWithoutSSRData should properly render, with JavaScript enabled, you should see a list of people.
 * 2. You should only see 1 network request in the browser's network tab when visiting the /appWithoutSSRData route.
 * 3. You have not changed any code outside of this file to achieve this.
 * 4. This file passes a type-check.
 *
 */
export const useCachingFetch: UseCachingFetch = (url) => {
  const getSnapshot = () => cache.get(url);
  // The same snapshot is used for the server render and for hydration, so the
  // markup matches as long as the client cache was initialised from the server.
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    // Effects never run on the server, so requests only start in the browser.
    // A failed entry is retried when a component using the URL mounts again.
    const current = cache.get(url);
    if (!current || current.status === 'error') {
      loadUrl(url);
      notify();
    }
  }, [url]);

  if (!entry || entry.status === 'pending') {
    return { isLoading: true, data: null, error: null };
  }
  if (entry.status === 'error') {
    return { isLoading: false, data: null, error: entry.error };
  }
  return { isLoading: false, data: entry.data, error: null };
};

/**
 * 2. Implement a preloading caching fetch function. The function should fetch the data.
 *
 * This function will be called once on the server before any rendering occurs.
 *
 * Any subsequent call to useCachingFetch should result in the returned data being available immediately.
 * Meaning that the page should be completely serverside rendered on /appWithSSRData
 *
 * Acceptance Criteria:
 * 1. The application at /appWithSSRData should properly render, with JavaScript disabled, you should see a list of people.
 * 2. You have not changed any code outside of this file to achieve this.
 * 3. This file passes a type-check.
 *
 */
export const preloadCachingFetch = async (url: string): Promise<void> => {
  const settled = await loadUrl(url);
  // Write the result back explicitly: on the server the module cache is shared
  // between requests, and a concurrent request may have called wipeCache()
  // while we were awaiting. Rendering happens synchronously right after this
  // returns, so the entry is guaranteed to be present for it.
  cache.set(url, settled);
};

/**
 * 3.1 Implement a serializeCache function that serializes the cache to a string.
 * 3.2 Implement an initializeCache function that initializes the cache from a serialized cache string.
 *
 * Together, these two functions will help the framework transfer your cache to the browser.
 *
 * The framework will call `serializeCache` on the server to serialize the cache to a string and inject it into the dom.
 * The framework will then call `initializeCache` on the browser with the serialized cache string to initialize the cache.
 *
 * Acceptance Criteria:
 * 1. The application at /appWithSSRData should properly render, with JavaScript enabled, you should see a list of people.
 * 2. You should not see any network calls to the people API when visiting the /appWithSSRData route.
 * 3. You have not changed any code outside of this file to achieve this.
 * 4. This file passes a type-check.
 *
 */

type SerializedEntry = { data: unknown } | { error: string };

/**
 * The framework injects this string verbatim into
 * `<script>window.__INITIAL_DATA__ = '...'</script>` without escaping it.
 * Data containing `'`, `\`, `</script>` or `<!--` would break out of the
 * string literal or the script element and allow XSS. We therefore escape
 * every character that is meaningful there as a `\uXXXX` sequence: the browser
 * decodes these while parsing the string literal, so `window.__INITIAL_DATA__`
 * holds exactly the JSON text and initializeCache can JSON.parse it as is.
 * U+2028/U+2029 are escaped because they are line terminators in older JS.
 */
const UNSAFE_IN_SCRIPT_STRING = /[\\'"<>&\u2028\u2029]/g;

const escapeForInlineScriptString = (value: string): string =>
  value.replace(
    UNSAFE_IN_SCRIPT_STRING,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

export const serializeCache = (): string => {
  const entries: Record<string, SerializedEntry> = {};
  for (const [url, entry] of cache) {
    if (entry.status === 'success') entries[url] = { data: entry.data };
    // Errors are sent too, so the client hydrates the same markup the server
    // rendered; the hook then retries the request in the browser.
    if (entry.status === 'error') entries[url] = { error: entry.error.message };
  }
  if (Object.keys(entries).length === 0) return '';
  return escapeForInlineScriptString(JSON.stringify(entries));
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const initializeCache = (serializedCache: string): void => {
  if (!serializedCache) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(serializedCache);
  } catch {
    // A broken payload must not break the page: the hook will fetch instead.
    return;
  }
  if (!isRecord(parsed)) return;

  for (const [url, entry] of Object.entries(parsed)) {
    if (!isRecord(entry)) continue;
    if ('data' in entry) {
      cache.set(url, { status: 'success', data: entry.data });
    } else if (typeof entry.error === 'string') {
      cache.set(url, { status: 'error', error: new Error(entry.error) });
    }
  }
  notify();
};

export const wipeCache = (): void => {
  cache.clear();
  notify();
};
