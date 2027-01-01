<h1 align="center">
  <!-- Logo -->
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/marko-js/run/raw/main/assets/marko-run-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/marko-js/run/raw/main/assets/marko-run.png">
    <img alt="Marko Run Logo" src="https://github.com/marko-js/run/raw/main/assets/marko-run.png" width="400">
  </picture>
  <br/>
  @marko/run-adapter-node
	<br/>
</h1>

Preview and deploy [@marko/run](../serve/README.md) apps on Connect-style servers

## Installation

```sh
npm install @marko/run-adapter-node
```

## Usage

In your application's Vite config file (eg. `vite.config.js`), import and register this adapter with the `@marko/run` Vite plugin:

```ts
import { defineConfig } from "vite";
import marko from "@marko/run/vite";
import nodeAdapter from "@marko/run-adapter-node";

export default defineConfig({
  plugins: [
    marko({
      adapter: nodeAdapter(),
    }),
  ],
});
```

## Middleware

Use this package's middleware to serve your routes from a server of your own. Pass the file that starts it to the CLI:

```sh
marko-run dev src/index.ts
marko-run build src/index.ts
marko-run preview src/index.ts
```

The CLI sets the `PORT` env variable to the port your server should listen on. In dev the middleware also serves your app's browser files, and route edits apply without restarting your server.

The build puts this server in `dist` and your app's browser files in `dist/public`, so serve that folder too.

The middleware converts Connect-style requests to [WHATWG requests](https://fetch.spec.whatwg.org/#request-class) and writes [WHATWG responses](https://fetch.spec.whatwg.org/#response-class) back to the Connect response.

### Router Middleware

This middleware fully handles requests that match a route.

```ts
// src/index.ts
import path from "node:path";
import express from "express";
import { routerMiddleware } from "@marko/run-adapter-node/middleware";

express()
  .use(express.static(path.join(import.meta.dirname, "public")))
  .use(routerMiddleware()) // register the router middleware
  .listen(process.env.PORT);
```

### Match and Invoke Middleware

The match middleware attaches the matched route and its metadata to the request, and the invoke middleware responds with it. This is useful if you have other middleware that need to run between the two.

```ts
// src/index.ts
import path from "node:path";
import express from "express";
import {
  invokeMiddleware,
  type MatchedRoute,
  matchMiddleware,
} from "@marko/run-adapter-node/middleware";

declare module "http" {
  interface IncomingMessage {
    route?: MatchedRoute;
  }
}

express()
  .use(express.static(path.join(import.meta.dirname, "public")))
  .use(matchMiddleware()) // register the match middleware
  // ...other middleware here
  .use((req, res, next) => {
    // `req.route` will be populated if the match middleware found a route
    if (req.route) {
      // do something with `req.route.config` which will contain the route's meta data
    }
    next();
  })
  .use(invokeMiddleware()) // finally invoke the matched route
  .listen(process.env.PORT);
```

### Import Router Middleware

Add this before middleware that calls [`@marko/run/router`](https://github.com/marko-js/run/blob/main/README.md#embedding-in-existing-server) itself, for example to pass your routes more on `platform`. In dev it loads the router and serves your app's browser files. In production it passes every request through.

```ts
// src/index.ts
import path from "node:path";
import express from "express";
import * as Run from "@marko/run/router";
import {
  createMiddleware,
  importRouterMiddleware,
} from "@marko/run-adapter-node/middleware";

const startedAt = Date.now();

express()
  .use(express.static(path.join(import.meta.dirname, "public")))
  .use(importRouterMiddleware())
  .use(
    createMiddleware((request, platform) =>
      Run.fetch(request, { ...platform, startedAt }),
    ),
  )
  .listen(process.env.PORT);
```
