# @marko/run-adapter-static

## 3.0.1

### Patch Changes

- 72210c7: Add the experimental `patches` option: links and forms to the app's routes update the live page from the page's patch, at its path with a final `!`, instead of loading a new document. The option is opt-in and needs a Marko release with patch support. The static adapter writes each page's patch beside its HTML, at its path with `.js`.
- a597890: Crawl a link's path without its query, so a page linked as `/users/1?tab=posts` is written to the `users/1.html` a static host serves. A page linked only from one with a query, such as `/posts?page=2`, needs listing in `urls`.

## 3.0.0

### Major Changes

- 1102a11: (breaking) Build server and client together, with Vite 8.4.5 or later, `@marko/vite` 7, and Marko 5.44 or 6.6. Only ES modules are published, and Run 0.12 needs Node 22.15 or later. To upgrade, remove the `linked` option, move options that depended on `isSsrBuild` or `build.ssr` to `environments.ssr` and `environments.client`, run custom builds with Vite’s app builder, and add `.marko-run/entries/` to `.gitignore`. The unfinished route explorer (`MR_EXPLORER`) is gone, with `routesGenerated`, the adapter hook made for it.

  Every adapter uses the client folder you configure, and Cloudflare’s is now `dist/public`, not `dist/client`. Builds that would publish server code fail: a server folder inside the client folder, one folder for both with the Netlify, static, and Vercel adapters, or server files named into an assets folder that both builds share. Set `environments.client.build.outDir` to a folder of its own, such as `dist/public`.

## 2.0.13

### Patch Changes

- 6c9b255: Write redirect pages as same-origin paths or http(s) URLs only, and crawl a path with repeated slashes as the path a static host serves for it.
- ec35aab: Stop writing pages for the literal paths of unnamed `$` and `$$` routes, such as `products/$.html`; those routes are still built for the paths that link to them.

## 2.0.12

### Patch Changes

- 8590024: Write each page once under `RewriteWith` and `RewriteWithout`, in the form the option prefers, instead of both `foo.html` and `foo/index.html` depending on how pages link to it.

## 2.0.11

### Patch Changes

- b6141f9: Have `marko-run dev` run the same entry and `platform` the deployed adapter uses, and keep the static crawler on its own origin for links whose path starts with `//`.

## 2.0.10

### Patch Changes

- 314ed7e: Preview server redirects to the 404 page again; the `Location` header was being dropped by the compression middleware, leaving browsers on a blank page.

## 2.0.9

### Patch Changes

- 4fd421f: Fail the build when a route answers with a client or server error while crawling. Such a path writes no file, so the build previously finished green with the page missing from `dist/public` and only a `console.warn` to show for it. `crawl` now collects every failed path and throws once crawling settles, listing each status and path. A success status with nothing to prerender — the 204 a handler-only route falls back to, say — still only warns.
- ec72878: Serve the prerendered `+404` page from `marko-run preview` with a real 404 status. sirv's `send` ends with an unconditional `writeHead(200, …)` that overwrote the status assigned from its `setHeaders` hook, so `GET /404` answered 200 with the 404 body and no request ever produced a 404 status.
- 4fd421f: Log a summary once the static build finishes crawling: how many paths succeeded, failed, redirected and answered `404`, followed by each path that answered `404` or a status the crawler has no handling for, with its status. Those paths still do not fail the build, but they were previously invisible (a `404`) or a lone warning per path (everything else), so they are now listed together under the counts.

## 2.0.8

### Patch Changes

- 6769e8d: Stop crawling `<a download>` links, and honor `rel="nofollow"` (plus `enclosure` and `external`) when it appears alongside other `rel` tokens. A bare `download` attribute parses as an empty string, so the check meant to skip those links only ever matched `download="filename"`, and `rel` was compared as a whole string rather than a token list. Links to files the app server does not serve were followed, and each one wrote the 404 page out under that path.
- 040e33c: Match `<link rel>` against each of its tokens when deciding what to crawl. `rel` is a space-separated token list, but it was compared as a whole string, so a page linked as `rel="alternate stylesheet"` fell through the allowlist and was left out of the static build.
- 8f4f0c3: Resolve crawled links against the page they were found on rather than the origin. A relative href previously lost its directory, so `./sibling` on `/docs/reference/language` was crawled as `/sibling`, which 404s and wrote the 404 page out under that name.

## 2.0.7

### Patch Changes

- cf911bd: Fix a race where the build could complete before crawled pages were fully written to disk, intermittently causing missing or truncated files in the static output.

## 2.0.6

### Patch Changes

- 18ae9fe: Add first-class validation support, data loading pattern and typed url builder

## 2.0.5

### Patch Changes

- 86eb3fe: Vite 8 support

## 2.0.4

### Patch Changes

- 7820bbd: Static adapter crawls non-html files

## 2.0.3

### Patch Changes

- e05ccf6: Update marko run peer dependency

## 2.0.2

### Patch Changes

- 69edb49: Update peer dependency

## 2.0.1

### Patch Changes

- 459f722: fix(adapter-static): updated marko/vite and add missing dependency on htmlparser2
- Updated dependencies [459f722]
  - @marko/run@0.7.7

## 2.0.0

### Minor Changes

- faadf30: Default trailing slash behavior to RedirectWithout, and respect in static adapter

### Patch Changes

- 3bdc18e: Add escaping character '`' to route paths
Add context convenience methods: fetch, render, redirect, back
Update static adapter to use `sirv` in preview mode
- Updated dependencies [3bdc18e]
- Updated dependencies [faadf30]
  - @marko/run@0.7.0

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

- 2440a7f: Add compression to static adapter preview server
- Updated dependencies [3578493]
  - @marko/run@0.6.0
