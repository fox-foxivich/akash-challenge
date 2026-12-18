# People Directory

A small React SSR framework (Fastify + esbuild + MSW), a caching fetch library,
and a demo application that renders a directory of people. See
[DevTask.md](./DevTask.md) for the original brief.

## Getting started

Requires Node.js 22 or newer (`.nvmrc` pins 22 LTS; run `nvm use`).

```bash
npm ci        # install exactly what package-lock.json describes
npm start     # build and serve on http://localhost:3000
```

| Route                | What it shows                                                           |
| -------------------- | ----------------------------------------------------------------------- |
| `/`                  | Landing page with links                                                 |
| `/appWithoutSSRData` | Server renders `Loading...`, the browser fetches the data (1 request)   |
| `/appWithSSRData`    | Fully server-rendered; the cache is shipped to the browser (0 requests) |

All API calls go to MSW mocks, both on the server and in the browser, so no
network connection is needed.

## Scripts

| Script              | Purpose                                                   |
| ------------------- | --------------------------------------------------------- |
| `npm start`         | `build`, then run `dist/server.js` with source maps       |
| `npm run build`     | Clean `dist/`, copy the MSW worker, bundle server, client |
| `npm run typecheck` | `tsc --noEmit` over the whole project                     |
| `npm run lint`      | ESLint                                                    |
| `npm run format`    | Prettier, write mode (`format:check` only checks)         |
| `npm test`          | Vitest, single run (`test:watch` for watch mode)          |
| `npm run check`     | typecheck + lint + format check + tests (what CI runs)    |

## Task 1: project setup, and why

**Reproducible installs.** `package-lock.json` is now part of the project and CI
uses `npm ci`. Without it `^` ranges drifted: a fresh install pulled `msw`
2.15.0 while the committed service worker was from 2.3.1.

**Node version.** `.nvmrc` and `engines` pin Node 22 LTS, so local machines and
CI run the same runtime. `@types/node` was bumped to 22 to match.

**Build.**

- Entry points now name the real files (`index.ts` / `index.tsx`). esbuild
  happened to resolve the old `index.js` paths, but that was misleading.
- The MSW worker is copied from `node_modules/msw/lib/` at build time instead of
  from a hand-committed copy, so it always matches the installed `msw` version.
  The stale copy in `framework/mock-server/` and the unused
  `msw.workerDirectory` setting (which made `npm i` create a stray `mockServer/`
  folder) were removed.
- `process.env.NODE_ENV="production"` is defined for both bundles, so the
  production React build is used (server bundle 1.1 MB -> 950 KB).
- Source maps are emitted and `npm start` runs Node with
  `--enable-source-maps`, so server stack traces point at the TypeScript source
  instead of the minified bundle.
- Removed the misleading `"main": "index.js"`; added `"private": true` so the
  package can't be published by accident.

**TypeScript.** The generated 180-line `tsconfig.json` was replaced by a short,
explicit one. It adds the `dom` lib (the client code uses `window`/`document`),
`moduleResolution: bundler` (esbuild does the bundling), `noEmit` (tsc only
type-checks), and `isolatedModules` (esbuild compiles files one by one).
`strict` stays on.

**Linting and formatting.** ESLint 9 (flat config) with `typescript-eslint`,
`react` and `react-hooks`. `react-hooks` matters most here because the library
is a hook. Prettier is used because the existing code was already formatted
with it (see `.idea/prettier.xml`), so the code style doesn't change.
`eslint-config-prettier` keeps the two from fighting over formatting.

**Tests.** Vitest: it uses the same esbuild transform as the build, needs
almost no config, and its API is Jest-compatible. React Testing Library and
jsdom are used for the hook tests. The old `test` script that always failed
was replaced.

**CI.** `.github/workflows/ci.yml` runs `npm ci`, typecheck, lint, format check,
tests and the build on every push to `main` and on pull requests.

**Repository hygiene.** `.gitignore` covers `node_modules/`, `dist/`,
`coverage/`, logs, `.DS_Store` and the per-user `.idea/workspace.xml`. The
shared `.idea` settings (Prettier on save) stay in the repo. A committed
`.DS_Store` was removed.

## Task 2: the caching fetch library

Everything lives in `caching-fetch-library/cachingFetch.ts`. Its public API is
unchanged, and no file outside it was changed for this task.

**Store.** A module-level `Map<url, entry>`. Each entry is
`pending` (holds the in-flight promise), `success` (data) or `error`. Entries
are replaced, never mutated, so each one is a stable snapshot.

**`useCachingFetch`** reads the store through `useSyncExternalStore`, React's
supported way to subscribe to external state. It is tear-free, and the same
snapshot is used for server rendering and hydration. A `useEffect` starts the
request if there is no entry yet (effects don't run on the server).

- **One request for many components.** All three components (`App`, `Person`,
  `Name`) ask for the same URL. The first caller creates a `pending` entry;
  everyone else joins its promise. Result: exactly 1 network request on
  `/appWithoutSSRData`.
- **Errors.** Non-2xx responses become errors (bare `fetch` doesn't reject on
  them), as do network failures. An `error` entry is retried the next time a
  component using the URL mounts, so one failure doesn't stick forever.
- **Stale writes.** When a request finishes, its result is only written if that
  request is still the current entry for the URL. A request that was in flight
  during `wipeCache()` cannot bring old data back.

**`preloadCachingFetch`** awaits the same loader and then writes the result
back into the cache explicitly. That matters because the server cache is shared
between requests and every request starts with `wipeCache()`. If request B
starts while request A is awaiting, A's entry is wiped. Writing it back right
before A's synchronous `renderToString` guarantees A still renders its data.
Checked with 20 concurrent `/appWithSSRData` requests: all 20 came back fully
rendered.

**`serializeCache` / `initializeCache`.** Settled entries are serialized as
`{ [url]: { data } | { error } }`. Errors are included so the browser hydrates
the same markup the server sent, and then retries. `initializeCache` validates
the shape and ignores malformed input rather than breaking the page (the hook
simply fetches instead). The client framework deletes `window.__INITIAL_DATA__`
after initialization.

### Security: XSS in the SSR initial data

`framework/server/buildHtmlDoc.ts` injects the serialized cache as
`<script>window.__INITIAL_DATA__ = '${initialData}'</script>` without
escaping it. With plain `JSON.stringify` output, any API value containing `'`
breaks out of the string literal, and `</script>` breaks out of the script
element. Either way, attacker-controlled data from the API can run arbitrary
JavaScript on the page. The test suite includes a sanity test proving that the
raw JSON is exploitable.

Since the task forbids changing the framework, the fix lives in
`serializeCache`. It escapes every character that is meaningful in that context
(`\ ' " < > &` and U+2028/U+2029) as a `\uXXXX` sequence. The browser decodes
those escapes while parsing the string literal, so `window.__INITIAL_DATA__`
holds the exact JSON text and `initializeCache` can parse it directly. The
output never contains a quote, `<` or a raw backslash, so neither breakout is
possible.

The tests render the real `buildHtmlDoc` output in jsdom with scripts enabled.
They feed in data containing `</script><script>…`, `'; …; '`, `<!--`,
backslashes and line separators, then assert that nothing injected runs and
that the browser ends up with exactly the original data.

The proper long-term fix belongs in the framework (see Known issues).

## Verification

- `npm run check` passes: typecheck, lint, formatting and 13 tests.
- `/appWithoutSSRData` in Chrome: 75 people, exactly 1 request to the people
  API, no console errors.
- `/appWithSSRData` with JavaScript disabled (`curl`): the full list (75 people)
  is in the HTML.
- `/appWithSSRData` in Chrome: 75 people, 0 requests to the people API, no
  hydration warnings.

## Known issues and next steps

**Framework**

- **XSS should be fixed at the source.** `buildHtmlDoc` should do its own
  encoding, e.g. emit `<script type="application/json" id="__INITIAL_DATA__">`
  with `<` escaped, instead of trusting every caller to pre-escape.
- **Shared server cache.** The cache is a module singleton, so concurrent SSR
  requests share and wipe each other's state. The write-back in
  `preloadCachingFetch` keeps rendering correct, but data from one request can
  still appear in another request's serialized cache. That is harmless for
  this single public URL, and a data leak for anything user-specific. Fix: a
  per-request cache created by the framework, passed through React context or
  `AsyncLocalStorage`.
- **No Content-Security-Policy or other security headers.** A CSP would also
  need a nonce for the inline data script.
- **MSW is always on.** It starts unconditionally, including in a production
  build. It should depend on an environment flag.
- **Hard-coded settings.** Port 3000 and paths relative to the working
  directory (`./dist/...`). No graceful shutdown, no cache headers for
  `/client.js`.

**Library**

- **No cache lifetime.** No expiry, invalidation, size limit or refetch, and no
  request cancellation (`AbortController`) when every consumer unmounts.
- **URL-only key.** Fine for these GETs; other methods or headers would need a
  richer key.
- **`data` is `unknown`.** The application validates it with valibot in every
  component on every render (three times per person). Validating once in the
  library, or memoizing it, would be cheaper.

**Project**

- **`npm audit` reports 4 vulnerabilities.** Fastify 4 / find-my-way (high) and
  valibot 0.30 (moderate). The fixes are major upgrades (Fastify 5,
  valibot 1.x, which renames `v.Output` to `v.InferOutput` in
  `application/validation.ts`), so they were left out of this change.
- **No E2E tests.** The acceptance criteria are about real network requests
  and JS-disabled rendering. Playwright tests for both routes would lock them
  in.
- **No pre-commit hook.** `lint-staged` with `husky` would run Prettier and
  ESLint on changed files before each commit.
- **Empty placeholder files.** `application/data.d.ts` and
  `framework/client/window.d.ts` are empty and could be deleted.
