<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/marko-js/run/raw/main/assets/marko-run-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/marko-js/run/raw/main/assets/marko-run.png">
    <img alt="Marko Run Logo" src="https://github.com/marko-js/run/raw/main/assets/marko-run.png" width="400">
  </picture>
  <h4>Get your app up and <em>running</em> with <a href="https://markojs.com">Marko</a>!</h4>
</div>

## Features

- 🚀 Fastest way to build a Marko app
- 💖 Scales from zero configuration
- ⚡️ Pages live-reload as you make changes
- 📁 Directory-based routes, layouts, and middleware
- 🖌️ TypeScript powered editor support
- 🧬 [Designed with web standards](https://developer.mozilla.org/en-US/docs/Web/API/URLPattern/URLPattern) to run anywhere

And when you build your production-ready app:

- 🔥 Blazing fast server-side rendering
- 🌊 Streams content to users ASAP
- 📦 Partial hydration & automatic code splitting
- 🚢 Deploy to multiple platforms

## Installation

> **Warning**
> This project is in BETA - use at your own peril, but please do provide helpful feedback.

```sh
npm install @marko/run
```

### Getting Started / Zero Config

`marko-run` makes it easy to get started without little to no config. The package ships with a default Vite config and node-based adapter.

To get started from a template:

1. `npm init marko -- -t basic`
2. `cd ./<PROJECT_NAME>`
3. `npm run dev`

Or manually create a project:

1. Install `@marko/run`
2. Create file `src/routes/+page.marko`
3. Run `npm exec marko-run`

Finally open `http://localhost:3000` 🚀

### CLI

**`dev`** - Start a development server in watch mode

```sh
> npm exec marko-run
```

or (with explicit sub command)

```sh
> npm exec marko-run dev
```

**`build`** - Create a production build

```sh
> npm exec marko-run build
```

**`preview`** - Create a production build and start the preview server

```sh
> npm exec marko-run preview
```

**Your own server entry** - Pass the file that starts your server, or exports a request handler, to each command

```sh
> npm exec marko-run dev src/index.ts
> npm exec marko-run build src/index.ts
> npm exec marko-run preview src/index.ts
```

For an entry that starts a server, `dev` and `preview` set the `PORT` env variable to the port it should listen on. See the [Node adapter](https://github.com/marko-js/run/blob/main/packages/adapters/node/README.md#middleware) for how to serve your routes from a Node server, or [Embedding](#embedding) for a request handler.

## File-based Routing

<!-- ### Nested Routing

*🎗 TODO: provide a quick overview* -->

### Routes Directory

The plugin looks for route files in the configured **routes directory**. By default, that’s `./src/routes`, relative to the Vite config file.

To change what directory routes are found in:

```ts
// vite.config.ts
import { defineConfig } from "vite";
import marko from "@marko/run/vite";

export default defineConfig({
  plugins: [
    marko({
      routesDir: "src/pages", // Use `./src/pages` (relative to this file) as the routes directory
    }),
  ],
});
```

### Routable Files

The router only recognizes certain filenames which are all prefixed with `+` ([Why?](#What-about-markoserve)). The following filenames will be discovered in any directory inside your application’s [routes directory](#routes-directory).

#### `+page.marko`

These files establish a route at the current directory path which will be served for `GET` requests with the HTML content of the page. Only one page may exist for any served path.

#### `+layout.marko`

These files provide a **layout component**, which will wrap all nested layouts and pages.

Layouts are like any other Marko component, with no extra constraints. Each layout receives the request, path params, URL, and route metadata as input, as well as a `renderBody` which refers to the nested page that is being rendered.

```marko
<main>
  <h1>My Products</h1>

  <${input.renderBody}/> // render the page or layout here
</main>
```

#### `+handler.*`

These files establish a route at the current directory path which can handle requests for any HTTP method — export functions named `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, or `QUERY`.

Typically, these will be `.js` or `.ts` files depending on your project. Like pages, only one handler may exist for any served path.

Handlers are created with the global [`Run` namespace's](#the-run-global-namespace) verb helpers (`Run.GET`, `Run.POST`, etc.) which add [request validation, typed bodies, and data loading](#validation-and-data-loading):

```ts
export const POST = Run.POST(async (context, next) => {
  const { request, params, url, meta } = context;
  return new Response("Successfully updated", { status: 200 });
});
```

<details>
  <summary>More Info</summary>

- Valid exports are named `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, `QUERY`.
- Exports can be one of the following
  - Handler function (see below) — created with the matching `Run` verb helper
  - Array of handler functions - will be composed by calling them in order
  - Promise that resolves to a handler function or array of handler functions
- Handler functions are synchronous or asynchronous functions that
  - Receives a `context` and `next` argument,
    - The `context` argument contains the WHATWG request object, path parameters, URL, and route metadata.
    - The `next` argument will render the page for `GET`, `HEAD`, and `POST` requests where applicable or return a `204` response. Pass it an object to [make data available](#loading-data) to downstream handlers and the page.
  - Return a WHATWG response, throw a WHATWG response, or return undefined. If the function returns undefined the `next` argument will be automatically called and used as the response.

    ```js
    export function POST(context, next) {
      const { request, params, url, meta } = context;
      return new Response("Successfully updated", { status: 200 });
    }

    export function PUT(context, next) {
      // `next` will be called for you by the runtime
    }

    export async function GET(context, next) {
      // do something before calling `next`
      const response = await next();
      // do something with the response from `next`
      return response;
    }

    export function DELETE(context, next) {
      return new Response("Successfully removed", { status: 204 });
    }
    ```

</details>

#### `+middleware.*`

These files are like layouts, but for handlers. Middleware files are called before handlers and let you perform arbitrary work before and after.

> **Note**: Unlike handlers, middleware run for all HTTP methods. Middleware created with `Run.ALL(...)` also runs for every method, while middleware created with a specific verb helper (e.g. `Run.POST(...)`) is skipped for other methods.

<details>
  <summary>More Info</summary>

- Expects a `default` export that can be one of the following
  - Handler function (see below) — created with `Run.ALL` or a `Run` verb helper
  - Array of handler functions - will be composed by calling them in order
  - Promise that resolves to a handler function or array of handler functions
  - Options-only, e.g. `Run.ALL({ search: ... })`, to attach [validation](#validation-and-data-loading) for every route below without adding behavior
- Handler functions are synchronous or asynchronous functions that
  - Receives a `context` and `next` argument,
    - The `context` argument contains the WHATWG request object, path parameters, URL, and route metadata.
    - The `next` argument will call the page for `GET` requests where applicable or return a `204` response.
  - Return a WHATWG response, throw a WHATWG response, or return undefined. If the function returns undefined the `next` argument will be automatically called and used as the response.

    ```ts
    export default async function (context, next) {
      const requestName = `${context.request.method} ${context.url.href}`;
      let success = true;
      console.log(`${requestName} request started`);
      try {
        return await next(); // Wait for subsequent middleware, handler, and page
      } catch (err) {
        success = false;
        throw err;
      } finally {
        console.log(
          `${requestName} completed ${success ? "successfully" : "with errors"}`,
        );
      }
    }
    ```

</details>

#### `+meta.*`

These files represent static metadata to attach to the route. This metadata will be automatically provided on the route `context` when invoking a route. When the file is a non-JSON file, the default export will be used.

Meta data supports verb-specific overrides when it is an object (eg. a JSON file or `export default { ... }`). Top-level keys that match one of `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS` or `QUERY` will be merged in shallowly to the base object and override any existing values for routes of the method. These keys will also be excluded from the base object and ignored if not an object. For example given a `+meta.json` file:

```json
{
  "name": "Default Name",
  "POST": {
    "name": "Post Name",
    "postOnlyData": "foo"
  },
  "GET": {
    "name": "Get Name"
  },
  "PUT": "Ignored"
}
```

when making a POST request the value of `context.meta` will be

```js
{
  name: "Post Name",
  portOnlyData: "foo"
}
```

and the value for a GET request will be

```js
{
  name: "Get Name";
}
```

all other methods, including PUT, will be the base object

```js
{
  name: "Default Name";
}
```

### Special Files

In addition to the files above which can be defined in any directory under the [routes directory](#routes-directory), some special files can only be defined at its top level. <!-- TODO: do we want to keep this restriction? Having nested 404s would be handy for disambiguating things like “there’s no user with that name” or “that promotion wasn’t found, it may have expired” -->

These special pages are subject to a root layout file (`pages/+layout.marko` in the default configuration).

#### `+404.marko`

This special page responds to any request where:

- The `Accept` request header includes `text/html`
- _And_ no other handler or page rendered the request

Responses with this page will have a `404` status code.

#### `+500.marko`

This special page responds to any request where:

- The `Accept` request header includes `text/html`
- _And_ an uncaught error occurs while serving the request

Responses with this page will have a `500` status code.

### Execution Order

Given the following routes directory structure

<pre>
routes/
  about/
    +handler.js
    +layout.marko
    +middleware.js
    +page.marko
  +layout.marko
  +middleware.js
  +page.marko
</pre>

When the path `/about` is requested, the routable files execute in the following order:

1. Middlewares from root-most to leaf-most
2. Handler
3. Layouts from root-most to leaf-most
4. Page

```mermaid
sequenceDiagram
    participant MW1 as routes/+middleware.js
    participant MW2 as routes/about/+middleware.js
    participant H as routes/about/+handler.js
    participant L1 as routes/+layout.marko
    participant L2 as routes/about/+layout.marko
    participant P as routes/about/+page.marko
    Note over L1,P: Combined at build-time as a single component
    MW1->>MW2: next()
    MW2->>H: next()
    H->>L1: next()
    L1->L2: ${input.renderBody}
    L2->P: ${input.renderBody}
    L1-->>H: Stream Response
    H-->>MW2: Response
    MW2-->>MW1: Response
```

### Path Structure

Within the [routes directory](#routes-directory), the directory structure determines the path from which the route is served. There are four types of directory names: **static**, **pathless**, **dynamic**, and **catch-all**.

1. **Static directories** - The most common type, and the default behavior. Each static directory contributes its name as a segment in the route's served path, like a traditional fileserver. Unless a directory name matches the requirements for one of the below types, it is seen as a static directory.

   Examples:

   ```
   /foo
   /users
   /projects
   ```

2. **Pathless directories** - These directories do **not** contribute their name to the route's served path. Directory names that start with an underscore (`_`) will be ignored when parsing the route.

   Examples:

   ```
   /_users
   /_public
   ```

3. **Dynamic directories** - These directories introduce a dynamic parameter to the route's served path and will match any value at that segment. Any directory name that starts with a single dollar sign (`$`) will be a dynamic directory, and the remaining directory name will be the parameter at runtime. If the directory name is exactly `$`, the parameter will not be captured but it will be matched.

   Examples:

   ```
   /$id
   /$name
   /$
   ```

4. **Catch-all directories** - These directories are similar to dynamic directories and introduce a dynamic parameter, but instead of matching a single path segment, they match to the end of the path. Any directory that starts with two dollar signs (`$$`) will be a catch-all directory, and the remaining directory name will be the parameter at runtime. In the case of a directory named `$$`, the parameter name will not be captured but it will match. Catch-all directories can be used to make `404` Not Found routes at any level, including the root.

   Because catch-all directories match any path segment and consume the rest of the path, you cannot nest route files in them and no further directories will be traversed.

   Examples:

   ```
   /$$all
   /$$rest
   /$$
   ```

### Flat Routes

Flat routes let you define paths without needing additional folders. Instead the folder structure can be defined either in the file or folder name. This allows you to decouple your routes from your folder structure or co-locate them as needed. To define a flat route, use periods (`.`) to delineate each path segment. This behaves exactly like creating a new folder and each segment will be parsed using the rules described above for static, dynamic and pathless routes.

Flat routes syntax can be used for both directories and routable files (eg. pages, handlers, middleware, etc.). For these files, anything preceding the plus (`+`) will be treated as the flat route.

For example to define a page at `/projects/$projectId/members` with a root layout and a project layout:

Without flat routes you would have a file structure like:

```
routes/
  projects/
    $projectId/
      members/
        +page.marko
      +layout.marko
  +layout.marko
```

With flat routes move the path defined by the folders into the files and separate with a period

```
routes/
  +layout.marko
  projects+layout.marko
  projects.$projectId.members+page.marko
```

Additionally, you can continue to organize files under folders to decrease duplication and use flat route syntax in the folder name

```
routes/
  projects.$projectId/
    +layout.marko
    members+page.marko
  +layout.marko
```

Finally, flat routes and routes defined with directories are all treated equally and merged together. For example this page will have layout

```
routes/
  projects/
    $projectId/
      +layout.marko
  projects.$projectId+page.marko
```

### Multiple Paths, Groups and Optional Segments

Along with describing multiple segments, flat route syntax supports defining routes that match more than one path and segments that are optional. To describe a route that matches multiple paths, use a comma (`,`) and define each route.

For example the following page matches `/projects/$projectId/members` and `/projects/$projectId/people`

```
routes/
  projects.$projectId.members,projects.$projectId.people+page.marko
```

This file name is a bit long so you might do something like this

```
routes/
  projects.$projectId
    members,people+page.marko
```

We can simplify this by introducing another concept: **grouping**. Groups allows you to define segments within a flat route that match multiple sub-paths by surrounding them with parentheses (`(` and `)`). For the example, this means you can do the following:

```
routes/
  projects.$projectId.(members,people)+page.marko
```

This is a simple example of grouping but you can nest groups and make them as complicated as you want.

The last concept is **optionality**. By introducing an empty segment or pathless segment along with another value you can make that segment optional. For example, If we want a page that matches `/projects` and `/projects/home`, you can create a flat route that optionally matches `home`

```
routes/
  projects.(home,)+page.marko
```

or

```
routes/
  projects.(home,_pathless)+page.marko
```

While both of these create a route which matches the paths, they have slightly different semantics. Using a pathless segment is the same as creating a pathless folder which allows you to isolate middleware and layouts. Using an empty segment is the same as defining a file at the current location.

### Escaping Control Characters

To include a control character (`.,+()$_`) as a literal in a route path, it can be surrounded with graves (`` ` ``). For example to create a route to `/sitemap.xml`

```
routes/
  `sitemap.xml`/
    +handler.ts
```

or

```
routes/
  sitemap`.`xml
    +handler.ts
```

or

```
routes/
  sitemap`.`xml+handler.ts
```

<!-- ### Match Ranking

*TODO: Write some things* -->

## Validation and Data Loading

Route handler and middleware are written using the verb helpers defined on the global `Run` namespace which allows for typed request bodies, and typed data loading.

### Defining Handlers

Each verb helper (`Run.GET`, `Run.HEAD`, `Run.POST`, `Run.PUT`, `Run.DELETE`, `Run.PATCH`, `Run.OPTIONS`, `Run.QUERY`, and `Run.ALL`) accepts:

```ts
Run.POST(handler); // a handler function
Run.POST([mw, handler]); // an array of handlers, composed in order
Run.POST(options, handler); // validation options plus a handler (or array)
Run.POST(options); // options only — validates and passes through
```

In a `+handler` file, export the result under the matching verb name; in a `+middleware` file, use the default export. Handlers created for a specific verb only run for requests with that method.

### Validating Params and Search

The `params` and `search` options validate — and can transform — the route's path parameters and query string. A validator is either a function or a [Standard Schema](https://github.com/standard-schema/standard-schema) (Zod, Valibot, ArkType, etc.):

```ts
// +middleware.ts — applies to every route below it
export default Run.ALL({
  search(value) {
    return { ...value, page: Number(value.page) || 0 };
  },
});
```

```ts
// $id/+handler.ts
export const GET = Run.GET(
  {
    params(value) {
      return { id: Number(value.id) };
    },
  },
  (context) => {
    context.params.id; // number
    context.search.page; // number
  },
);
```

`context.params` and `context.search` are computed lazily from the validators. Function validators replace the value with whatever they return. Standard Schema validators produce a `[value, issues]` tuple, where `issues` is `undefined` when validation succeeds. Schema validation must be synchronous.

Options declared in middleware and handlers along a route are merged, so shared validation can live in a `+middleware` file. A key explicitly set to `undefined` overrides the inherited value; omitting the key leaves it in place.

### Request Bodies

`POST`, `PUT`, and `PATCH` handlers declare how request bodies are read with the `json` and `form` options. When either is configured, `context.body` is a promise for the parsed (and validated) body; otherwise `context.body` is `undefined`.

```ts
import * as v from "valibot";

export const POST = Run.POST(
  {
    form: v.object({
      name: v.string(),
      age: v.pipe(v.string(), v.toNumber()),
    }),
  },
  async (context) => {
    const [data, issues] = await context.body;
    if (issues) {
      return Response.json({ issues }, { status: 400 });
    }
    return Response.json(data);
  },
);
```

- `json` handles `application/json` requests. It can be a validator, or an options object `{ validator?, maxBytes? }`.
- `form` handles `application/x-www-form-urlencoded` and `multipart/form-data` requests. It can be a validator, or an options object `{ validator?, maxBytes?, maxParts?, maxFiles?, maxFileBytes?, onFile? }`. Repeated fields become arrays, and `onFile(context, file)` is called for each uploaded file in multipart requests.
- Function validators resolve `context.body` to their return value and reject by throwing (throw a `Response` to control the reply); Standard Schema validators resolve it to a `[value, issues]` tuple. `context.body` is only defined once the route's merged options include a validator — an options object with just limits (e.g. `{ maxBytes }` in middleware) does not read the body on its own. Pass `(value) => value` to accept the raw parsed body.
- Requests exceeding the configured size limits are rejected with a `413` response; malformed bodies (invalid JSON, invalid encoding, unparsable multipart) are rejected with a `400`.
- Requests whose `Content-Type` matches no configured body option are rejected with a `415`. An option without a validator counts as unconfigured — it only contributes limits.

### Loading Data

Handlers and middleware pass data to everything downstream — including pages and layouts — by calling `next` with an object:

```ts
// +handler.ts
export const GET = Run.GET((context, next) => {
  return next({ user: { name: "Marko" } });
});
```

```marko
// +page.marko
<h1>Hello ${$global.data.user.name}</h1>
```

Data from each middleware and handler in the chain is merged into `context.data` (`$global.data` in templates) with full type inference. A handler that always returns its own `Response` never renders the page, so its verb is excluded from the template's typed context.

When a route has both a page and a `POST` handler, the handler calling `next()` renders the page — so form submissions can respond with HTML directly.

## Typed URLs

`Run.href` builds URLs for your app's routes with type checking of the path, params, search, and hash:

```marko
<a href=Run.href("/projects/$projectId/members", {
  params: { projectId: 42 },
  search: { sort: "name" },
  hash: "top",
})>Members</a>
```

The path is typed against your application's routes, `params` is required exactly when the path has dynamic segments (catch-all `$$` params also accept arrays), and all values are URI-encoded. A param that is empty, `.` or `..` (or a catch-all item that is) throws, because it would change which path the URL points to; only the last param, when it ends the path, may be empty (`""`, `[]` or `[""]`). In client builds, the Vite plugin rewrites statically analyzable `Run.href(...)` calls at compile time, so most calls cost nothing at runtime.

A `search` value that is `undefined` is omitted, and an array repeats the key (`{ tag: ["a", "b"] }` becomes `?tag=a&tag=b`), which is how `context.search` reads repeated keys back. An empty array is omitted.

## Vite Plugin

This package’s Vite plugin discovers your route files, generates the routing code, and registers the `@marko/vite` plugin to compile your `.marko` files.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import marko from "@marko/run/vite"; // Import the Vite plugin

export default defineConfig({
  plugins: [marko()], // Register the Vite plugin
});
```

`marko-run build` builds the server into `dist` and the browser code into `dist/public`, together and with no extra config, even with your own server entry. To change a build option for only one of them, set it under `environments.ssr.build` or `environments.client.build`. One config covers both, so `isSsrBuild` is always `false` in a config function and the top-level `build.ssr` isn't set. A plugin can check `this.environment.name === "ssr"` instead.

To use other folders, set `environments.ssr.build.outDir` or `environments.client.build.outDir`. The server folder can't be inside the client folder. The Netlify, static and Vercel adapters publish the whole client folder, so they also refuse one folder for both. If you had that, give the client a folder of its own inside the server's, like `dist/public` in `dist`. On Netlify, update `netlify.toml` to match, as Run doesn't read it: `publish` is the client folder, and `functions` or `edge_functions` the server folder.

Storybook can reuse this Vite config. Run passes your Marko options to `@marko/vite` and skips routing and deployment adapters for the preview.

### Adapters

Adapters provide the means to change the development, build, and preview process to fit different deployment platforms and runtimes while allowing authors to write idiomatic code.

Specify your adapter in the Vite config when registering the `@marko/run` plugin

```ts
// vite.config.ts
import { defineConfig } from "vite";
import marko from "@marko/run/vite";
import netlify from "@marko/run-adapter-netlify"; // Import the adapter

export default defineConfig({
  plugins: [
    marko({
      adapter: netlify({ edge: true }), // Configure and apply the adapter
    }),
  ],
});
```

#### Available Adapters

- [@marko/run-adapter-node](https://github.com/marko-js/run/blob/main/packages/adapters/node/README.md)
- [@marko/run-adapter-netlify](https://github.com/marko-js/run/blob/main/packages/adapters/netlify/README.md)
- [@marko/run-adapter-static](https://github.com/marko-js/run/blob/main/packages/adapters/static/README.md)

## Runtime

Generally, when using an adapter, this runtime will be abstracted away.

<!-- TODO: Add examples -->
<!-- TODO: Split fetch and match + invoke in two sections and explain why you might use one or the other  -->

```ts
import * as Run from "@marko/run/router";
```

### Context

Context is passed to `middleware` and `handler` functions as the first parameter and is available in Marko templates as `$global`. The context object contains information about the current request with the following properties

- `route` - A string identifying the current route
- `request` - Current WHATWG Request instance
- `signal` - The request's `AbortSignal`, which aborts when the client disconnects. A Marko 6 page render stops when it aborts.
- `url` - WHATWG URL instance of the current request
- `method` - HTTP method of the current request
- `params` - The route's path parameters, transformed by any [`params` validators](#validating-params-and-search)
- `search` - The request's query string values, transformed by any [`search` validators](#validating-params-and-search)
- `body` - Promise for the parsed request body when the route configures a [`json` or `form` option](#request-bodies), otherwise `undefined`.
- `data` - Data passed from upstream middleware and handlers via [`next(data)`](#loading-data)
- `meta` - Meta data loaded from the current route's `+meta` file
- `platform` - Additional data provided by the adapter
- `parent` - When `context.fetch` is called the current context will become the parent of the new context created for the fetch request, otherwise this field will be undefined.

- `fetch`

```
fetch(resource: string | URL | Request, init?: RequestInit): Promise<Response>;
```

Creates a response by making a new request to the router. This method has the same signature as native `fetch`.

- `render`

```
render<T>(template: Marko.Template<T>, input: T, init?: ResponseInit): Response;
```

Creates a response that streams the given Marko template and sets the `Content-Type` header to `text/html`.

- `redirect`

```
redirect(to: string | URL, status?: number): Response;
```

Creates a redirect response that will resolve relative paths.

- `back`

```
back(fallback?: string | URL, status?: number): Response;
```

Creates a redirect response to the current request referer when it has the same origin, or to an optional fallback otherwise.

### Embedding

When you need more control than an adapter gives you, use the functions below in your own [server entry](#cli). In a Node server such as Express, check first whether the [Node adapter's middleware](https://github.com/marko-js/run/blob/main/packages/adapters/node/README.md#middleware) is enough: it serves your routes and converts the requests and responses for you.

In dev, a Node server must register `matchMiddleware()` from that adapter ahead of any code that calls these functions. It loads the router, and without it they throw. Builds need nothing extra, and neither do platforms that call an exported request handler, such as Netlify Functions.

### `Run.fetch`

```ts
async function fetch<T>(request: Request, platform: T) => Promise<Response | void>;
```

This asynchronous function takes a [WHATWG `Request` object](https://fetch.spec.whatwg.org/#request-class) and an object containing any platform-specific data you may want access to, and returns any of

- a [WHATWG `Response` object](https://fetch.spec.whatwg.org/#response-class) (generated from executing any matched route files)
- `undefined` (if the request was not explicitly handled)
- a `404` status code response (if no route matches the requested path)
- a `500` status code response (if an error occurs)

Express example:

```ts
import express from "express";
import * as Run from "@marko/run/router";

express()
  .use(async (req, res, next) => {
    const request = ...; // code to create a WHATWG Request from `req`

    const response = await Run.fetch(request, {
      req,
      res
    });

    if (response) {
      // ...code to apply a response to `res`
    } else {
      next();
    }
  })
  .listen(process.env.PORT);
```

Platforms such as Netlify Functions instead call an exported request handler, which can return the response directly:

```ts
import * as Run from "@marko/run/router";

export default async (request, context) => {
  const response = await Run.fetch(request, context);
  return response ?? new Response("Not Found", { status: 404 });
};
```

### Other APIs

In some cases, you might want more control over when route matching and invocation (creating a response) occur. For instance, you may have middleware in your server which needs to know if there is a matched route. The runtime provides these additional methods:

### `Run.match`

```ts
interface Route {
  params: Record<string, string>;
  meta: unknown;
}

function match(method: string, pathname: string) => Route | null;
```

This synchronous function takes an HTTP method and path name and returns an object representing the best match, or `null` if no match is found.

- `params` - a `{ key: value }` collection of any path parameters for the route
- `meta` - metadata for the route

### `Run.invoke`

```ts
async function invoke(route: Route, request: Request, platform: any) => Promise<Response | void>;
```

This asynchronous function takes a route object returned by [Run.match](#Run.match) the request and platform data and returns a response in the same way the [Run.fetch](#Run.fetch) does.

Express example:

```ts
import express from "express";
import * as Run from "@marko/run/router";

express()
  .use((req, res, next) => {
    const matchedRoute = Run.match(req.method, req.path);
    if (matchedRoute) {
      req.match = matchedRoute;
    }
    next();
  })

  // ...other middleware

  .use(async (req, res, next) => {
    // Check if a route was previously matched
    if (!req.match) {
      next();
      return;
    }

    const request = ...; // code to create a WHATWG Request from `req`
    const response = await Run.invoke(req.match, request, {
      req,
      res
    });

    if (response) {
      // ...code to apply a response to `res`
    } else {
      next();
    }
  })
  .listen(process.env.PORT);
```

## TypeScript

### The `Run` Global Namespace

`@marko/run` provides a global namespace `Run`, available in route files without any imports. At runtime it exposes the [verb helpers](#defining-handlers) (`Run.GET`, `Run.POST`, ..., `Run.ALL`) and [`Run.href`](#typed-urls). In TypeScript it also provides:

**`Run.Context`** - Type of the request context object in a handler and `$global` in your Marko files. This type can be extended using TypeScript's module and interface merging by declaring a `Context` interface on the `@marko/run` module within your application code

```ts
declare module "@marko/run" {
  interface Context {
    customProperty: MyCustomThing; // will be globally defined on Run.Context
  }
}
```

The platform object provided by the adapter in use can be typed the same way by declaring a `Platform` interface:

```ts
declare module "@marko/run" {
  interface Platform {
    customProperty: MyCustomThing; // will be available on `context.platform`
  }
}
```

> **Note** The previous `MarkoRun` global namespace and its types (`MarkoRun.Handler`, `MarkoRun.Context`, etc.) are deprecated — new code should use `Run`.

### Generated Types

If a [TSConfig](https://www.typescriptlang.org/tsconfig) file is discovered in the project root, the Vite plugin will automatically generate a .d.ts file which provides more specific types for each of your middleware, handlers, layouts, and pages. This file will be generated at `.marko-run/routes.d.ts` whenever the project is built - including dev.

TypeScript skips dot-directories when expanding a pattern like `src/**/*`, so list `.marko-run/*` in your tsconfig [`include`](https://www.typescriptlang.org/tsconfig#include) on its own. A `tsconfig.json` to start from:

```json
{
  "include": ["src/**/*", ".marko-run/*"],
  "compilerOptions": {
    "strict": true,
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["DOM", "DOM.Iterable", "ESNext"],
    "skipLibCheck": true,
    "noEmit": true
  }
}
```

`"moduleResolution": "bundler"` reads the package `exports` that `@marko/run` publishes its types through, and also resolves the `+meta.json` files the generated types import. Use the [Marko VSCode plugin](https://marketplace.visualstudio.com/items?itemName=Marko-JS.marko-vscode) to check `.marko` files in your editor, and [`@marko/type-check`](https://github.com/marko-js/language-server/tree/main/packages/type-check) (`mtc`) to check them from the command line.

With the generated types, the `Run` namespace is narrowed per routable file:

**`Run.Context`**

- Has the exact path params, meta, validated `search` and `body`, and upstream `data` types for the routes the file serves
- In middleware and layouts which are used in many routes, this type will be a union of all possible routes that the file will see
- When an adapter is used, it can provide types for the platform

**`Run` verb helpers**

- Validation options and handler return types are fully inferred, so `context.params`, `context.search`, `context.body`, and the data passed to `next(...)` flow through to downstream handlers, pages, and layouts

**`Run.href`**

- The path and its params are typed against every route your app serves

## Beta Roadmap

- Error handling
- Error component
- Redirect component

## What about @marko/serve?

Once stable @marko/run will replace @marko/serve and improves upon that project in several critical ways.

1. Special "route files" (e.g. `+page.marko`) improve the developer ergonomics quite substantially. While they may cause a double take initially, making these explicit allows colocating additional components, tests, stories, config, utilities, and whatever else you need alongside the page components. With `@marko/serve` it was far too easy to "accidentally" serve some of your test fixtures :see-no-evil:.
2. @marko/serve was built around Webpack. Since Webpack doesn't have great support for SSR, a lot of this work was up to us. This was not only a maintenance burden but also lead to some rough edges such as no HMR support (just full page reloading in dev). By switching to Vite with its first-class SSR support, things all come together much more smoothly. <!-- TODO: And we're in good company (LINK TO OTHER META FRAMEWORKS ON VITE)! -->
3. @marko/serve was primarily designed with a node target in mind. @marko/run instead supports an "adapter" model, where you can author in web standard APIs and build your application to run in Node, Deno, Netlify, Cloudflare, and even a static site.
4. The programmatic API of `@marko/serve` left some to be desired which made it difficult to integrate into existing development servers and projects. Because of this, public-facing applications at eBay (the largest consumer of Marko) were not able to bring in `@marko/serve`. With `@marko/run` we've worked from the ground up to ensure a flexible enough programmatic API to allow embedding in existing complex applications. Because of this, we're confident that `@marko/run` will see much more use than `@marko/serve` and more investment from us!
5. Built-in layout management. Strictly speaking, Marko does not need the concept of `+layout.marko` "route file". If you've used Marko before you know it's very easy to treat layouts as normal components. But by bringing these layouts into the router we're able to reduce the amount of JavaScript naively sent to the browser, reduce the amount of boilerplate, and prime ourselves for some plans we have for after Marko 6 is out :eyes:.

There's more of course, but we're committed to making `@marko/run` the _best way_ to build a Marko application.
