// @vitest-environment jsdom
import React, { FC } from 'react';
import { renderToString } from 'react-dom/server';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import buildHtmlDoc from '../framework/server/buildHtmlDoc';
import {
  initializeCache,
  preloadCachingFetch,
  serializeCache,
  useCachingFetch,
  wipeCache,
} from './cachingFetch';

const URL_A = 'https://api.test/people?a=1&b=2';
const PEOPLE = [{ first: 'Ada', last: 'Lovelace' }];

type FakeResponse = Pick<Response, 'ok' | 'status' | 'statusText' | 'json'>;

const respond = (body: unknown, status = 200): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Server Error',
  json: async () => body,
});

const mockFetch = (...responses: FakeResponse[]) => {
  const fn = vi.fn(async () => responses.shift() ?? respond(PEOPLE));
  vi.stubGlobal('fetch', fn);
  return fn;
};

// Decodes the serialized cache exactly like the browser does when it parses
// `window.__INITIAL_DATA__ = '...'` in buildHtmlDoc.
const decodeAsScriptLiteral = (serialized: string): string =>
  vm.runInNewContext(`'${serialized}'`);

const Probe: FC<{ url: string; id: string }> = ({ url, id }) => {
  const { isLoading, data, error } = useCachingFetch(url);
  let text = JSON.stringify(data);
  if (isLoading) text = 'loading';
  else if (error) text = `error: ${error.message}`;
  return <div data-testid={id}>{text}</div>;
};

beforeEach(() => wipeCache());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useCachingFetch', () => {
  it('starts loading, then returns data', async () => {
    mockFetch();
    render(<Probe url={URL_A} id="a" />);
    expect(screen.getByTestId('a').textContent).toBe('loading');
    await waitFor(() =>
      expect(screen.getByTestId('a').textContent).toBe(JSON.stringify(PEOPLE)),
    );
  });

  it('makes a single request for many components using the same URL', async () => {
    const fetchSpy = mockFetch();
    render(
      <>
        <Probe url={URL_A} id="a" />
        <Probe url={URL_A} id="b" />
        <Probe url={URL_A} id="c" />
      </>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('c').textContent).toBe(JSON.stringify(PEOPLE)),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports HTTP errors and retries when mounted again', async () => {
    const fetchSpy = mockFetch(respond(null, 500), respond(PEOPLE));
    const first = render(<Probe url={URL_A} id="a" />);
    await waitFor(() =>
      expect(screen.getByTestId('a').textContent).toMatch(/^error: .*500/),
    );
    first.unmount();

    render(<Probe url={URL_A} id="a" />);
    await waitFor(() =>
      expect(screen.getByTestId('a').textContent).toBe(JSON.stringify(PEOPLE)),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('reports network errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    render(<Probe url={URL_A} id="a" />);
    await waitFor(() =>
      expect(screen.getByTestId('a').textContent).toBe(
        'error: Failed to fetch',
      ),
    );
  });
});

describe('preloadCachingFetch', () => {
  it('makes data available to a synchronous server render', async () => {
    mockFetch();
    await preloadCachingFetch(URL_A);
    expect(renderToString(<Probe url={URL_A} id="a" />)).toContain('Ada');
  });

  it('keeps its data when another request wipes the cache mid-flight', async () => {
    mockFetch();
    const preload = preloadCachingFetch(URL_A);
    wipeCache(); // e.g. a concurrent server request starting
    await preload;
    expect(renderToString(<Probe url={URL_A} id="a" />)).toContain('Ada');
  });

  it('does not resurrect a wiped in-flight request', async () => {
    mockFetch();
    render(<Probe url={URL_A} id="a" />);
    wipeCache();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(serializeCache()).toBe('');
  });
});

describe('serializeCache / initializeCache', () => {
  it('returns an empty string for an empty cache', () => {
    expect(serializeCache()).toBe('');
  });

  it('transfers the cache so the client renders without fetching', async () => {
    const fetchSpy = mockFetch();
    await preloadCachingFetch(URL_A);
    const serialized = serializeCache();

    wipeCache(); // simulate a fresh browser
    initializeCache(decodeAsScriptLiteral(serialized));

    render(<Probe url={URL_A} id="a" />);
    expect(screen.getByTestId('a').textContent).toBe(JSON.stringify(PEOPLE));
    expect(fetchSpy).toHaveBeenCalledTimes(1); // only the server preload
  });

  it('transfers errors so hydration matches the server markup', async () => {
    mockFetch(respond(null, 500));
    await preloadCachingFetch(URL_A);
    const serverHtml = renderToString(<Probe url={URL_A} id="a" />);
    const serialized = serializeCache();

    wipeCache();
    initializeCache(decodeAsScriptLiteral(serialized));
    expect(renderToString(<Probe url={URL_A} id="a" />)).toBe(serverHtml);
  });

  it('ignores malformed input instead of throwing', () => {
    expect(() => initializeCache('')).not.toThrow();
    expect(() => initializeCache('not json')).not.toThrow();
    expect(() => initializeCache('[1,2,3]')).not.toThrow();
    expect(() => initializeCache('{"x": 42}')).not.toThrow();
    expect(serializeCache()).toBe('');
  });

  describe('XSS safety of the inline <script> injection', () => {
    const MALICIOUS = [
      {
        first: '</script><script>window.pwned = 1</script>',
        last: "'; window.pwned = 'quote'; '",
        address: '<!-- <script> \\ \\u0027',
        balance: 'line\u2028separator\u2029paragraph',
      },
    ];

    const loadPage = (serialized: string) =>
      new JSDOM(buildHtmlDoc(['', serialized], false), {
        runScripts: 'dangerously',
      }).window as unknown as Window & { pwned?: string };

    it('the raw JSON would be exploitable (sanity check for this test)', () => {
      const raw = JSON.stringify({ [URL_A]: { data: MALICIOUS } });
      expect(loadPage(raw).pwned).toBeDefined();
    });

    it('escapes the payload so no injected script runs', async () => {
      mockFetch(respond(MALICIOUS));
      await preloadCachingFetch(URL_A);
      const serialized = serializeCache();

      expect(serialized).not.toMatch(/[<>'"\u2028\u2029]/);
      // every backslash must start a \uXXXX escape
      expect(serialized).not.toMatch(/\\(?!u[0-9a-f]{4})/);

      const page = loadPage(serialized);
      expect(page.pwned).toBeUndefined();

      // ...and the browser receives exactly the original data.
      wipeCache();
      initializeCache(page.__INITIAL_DATA__ as string);
      render(<Probe url={URL_A} id="a" />);
      expect(screen.getByTestId('a').textContent).toBe(
        JSON.stringify(MALICIOUS),
      );
    });
  });
});
