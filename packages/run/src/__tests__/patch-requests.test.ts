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
/filter
  +handler.ts { "verbs": ["get"] }
/thanks
  +handler.ts { "verbs": ["post"] }
/jobs
  +handler.ts { "verbs": ["post"] }
/contact
  +page.marko
  +handler.ts { "verbs": ["post"] }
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
  // Normalizes a GET form's fields into its page's URL.
  filter: `export const GET = (context) => context.redirect("/?" + context.url.searchParams, 302);`,
  // Answers a form with a document of its own, as a site without patches does.
  thanks: `export const POST = ({ url }) => url.search ? new Response(null, { status: +url.search.slice(1) }) : new Response("<p>thanks</p>", { headers: { "content-type": "text/html" } });`,
  // Takes a form and shows its page.
  contact: `export const POST = (context, next) => next();`,
  // Accepts a job and names where it will be, which the router follows as a redirect.
  jobs: `export const POST = () => new Response("queued", { status: 202, headers: { location: "/about" } });`,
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
  patch: (input, headers, method) =>
    body("b\\n" + JSON.stringify([at(input.$global), headers.get("x-marko-patch"), ...(method === "POST" ? [method] : [])]) + "\\n"),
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
export function patchResponseHeaders(kind, response = new Headers()) {
  if (kind === "stale") return { "cache-control": "no-store" };
  const added = {
    "content-type": "text/javascript",
    "cross-origin-resource-policy": "same-origin",
  };
  if (!response.get("cache-control")) {
    added["cache-control"] = "private, no-store";
  } else {
    const vary = response.get("vary");
    if (!vary) added.vary = "x-marko-patch";
    else if (!/x-marko-patch/i.test(vary)) added.vary = vary + ", x-marko-patch";
  }
  return added;
}
`;

describe("patch requests", () => {
  let router: RuntimeModule;
  // The same router as the dev server builds it.
  let devRouter: RuntimeModule;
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
    [router, devRouter] = await Promise.all(
      [false, true].map(async (dev) => {
        const outfile = path.join(dir, `router-${dev}.mjs`);
        await buildRouter(outfile, dev);
        return import(url.pathToFileURL(outfile).href);
      }),
    );

    function buildRouter(outfile: string, dev: boolean) {
      return build({
        stdin: {
          contents: renderRouter(
            routes,
            rootDir,
            undefined,
            undefined,
            patches,
          ),
          resolveDir: rootDir,
          loader: "js",
        },
        outfile,
        bundle: true,
        format: "esm",
        platform: "node",
        logLevel: "silent",
        define: { "import.meta.env.DEV": String(dev) },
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
    }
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

  it("varies cacheable responses on the patch header even before the page requests a shell", async () => {
    for (const header of ["b;", "b;CxU"]) {
      const response = await send("/cached!", {
        headers: { "x-marko-patch": header },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60");
      assert.equal(
        response.headers.get("vary"),
        "accept-language, x-marko-patch",
      );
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

  it("passes the method to a page rendering a POST result", async () => {
    const response = await sendPatch("/contact!", { method: "POST" });
    assert.equal(await response.text(), 'b\n["/contact","b;","POST"]\n');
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

    it("answers a GET form's redirect in-band, uncached and unvaried whatever it holds", async () => {
      for (const header of ["b;", "b;CxU"]) {
        const response = await send("/filter!?year=2010", {
          headers: { "x-marko-patch": header },
        });
        assert.equal(response.status, 202);
        assert.equal(
          response.headers.get("location"),
          "http://test/?year=2010",
        );
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("vary"), null);
        assert.equal(
          response.headers.get("cross-origin-resource-policy"),
          "same-origin",
        );
      }
    });

    it("passes a 204 through as it is", async () => {
      const response = await sendPatch("/ping!");
      assert.equal(response.status, 204);
      assert.equal(response.headers.get("x-marko-run"), null);
    });
  });

  describe("in development", () => {
    let errors: unknown[][];
    let consoleWarn: typeof console.warn;
    beforeEach(() => {
      (globalThis as any).runs = { signout: 0, download: 0 };
      errors = [];
      consoleWarn = console.warn;
      console.warn = (...args) => errors.push(args);
    });
    afterEach(() => {
      console.warn = consoleWarn;
    });

    it("names the patches contract to a route answering its patch request with neither a patch nor a redirect", async () => {
      const response = (await devRouter.fetch(
        new Request("http://test/thanks!", {
          method: "POST",
          headers: { "x-marko-patch": "b;" },
        }),
        {},
      )) as Response;
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/html");
      assert.equal(await response.text(), "<p>thanks</p>");
      assert.equal(errors.length, 1);
      assert.match(
        String(errors[0][0]),
        /POST http:\/\/test\/thanks .*the router submits the form again natively, which can run its handler twice\. A route the router patches must answer with a patch or a redirect, or its form can opt out with rel="external"\./,
      );
    });

    it("warns when an empty POST answer causes a resubmit or leaves the page unchanged", async () => {
      for (const href of ["/thanks!?201", "/thanks!?500", "/nowhere!"]) {
        await devRouter.fetch(
          new Request("http://test" + href, {
            method: "POST",
            headers: { "x-marko-patch": "b;" },
          }),
          {},
        );
      }
      assert.equal(errors.length, 3);
      assert.match(String(errors[2][0]), /nowhere.*submits the form again/);
      assert.match(String(errors[0][0]), /submits the form again/);
      assert.match(String(errors[1][0]), /500.*keeps the page/);
    });

    it("names nothing for a POST answered with a patch, a redirect, a 204 or a 205", async () => {
      for (const href of [
        "/contact!",
        "/logout!",
        "/thanks!?204",
        "/thanks!?205",
      ]) {
        await devRouter.fetch(
          new Request(new URL(href, "http://test"), {
            method: "POST",
            headers: { "x-marko-patch": "b;" },
          }),
          {},
        );
      }
      assert.deepEqual(errors, []);
    });

    it("names nothing for a handler's own 202 naming a location, which the router follows", async () => {
      await devRouter.fetch(
        new Request("http://test/jobs!", {
          method: "POST",
          headers: { "x-marko-patch": "b;" },
        }),
        {},
      );
      assert.deepEqual(errors, []);
    });

    it("names the link to write for a page whose own path ends in `!`, loaded or patched", async () => {
      const load = { "sec-fetch-dest": "document" };
      const patch = { "x-marko-patch": "b;" };
      const get = (href: string, headers: Record<string, string>) =>
        devRouter.fetch(new Request("http://test" + href, { headers }), {});
      await get("/blog/node!", load);
      await get("/blog/node!!", patch);
      assert.equal(errors.length, 2);
      for (const [message] of errors) {
        assert.match(
          String(message),
          /^\/blog\/node! ends in `!`.* the patch of \/blog\/node instead\. Link to it as \/blog\/node%21, /,
        );
      }
      // The page linked as told, another page's patch, and a path of no route.
      await get("/blog/node%21", load);
      await get("/blog/node%21!", patch);
      await get("/blog/node!", patch);
      await get("/about!", load);
      assert.equal(errors.length, 2);
    });

    // Its document load shows what the browser would, the handler running again.
    it("names nothing for a GET's answer that is no patch, as a download", async () => {
      await devRouter.fetch(
        new Request("http://test/files/report.txt!", {
          headers: { "x-marko-patch": "b;" },
        }),
        {},
      );
      assert.deepEqual(errors, []);
    });

    it("leaves the production build without the check", async () => {
      await sendPatch("/thanks!", { method: "POST" });
      assert.deepEqual(errors, []);
      assert.doesNotMatch(
        fs.readFileSync(path.join(dir, "router-false.mjs"), "utf8"),
        /must answer with a patch/,
      );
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
