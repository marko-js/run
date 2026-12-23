# Cleanup

Duplication, dead code, inconsistencies, refactor opportunities. Format and rules: [README.md](README.md).

## Revisit: surface pre-stream page-render errors to the +500 page

`packages/run/src/runtime/internal.ts` › `createContext.render` | 2026-08-11 | impact:med | effort:med

An error thrown during a page's synchronous render pass escapes the generated `invoke`'s try/catch because the response body is lazy; the node middleware hits it mid-iteration and hands it to the host framework, so an Express custom entry serves its default error page (stack trace included with `NODE_ENV` unset) and `+500.marko` never renders. A working approach was prototyped and shelved in PR #255: make `context.render` async, eagerly pull/replay the sync render pass (bounded by one macrotask), and await it so the rejection reaches `invoke`'s existing catch — mid-stream errors stay the territory of `<try>`/`<@catch>`. Notes from that spike: the client-entry `<script>` preamble flushes as a chunk before the page body, so a one-chunk peek is not enough; and a `<const/x=(() => { throw })()>` never surfaces its error to the stream at all (separate marko behavior — repro with a throw in a rendered expression instead).

## Wire the real `build.assetsDir` into the Netlify edge entry's `excludedPath`

`packages/adapters/netlify/src/default-edge-entry.ts` › `config` | 2026-08-11 | impact:low | effort:med

The edge entry's `excludedPath: ["/assets/*"]` hardcodes Vite's default `build.assetsDir`, so a project that overrides `assetsDir` invokes the edge function for every asset request; each still serves correctly via `context.next()`, it just loses the skip. The entry is a static file copied by `getEntryFile()`, so honoring the option means templating the entry at build time (or generating the config from the resolved Vite config) — plumbing that doesn't exist today.

## Build the crawler's initial queue from the deduped `seen` set, not the raw start-path array

`packages/adapters/static/src/crawler.ts` › `crawl` | 2026-07-18 | impact:low | effort:low

`crawl()` computes `startPaths = paths.map(resolvePath).concat(notFoundPath).filter(Boolean)`, seeds `seen = new Set(startPaths)` (deduplicated, and used to guard links discovered mid-crawl at crawler.ts:36 and redirect targets at crawler.ts:93), but then builds the work list as `queue = startPaths.map(visit)` over the raw array (crawler.ts:152). So duplicates in `startPaths` each spawn a `visit()`, unlike links found during crawling which are deduped through `seen`. `pathsToVisit` in `buildEnd` can legitimately contain duplicates: it pushes every param-free route path and then appends `options.urls` without dedup (index.ts:128-138), so a path that is both an ordinary param-free route and listed in `urls` is visited twice. For an expensive `200` param-free page that means two renders both writing the same `dist/public/*.html`, racing each other and doubling render cost (observed as a doubled crawl for such a path). Fix: seed the queue from the deduped set (`queue = [...seen].map(visit)`) or dedup `pathsToVisit` in `buildEnd`. Each duplicate visit also lands in its own bucket of the `CrawlResults` `crawl` now returns, so the crawl summary it logs counts such a path once per duplicate and overstates how much of the site was crawled.

## Generate route types for projects with only a `jsconfig.json`

`packages/run/src/vite/plugin.ts` › `writeTypesFile` | 2026-07-18 | impact:low | effort:low

`writeTypesFile` only emits `.marko-run/routes.d.ts` when the root has a `tsconfig*.json`, so a JS project with a `jsconfig.json` never gets the generated route types that power the typed `Run` namespace in editors (verified: dev with only `jsconfig.json` produces no `.marko-run/` directory at all; renaming it to `tsconfig.json` generates `routes.d.ts`). VS Code's JS language service consumes `.d.ts` files through jsconfig, so match `jsconfig*.json` as well.

## Show "handler" in the build routes table only for verbs the handler exports

`packages/run/src/vite/utils/log.ts` › `logRoutesTable` | 2026-07-18 | impact:low | effort:low

`logRoutesTable` pushes "handler" into a row's entry chain whenever `route.handler` exists, regardless of verb: a route with `+page.marko` and a `+handler.ts` exporting only `POST` prints its GET row as `handler -> page`, implying a GET handler runs before the page when none exists. The per-verb information is already available — `getVerbs` derives verbs from `route.handler?.verbs` (packages/run/src/vite/utils/route.ts:13) — so the cell could check `route.handler.verbs.includes(verb)` before pushing. Cosmetic, but the table is the main at-a-glance view of each route's execution chain.

## Reconcile the two in-flight-slot guards in the dev request logger so the `⁺` slot stops leaking

`packages/run/src/adapter/logger.ts` › `logger` | 2026-08-03 | impact:low | effort:low

The `logger` middleware claims an in-flight slot with `if (index < IdChars.length)` but releases it in `done()` with `if (index < 10)`. Index 10 is the `⁺` overflow marker, so the first time 11 requests are in flight at once its bit (1024) is set and never cleared: `inFlight` is stuck at 1024 for the rest of the dev server's life, and every later 11-way concurrent burst computes `index === 11`, reads `IdChars[11]` as `undefined`, and string-concatenates that into the log line. Driving `logger()` with two successive bursts of 11 concurrent requests shows it: the first prints `━▶⁺ GET /… 200`, the second and every one after print `━━▶undefined GET /… 200`, and it never recovers (the same `undefined` already appears at 12 concurrent requests even before the leak). `⁺` is meant to be a shared overflow label that never claims a bit, so both guards should derive from one constant — `index < IdChars.length - 1` — after which `inFlight` caps at 1023 and the id can never be `undefined`. Dev-only: `devServer.middlewares.use(logger())` in `packages/run/src/adapter/dev-server.ts` is the sole call site.

## The deprecated `MarkoRun` blocks are 83% of `routes.d.ts` and are load-bearing: removing them trips TS2589

`packages/run/src/vite/codegen/index.ts` › `renderRouteTypeInfo` | 2026-08-20 | impact:med | effort:med

`renderRouteTypeInfo` emits a `namespace MarkoRun` block per route file carrying twelve `@deprecated` aliases, each rebuilding the same union of every path the file covers. On a generated 307-route app that is 649,315 of 777,926 bytes (83.5%) of `.marko-run/routes.d.ts` and 4,980 of 14,890 lines; at 1063 routes the file is 3.07 MB. The obvious conclusion — delete them and the type-check gets faster — is wrong twice over, and both traps are worth recording before someone tries it. Removing every deprecated alias but keeping `Route` and `Context` drops the 1063-route file from 3.07 MB to 1.25 MB and leaves cold `mtc` unchanged (39.10 s stock vs 39.17 s, both clean); a full strip at 307 routes is 8.73 s vs 8.80 s. But a full strip at 1063 routes makes a plain `${$global.params.id}` in a `+page.marko` report `error TS2589 Type instantiation is excessively deep and possibly infinite`, and a strip that keeps only `Route` degrades the same expression to `'$global.params' is of type 'unknown'`. So the deprecated aliases are accidentally priming instantiations the real types depend on, and the route-union representation is already at TypeScript's ceiling at that project size. Shrinking the emitted types is still worth doing for editor memory and readability, but it needs the union shape fixed first (an indexed lookup rather than a per-file union of every path), not just a deletion — and it should not be sold as a type-check speedup.

## Expose `./package.json` from the exports maps of `@marko/run` and the adapters

`packages/run/package.toggle.json` › `exports` | 2026-09-25 | impact:low | effort:low

The published `exports` of `@marko/run` 0.11.13, `@marko/run-adapter-node` 2.0.6, `@marko/run-adapter-netlify` 3.0.7 and `@marko/run-adapter-static` 2.0.10 have no `./package.json` entry, so `require("@marko/run/package.json")`, the usual way a version audit, bug-report script or toolchain printout reads an installed package's version, throws `ERR_PACKAGE_PATH_NOT_EXPORTED`. `marko` and `@marko/type-check` resolve it, and `@marko/vite` has no exports map at all, so tools have to special-case these four packages or read the file by hand. Each package keeps its map twice, the dev one in `package.json` (pointing at `src/`) and the publish one in `package.toggle.json` that `scripts/pkg-toggle.js` swaps in, so add `"./package.json": "./package.json"` to both in `packages/run` and every `packages/adapters/*`. Verified by installing each published version from npm and running `node -e 'require("<name>/package.json")'`; prettier-plugin-marko has the same gap filed in its own repo.
