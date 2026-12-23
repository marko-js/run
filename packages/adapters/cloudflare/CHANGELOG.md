# @marko/run-adapter-cloudflare

## 0.2.0

### Minor Changes

- 1102a11: (breaking) Build server and client together, with Vite 8.4.5 or later, `@marko/vite` 7, and Marko 5.44 or 6.6. Only ES modules are published, and Run 0.12 needs Node 22.15 or later. To upgrade, remove the `linked` option, move options that depended on `isSsrBuild` or `build.ssr` to `environments.ssr` and `environments.client`, run custom builds with Vite’s app builder, and add `.marko-run/entries/` to `.gitignore`. The unfinished route explorer (`MR_EXPLORER`) is gone, with `routesGenerated`, the adapter hook made for it.

  Every adapter uses the client folder you configure, and Cloudflare’s is now `dist/public`, not `dist/client`. Builds that would publish server code fail: a server folder inside the client folder, one folder for both with the Netlify, static, and Vercel adapters, or server files named into an assets folder that both builds share. Set `environments.client.build.outDir` to a folder of its own, such as `dist/public`.

## 0.1.1

### Patch Changes

- 3248158: Preview with the local bindings dev uses, and type `platform.env` from the bindings the app declares on `CloudflareEnv`.

## 0.1.0

### Minor Changes

- 4e9859e: Add a Cloudflare adapter that develops, previews and deploys apps on Cloudflare Workers, with the app's own entry as the Worker when given one.
