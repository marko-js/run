import assert from "assert";
import { build } from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import url from "url";

import type { RuntimeModule } from "../runtime/types";
import { createDirectory } from "../vite/__tests__/utils/fakeFS";
import {
  patchPages,
  renderMiddleware,
  renderRouteEntry,
  renderRouter,
} from "../vite/codegen";
import { patchAppFilename } from "../vite/constants";
import { buildRoutes } from "../vite/routes/builder";
import { createTestWalker } from "../vite/routes/walk";
import type { HttpVerb } from "../vite/types";
import { getRouteVirtualFileName } from "../vite/utils/route";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

// A patch build's generated router, as a server runs it: each route's handler
// is below, and marko's side answers as build `b` does.
const routesTxt = `
+page.marko
/about
  +page.marko
/search
  +page.marko
/blog
  +page.marko
  /$slug
    +page.marko
/\`sw.js\`
  +handler.ts { "verbs": ["get"] }
/logout
  +handler.ts { "verbs": ["post"] }
/away
  +handler.ts { "verbs": ["get"] }
/echo
  +page.marko
  +handler.ts { "verbs": ["get"] }
/signout
  +handler.ts { "verbs": ["get"] }
/files
  /$name
    +handler.ts { "verbs": ["get"] }
/ping
  +handler.ts { "verbs": ["get"] }
/cached
  +page.marko
  +middleware.ts
/rewrap
  +page.marko
  +middleware.ts
`;
const handlers: Record<string, string> = {
  "sw.js": `export const GET = () => new Response("self.sw = 1");`,
  logout: `export const POST = async (context) => context.redirect("/?" + (await context.request.text()), 303);`,
  away: `export const GET = (context) => { const response = context.redirect("https://sso.example/"); response.headers.set("cache-control", "public, max-age=60"); return response; };`,
  echo: `export const GET = (context) => new Response(context.request.url + " " + context.url.href);`,
  // Each counts its runs on the global the test reads.
  signout: `export const GET = (context) => { globalThis.runs.signout++; const response = context.redirect("/", 303); response.headers.append("set-cookie", "session=; Max-Age=0; Path=/"); return response; };`,
  $name: `export const GET = () => { globalThis.runs.download++; return new Response("report", { headers: { "content-type": "text/plain", "content-disposition": "attachment" } }); };`,
  ping: `export const GET = () => new Response(null, { status: 204 });`,
};
// Middleware that caches its pages, replacing the page's own `vary`.
const middleware: Record<string, string> = {
  cached: `export default async (context, next) => { const response = await next(); response.headers.set("cache-control", "public, max-age=60"); response.headers.set("vary", "accept-language"); return response; };`,
  // Wraps the page in a new response, the usual way to get mutable headers.
  rewrap: `export default async (context, next) => { const response = await next(); return new Response(response.body, response); };`,
};
// The app's patch names the URL it rendered and the header it read.
const app = `
const body = (text) => ({ async *[Symbol.asyncIterator]() { yield text; } });
const at = ({ url }) => url.pathname + url.search;
export default {
  render: (input) => body("<doc " + at(input.$global) + ">"),
  patch: (input, headers) =>
    body("b\\n" + JSON.stringify([at(input.$global), headers.get("x-marko-patch")]) + "\\n"),
};
`;
const markoPatch = `
export const PatchRequestKind = { Patch: "patch", Stale: "stale" };
export function patchRequestKind(headers) {
  const dest = headers.get("sec-fetch-dest");
  if (dest && dest !== "empty") return undefined;
  const value = headers.get("x-marko-patch");
  return value == null || value.startsWith("b;") ? "patch" : "stale";
}
export function patchResponseHeaders(kind, headers, response = new Headers()) {
  if (kind === "stale") return { "cache-control": "no-store" };
  const added = {
    "content-type": "text/javascript",
    "cross-origin-resource-policy": "same-origin",
  };
  if (!response.get("cache-control")) {
    added["cache-control"] = "private, no-store";
  } else if (headers.get("x-marko-patch")?.slice(2)) {
    const vary = response.get("vary");
    if (!vary) added.vary = "x-marko-patch";
    else if (!/x-marko-patch/i.test(vary)) added.vary = vary + ", x-marko-patch";
  }
  return added;
}
`;

describe("patch requests", () => {
  let router: RuntimeModule;
  let dir: string;

  before(async () => {
    const rootDir = path.join(__dirname, "fixtures/patch-requests");
    const routesDir = path.join(rootDir, "src/routes");
    const verbs = new Map<string, HttpVerb[]>();
    const routes = await buildRoutes(
      {
        walker: createTestWalker(
          createDirectory(routesTxt, routesDir, (file, data) =>
            verbs.set(file, JSON.parse(data).verbs),
          ),
        ),
      },
      path.join(rootDir, "dist/.marko-run"),
    );
    for (const route of routes.list) {
      if (route.handler)
        route.handler.verbs = verbs.get(route.handler.filePath);
    }
    const patches = {
      filePath: path.join(rootDir, "dist/.marko-run", patchAppFilename),
      pages: patchPages(routes),
      base: "/",
    };
    const entries = new Map(
      routes.list.map((route) => [
        `virtual:marko-run/${getRouteVirtualFileName(route)}`,
        renderRouteEntry(route, rootDir, patches),
      ]),
    );
    entries.set(
      "virtual:marko-run/__marko-run__middleware.js",
      renderMiddleware(routes.middleware, rootDir),
    );
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-requests-"));
    const outfile = path.join(dir, "router.mjs");
    await build({
      stdin: {
        contents: renderRouter(routes, rootDir, undefined, undefined, patches),
        resolveDir: rootDir,
        loader: "js",
      },
      outfile,
      bundle: true,
      format: "esm",
      platform: "node",
      logLevel: "silent",
      define: { "import.meta.env.DEV": "false" },
      plugins: [
        {
          name: "patch-requests",
          setup(build) {
            build.onResolve(
              { filter: /^virtual:marko-run\// },
              ({ path: id }) =>
                id.endsWith("/runtime/internal")
                  ? { path: path.join(__dirname, "../runtime/internal.ts") }
                  : { path: id, namespace: "code" },
            );
            build.onResolve({ filter: /^@marko\/vite\/patch$/ }, () => ({
              path: "marko-patch",
              namespace: "code",
            }));
            build.onResolve({ filter: /__marko-run__app\.marko$/ }, () => ({
              path: "app",
              namespace: "code",
            }));
            build.onResolve(
              { filter: /\+(handler|middleware)\.ts$/ },
              ({ path: file }) => ({
                path: path.basename(path.dirname(file)).replace(/`/g, ""),
                namespace: file.endsWith("+middleware.ts")
                  ? "middleware"
                  : "handler",
              }),
            );
            build.onLoad(
              { filter: /.*/, namespace: "code" },
              ({ path: id }) => ({
                contents:
                  id === "app"
                    ? app
                    : id === "marko-patch"
                      ? markoPatch
                      : entries.get(id),
                resolveDir: rootDir,
                loader: "js",
              }),
            );
            build.onLoad(
              { filter: /.*/, namespace: "handler" },
              ({ path: name }) => ({
                contents: handlers[name],
                loader: "js",
              }),
            );
            build.onLoad(
              { filter: /.*/, namespace: "middleware" },
              ({ path: name }) => ({
                contents: middleware[name],
                loader: "js",
              }),
            );
          },
        },
      ],
    });
    router = await import(url.pathToFileURL(outfile).href);
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const send = (href: string, init?: RequestInit) =>
    router.fetch(
      new Request(new URL(href, "http://test"), init),
      {},
    ) as Promise<Response>;
  // A patch request as the router sends it, holding no shells.
  const sendPatch = (href: string, init?: RequestInit) =>
    send(href, {
      ...init,
      headers: { "x-marko-patch": "b;", ...(init?.headers as object) },
    });

  it("answers a page's path with a final `!` with its patch, at the page's own URL", async () => {
    for (const [patchUrl, page] of [
      ["/!", "/"],
      ["/about!", "/about"],
      ["/search!?q=x", "/search?q=x"],
      ["/blog!", "/blog"],
    ]) {
      const response = await sendPatch(patchUrl);
      assert.equal(response.status, 200, patchUrl);
      assert.equal(
        response.headers.get("content-type"),
        "text/javascript;charset=UTF-8",
      );
      assert.equal(
        response.headers.get("cross-origin-resource-policy"),
        "same-origin",
      );
      assert.equal(
        await response.text(),
        `b\n${JSON.stringify([page, "b;"])}\n`,
      );
    }
  });

  it("redirects a patch path as its page's trailing slash, in-band to the page", async () => {
    const response = await sendPatch("/blog/!");
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("location"), "http://test/blog");
  });

  it("leaves a document its own URL", async () => {
    const response = await send("/about", { headers: { accept: "text/html" } });
    assert.equal(await response.text(), "<doc /about>");
    assert.equal(response.headers.get("vary"), null);
  });

  it("keeps a patch out of every cache where its route names no caching", async () => {
    for (const header of ["b;", "b;CxU"]) {
      const response = await send("/about!", {
        headers: { "x-marko-patch": header },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("vary"), null);
      assert.equal(response.headers.get("x-marko-run"), null);
      assert.equal(
        await response.text(),
        `b\n${JSON.stringify(["/about", header])}\n`,
      );
    }
  });

  // Middleware replaces the page's `vary`; the token's is added after it.
  it("caches a patch as its route caches its page, varying on the header once it holds shells", async () => {
    for (const [header, vary] of [
      ["b;", "accept-language"],
      ["b;CxU", "accept-language, x-marko-patch"],
    ] as const) {
      const response = await send("/cached!", {
        headers: { "x-marko-patch": header },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60");
      assert.equal(response.headers.get("vary"), vary);
    }
  });

  it("types a patch as a patch through middleware that wraps it in a new response", async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await sendPatch("/rewrap!", { method });
      assert.equal(response.status, 200, method);
      assert.equal(
        response.headers.get("content-type"),
        "text/javascript;charset=UTF-8",
        method,
      );
    }
  });

  it("refuses another build's patch request uncached, running nothing", async () => {
    const response = await send("/about!", {
      headers: { "x-marko-patch": "a;CxU" },
    });
    assert.equal(response.status, 412);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("vary"), null);
    assert.equal(await response.text(), "");
  });

  it("serves a route at a `.js` path as any other", async () => {
    const response = await send("/sw.js");
    assert.equal(await response.text(), "self.sw = 1");
  });

  it("hands a patch request's handlers the page's URL, their answer keeping its type", async () => {
    const response = await sendPatch("/echo!?x=1");
    assert.equal(
      response.headers.get("content-type"),
      "text/plain;charset=UTF-8",
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(
      await response.text(),
      "http://test/echo?x=1 http://test/echo?x=1",
    );
  });

  it("answers a POST's redirect in-band, within the origin or elsewhere", async () => {
    const logout = await sendPatch("/logout!", {
      method: "POST",
      body: "from=a",
    });
    assert.equal(logout.status, 202);
    assert.equal(logout.headers.get("location"), "http://test/?from=a");
    assert.equal(logout.headers.get("cache-control"), "no-store");
    // Its route caches it, and the request holds shells.
    for (const header of ["b;", "b;CxU"]) {
      const away = await send("/away!", {
        headers: { "x-marko-patch": header },
      });
      assert.equal(away.status, 202);
      assert.equal(away.headers.get("location"), "https://sso.example/");
      assert.equal(away.headers.get("cache-control"), "no-store");
      assert.equal(away.headers.get("vary"), null);
      assert.equal(
        away.headers.get("cross-origin-resource-policy"),
        "same-origin",
      );
    }
  });

  describe("to a route with no page", () => {
    beforeEach(() => {
      (globalThis as any).runs = { signout: 0, download: 0 };
    });

    it("answers a GET sign-out's redirect in-band, running it once and keeping its cookie", async () => {
      const response = await sendPatch("/signout!");
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("location"), "http://test/");
      assert.match(response.headers.get("set-cookie")!, /^session=;/);
      assert.equal((globalThis as any).runs.signout, 1);
    });

    // The router's `apply` refuses it, not being script, and loads the URL natively,
    // which runs the handler again.
    it("answers a download with the handler's own answer, so its handler runs twice", async () => {
      const response = await sendPatch("/files/report.txt!");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/plain");
      assert.equal(response.headers.get("content-disposition"), "attachment");
      assert.equal(await response.text(), "report");
      const download = await send("/files/report.txt", {
        headers: { "sec-fetch-dest": "document" },
      });
      assert.equal(download.headers.get("content-disposition"), "attachment");
      assert.equal((globalThis as any).runs.download, 2);
    });

    it("passes a 204 through as it is", async () => {
      const response = await sendPatch("/ping!");
      assert.equal(response.status, 204);
      assert.equal(response.headers.get("x-marko-run"), null);
    });
  });

  it("matches a patch path to its page's route, as adapters match", () => {
    assert.equal(router.match("GET", "/about!")?.path, "/about");
    assert.equal(router.match("GET", "/!")?.path, "/");
    assert.equal(router.match("GET", "/sw.js")?.path, "/sw.js");
    assert.equal(router.match("GET", "/about")?.path, "/about");
  });

  // No route segment ends in `!`, so a patch path whose page would end in one matches none.
  it("matches no route at a patch path whose page ends in `!`", async () => {
    assert.equal(router.match("GET", "/about!!"), null);
    assert.equal((await send("/about!!")).status, 404);
  });

  // A browser's own load or embed of a `!` URL (a reload, a `<script src>`) marks its destination.
  it("answers a `!` URL a browser loads or embeds itself as the page at that path", async () => {
    const headers = { accept: "text/html", "sec-fetch-dest": "document" };
    const page = await send("/blog/node!", { headers });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html;charset=UTF-8");
    assert.equal(await page.text(), "<doc /blog/node!>");
    // The app has no `/about!` page, and no `+404` page to render.
    const none = await send("/about!", { headers });
    assert.equal(none.status, 404);
    assert.equal(await none.text(), "");
    // Another site's `<script src>` gets no patch either.
    const script = await send("/about!", {
      headers: { "sec-fetch-dest": "script" },
    });
    assert.equal(script.status, 404);
  });

  // As a static build's crawler requests it.
  it("answers a `!` URL without the header or Fetch Metadata with the patch holding nothing", async () => {
    const response = await send("/about!");
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "text/javascript;charset=UTF-8",
    );
    assert.equal(
      await response.text(),
      `b\n${JSON.stringify(["/about", null])}\n`,
    );
  });

  it("answers the router's request for a dynamic page's value ending in `!` with that page's patch", async () => {
    const response = await sendPatch("/blog/node!!");
    assert.equal(
      await response.text(),
      `b\n${JSON.stringify(["/blog/node!", "b;"])}\n`,
    );
  });
});
