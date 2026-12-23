# @marko/run-adapter-node

## 3.0.0

### Major Changes

- 1102a11: (breaking) Build server and client together, with Vite 8.4.5 or later, `@marko/vite` 7, and Marko 5.44 or 6.6. Only ES modules are published, and Run 0.12 needs Node 22.15 or later. To upgrade, remove the `linked` option, move options that depended on `isSsrBuild` or `build.ssr` to `environments.ssr` and `environments.client`, run custom builds with Vite’s app builder, and add `.marko-run/entries/` to `.gitignore`. The unfinished route explorer (`MR_EXPLORER`) is gone, with `routesGenerated`, the adapter hook made for it.

  Every adapter uses the client folder you configure, and Cloudflare’s is now `dist/public`, not `dist/client`. Builds that would publish server code fail: a server folder inside the client folder, one folder for both with the Netlify, static, and Vercel adapters, or server files named into an assets folder that both builds share. Set `environments.client.build.outDir` to a folder of its own, such as `dist/public`.

### Patch Changes

- 1102a11: Fix `marko-run dev` with the Node adapter's middleware when `NODE_ENV` is a name of your own, such as `staging`. Every request failed, because the adapter took it for a production server.

## 2.0.6

### Patch Changes

- 18ae9fe: Add first-class validation support, data loading pattern and typed url builder

## 2.0.5

### Patch Changes

- 86eb3fe: Vite 8 support

## 2.0.4

### Patch Changes

- e05ccf6: Update marko run peer dependency

## 2.0.3

### Patch Changes

- 69edb49: Update peer dependency

## 2.0.2

### Patch Changes

- 4d9af62: Prevent router code from being code-split

## 2.0.1

### Patch Changes

- 0b22d0b: Fix adapter runtime loading in dev mode
- Updated dependencies [0b22d0b]
  - @marko/run@0.7.4

## 2.0.0

### Patch Changes

- Updated dependencies [3bdc18e]
- Updated dependencies [faadf30]
  - @marko/run@0.7.0

## 1.0.1

### Patch Changes

- 2170e27: Fix release of adapters and explorer
- Updated dependencies [dd4bc10]
  - @marko/run@0.6.1

## 1.0.0

### Patch Changes

- Updated dependencies [3578493]
  - @marko/run@0.6.0
