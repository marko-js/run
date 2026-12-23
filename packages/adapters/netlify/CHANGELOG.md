# @marko/run-adapter-netlify

## 3.1.1

### Patch Changes

- 1102a11: (breaking) Build server and client together, with Vite 8.4.5 or later, `@marko/vite` 7, and Marko 5.44 or 6.6. Only ES modules are published, and Run 0.12 needs Node 22.15 or later. To upgrade, remove the `linked` option, move options that depended on `isSsrBuild` or `build.ssr` to `environments.ssr` and `environments.client`, run custom builds with Vite’s app builder, and add `.marko-run/entries/` to `.gitignore`. The unfinished route explorer (`MR_EXPLORER`) is gone, with `routesGenerated`, the adapter hook made for it.

  Every adapter uses the client folder you configure, and Cloudflare’s is now `dist/public`, not `dist/client`. Builds that would publish server code fail: a server folder inside the client folder, one folder for both with the Netlify, static, and Vercel adapters, or server files named into an assets folder that both builds share. Set `environments.client.build.outDir` to a folder of its own, such as `dist/public`.

## 3.1.0

### Minor Changes

- b6141f9: Have `marko-run dev` run the same entry and `platform` the deployed adapter uses, and keep the static crawler on its own origin for links whose path starts with `//`.

## 3.0.7

### Patch Changes

- 14ae612: Serve dotted URLs (e.g. `report.2024.pdf`, `jane.doe`, `.xml`/`.json` routes) on the edge adapter; previously any path containing a dot skipped the router and 404ed.

## 3.0.6

### Patch Changes

- 8ad1405: Remove Playwright from the test suite in favor of an in-process jsdom test browser, and make dev/preview server shutdown reliable — faster, less flaky tests.

## 3.0.5

### Patch Changes

- 2391732: Avoid Node's `DEP0190` deprecation warning by joining the command and args into a single string instead of passing an args array alongside `shell: true` when spawning the dev/preview server.

## 3.0.4

### Patch Changes

- 18ae9fe: Add first-class validation support, data loading pattern and typed url builder

## 3.0.3

### Patch Changes

- 86eb3fe: Vite 8 support

## 3.0.2

### Patch Changes

- e05ccf6: Update marko run peer dependency

## 3.0.1

### Patch Changes

- 69edb49: Update peer dependency

## 3.0.0

### Patch Changes

- Updated dependencies [3bdc18e]
- Updated dependencies [faadf30]
  - @marko/run@0.7.0

## 2.0.1

### Patch Changes

- 9c835da: Check if netlify CLI is installed before starting preview
- Updated dependencies [4926e0a]
  - @marko/run@0.6.6

## 2.0.0

### Major Changes

- a8580d7: Update Netlify adapter to latest, minor other fixes

### Patch Changes

- Updated dependencies [a8580d7]
  - @marko/run@0.6.5

## 1.0.2

### Patch Changes

- d2c8499: Ensure page responses are encoded as ReadableStream, fix Netlify edge function builds, fix Windows issues
- Updated dependencies [d2c8499]
  - @marko/run@0.6.3

## 1.0.1

### Patch Changes

- 2170e27: Fix release of adapters and explorer
- Updated dependencies [dd4bc10]
  - @marko/run@0.6.1

## 1.0.0

### Patch Changes

- Updated dependencies [3578493]
  - @marko/run@0.6.0
