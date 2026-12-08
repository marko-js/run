import type { Fetch } from "@marko/run";
import baseAdapter from "@marko/run/adapter";
import type {
  Adapter,
  AdapterConfig,
  Options as MarkoRunOptions,
  Route,
} from "@marko/run/vite";
import { getAvailablePort, loadEnv, spawnServer } from "@marko/run/vite";
import compression from "compression";
import fs from "fs/promises";
import { createServer, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import path from "path";
import sirv from "sirv";
import { Pool } from "undici";
import { fileURLToPath, pathToFileURL } from "url";
import zlib from "zlib";

import createCrawler from "./crawler";

const __dirname = fileURLToPath(path.dirname(import.meta.url));
const defaultEntry = path.join(__dirname, "default-entry");

export interface Options {
  /**
   * Marko Run will automatically discover routes based on your file system and look for any relative anchor links to crawl for more static pages. This option provides additional entry points for site crawling other than those which are statically known.
   *
   * Can be either:
   * - An array of URL strings to generate
   * - A function that receives available routes and returns URL strings (or a Promise resolving to URL strings)
   *
   * ```typescript
   * // Static array of URLs
   * { urls: ['/home', '/about', '/contact'] }
   *
   * // Dynamic function based on routes
   * { urls: (routes) => routes.map(({ path }) => path.path + ".md") }
   *
   * // Async function for dynamic URL generation
   * {
   *   async urls(routes) {
   *     const data = await fetchData();
   *     return data.map(item => `/posts/${item.id}`);
   *   }
   * }
   * ```
   */
  urls?: string[] | ((routes: Route[]) => string[] | Promise<string[]>);
}

export default function staticAdapter(options: Options = {}): Adapter {
  // Pages are prerendered by calling the router with an empty `platform`.
  const { startDev } = baseAdapter({ createPlatform: () => ({}) });
  let adapterConfig!: AdapterConfig;
  let markoRunOptions: MarkoRunOptions;
  return {
    name: "static-adapter",

    configure(config) {
      adapterConfig = config;
    },

    pluginOptions(options) {
      return (markoRunOptions = options);
    },

    viteConfig() {
      // The router requests each page's patch as the file the crawler writes beside its
      // HTML, at the path the trailing-slash policy leaves (a host has no redirect).
      if (adapterConfig.isBuild && markoRunOptions.patches) {
        const { trailingSlashes } = markoRunOptions;
        return {
          define: {
            MARKO_RUN_PATCH_FILES:
              trailingSlashes === "Ignore"
                ? "true"
                : JSON.stringify(
                    trailingSlashes === "RedirectWith" ||
                      trailingSlashes === "RewriteWith"
                      ? "add"
                      : "remove",
                  ),
          },
        };
      }
    },

    getEntryFile() {
      return defaultEntry;
    },

    startDev(event) {
      return startDev!({
        ...event,
        entry: event.entry === defaultEntry ? undefined : event.entry,
      });
    },

    startPreview({ options }) {
      const { dir, port, envFile } = options;
      envFile && loadEnv(envFile);

      const compress = compression({
        flush: zlib.constants.Z_PARTIAL_FLUSH,
        threshold: 500,
      });
      const staticServe = sirv(path.join(dir, "public"), {
        extensions: ["html"],
        setHeaders(res, pathname) {
          if (pathname === "/404") {
            forceStatus(res, 404);
          }
        },
      });
      const server = createServer((req, res) =>
        compress(req as any, res as any, () =>
          staticServe(req, res, () => {
            if (req.url === "/404") {
              res.writeHead(404);
            } else {
              res.writeHead(302, { location: "/404" });
            }
            res.end();
          }),
        ),
      );

      return new Promise((resolve) => {
        const listener = server.listen(port, () => {
          const address = listener.address() as AddressInfo;
          console.log(
            `Preview server started: http://localhost:${address.port}`,
          );
          resolve({
            port: address.port,
            close() {
              listener.close();
            },
          });
        });
      });
    },

    async buildEnd({ routes, builtEntries, sourceEntries, patches }) {
      const { envFile } = adapterConfig;

      const pathsToVisit: string[] = [];
      for (const route of routes.list) {
        if (!route.path.segments.some(isDynamicSegment)) {
          pathsToVisit.push(route.path.path);
        }
      }
      if (typeof options.urls === "function") {
        pathsToVisit.push(...(await options.urls(routes.list)));
      } else if (options.urls) {
        pathsToVisit.push(...options.urls);
      }

      const defaultEntry = await this.getEntryFile!();

      const trailingSlash =
        markoRunOptions.trailingSlashes === "RedirectWith" ||
        markoRunOptions.trailingSlashes === "RewriteWith";
      // Rewrites serve both forms of a path; redirects keep a stub for the other.
      const canonicalTrailingSlash =
        markoRunOptions.trailingSlashes === "RewriteWith"
          ? "add"
          : markoRunOptions.trailingSlashes === "RewriteWithout"
            ? "remove"
            : undefined;

      if (sourceEntries[0] === defaultEntry) {
        envFile && (await loadEnv(envFile));
        const fetch: Fetch = (await import(pathToFileURL(builtEntries[0]).href))
          .fetch;
        const crawler = createCrawler(
          async (request) => {
            const response = await fetch(request, {});
            return response || new Response(null, { status: 404 });
          },
          {
            out: path.join(path.dirname(builtEntries[0]), "public"),
            notFoundPath: routes.special["404"]
              ? "404" + (trailingSlash ? "/" : "")
              : undefined,
            trailingSlash: canonicalTrailingSlash,
            patches,
          },
        );
        await crawler.crawl(pathsToVisit);
      } else {
        const port = await getAvailablePort();
        const origin = `http://localhost:${port}`;
        const client = new Pool(origin);

        const server = await spawnServer(
          `node ${builtEntries[0]}`,
          [],
          port,
          envFile,
        );
        const crawler = createCrawler(
          async (request) => {
            const url = new URL(request.url, origin);
            const headers: Record<string, string> = {};
            request.headers.forEach((value, key) => {
              headers[key] = value;
            });
            const responseData = await client.request({
              path: url.pathname + url.search,
              method: request.method as any,
              signal: request.signal,
              headers,
            });
            return new Response(responseData.body as any, {
              status: responseData.statusCode,
              headers: responseData.headers as Record<string, string>,
            });
          },
          {
            origin,
            notFoundPath: routes.special["404"]
              ? "404" + (trailingSlash ? "/" : "")
              : undefined,
            trailingSlash: canonicalTrailingSlash,
            patches,
          },
        );

        try {
          await crawler.crawl(pathsToVisit);
        } finally {
          await client.close();
          server.close();
        }
      }

      for (const file of builtEntries) {
        await fs.rm(file, { maxRetries: 5 }).catch(() => {});
      }
    },
  };
}

/**
 * Pin a response's status code across sirv's `send`, which ends with an
 * unconditional `res.writeHead(200, headers)` and so discards anything assigned
 * to `res.statusCode` from the `setHeaders` hook it calls first.
 */
function forceStatus(res: ServerResponse, status: number) {
  const { writeHead } = res;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    res.writeHead = writeHead;
    args[0] = status;
    return (writeHead as (...args: unknown[]) => ServerResponse).apply(
      this,
      args,
    );
  } as ServerResponse["writeHead"];
}

function isDynamicSegment(segment: string) {
  return segment === "$" || segment === "$$";
}
