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
import { pathToFileURL } from "url";
import zlib from "zlib";

import createCrawler from "./crawler";

const defaultEntry = path.join(import.meta.dirname, "default-entry");

export interface Options {
  /**
   * Marko Run will automatically discover routes based on your file system and look for any relative anchor links to crawl for more static pages. This option provides additional entry points for site crawling other than those which are statically known. Links are crawled without their query, so a page linked only from `/posts?page=2` needs an entry here.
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
      const { dir, clientDir, port, envFile } = options;
      envFile && loadEnv(envFile);

      const compress = compression({
        flush: zlib.constants.Z_PARTIAL_FLUSH,
        threshold: 500,
      });
      // Run 0.11 doesn't pass `clientDir`.
      const staticServe = sirv(clientDir || path.join(dir, "public"), {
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

    async buildEnd({ config, routes, builtEntries, sourceEntries, patches }) {
      const publicDir = path.resolve(config.root, config.build.outDir);
      if (
        builtEntries.some((entry) => entry.startsWith(publicDir + path.sep))
      ) {
        throw new Error(
          `A static host would publish your server code, because "${config.build.outDir}" holds both builds. Build the client to its own folder with \`environments.client.build.outDir\`.`,
        );
      }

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
            out: publicDir,
            notFoundPath: routes.special["404"]
              ? "404" + (trailingSlash ? "/" : "")
              : undefined,
            trailingSlash: canonicalTrailingSlash,
            patches,
            publicDir: config.publicDir,
          },
        );
        await crawler.crawl(pathsToVisit);
      } else {
        const port = await getAvailablePort();
        const origin = `http://localhost:${port}`;

        const server = await spawnServer(
          `node "${builtEntries[0]}"`,
          [],
          port,
          envFile,
        );
        const crawler = createCrawler(
          (request) => fetch(request, { redirect: "manual" }),
          {
            origin,
            out: publicDir,
            notFoundPath: routes.special["404"]
              ? "404" + (trailingSlash ? "/" : "")
              : undefined,
            trailingSlash: canonicalTrailingSlash,
            patches,
            publicDir: config.publicDir,
          },
        );

        try {
          await crawler.crawl(pathsToVisit);
        } finally {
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
