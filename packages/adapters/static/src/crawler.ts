import type { PatchUrls } from "@marko/run/vite";
import fs from "fs";
import { WritableStream as Parser } from "htmlparser2/WritableStream";
import kleur from "kleur";
import nodePath from "path";
import { finished } from "stream/promises";

const ignoredRels = new Set(["nofollow", "enclosure", "external"]);

export interface Options {
  out?: string;
  origin?: string;
  notFoundPath?: string;
  /**
   * Writes a page reachable with and without a trailing slash once, under its
   * canonical form: `"add"` for `foo/index.html`, `"remove"` for `foo.html`.
   */
  trailingSlash?: TrailingSlash;
  /**
   * Writes each page's patch beside its HTML (`about.html` and `about.js`,
   * `blog/index.html` and `blog/index.js`), for a patch build's router.
   */
  patches?: PatchUrls;
  /** The public directory, copied to `out`, whose files a patch must not replace. */
  publicDir?: string;
}

type TrailingSlash = "add" | "remove";

/** The outcome of crawling a single path. */
export interface VisitResult {
  /** The path that was crawled. */
  path: string;
  /** The status the path answered with. */
  status: number;
  /**
   * Whether the path was crawled without error. `false` means a page was
   * expected here and failed to render, so nothing was written for it. A
   * successful visit may still write no file — a redirect the crawler cannot
   * resolve, or a success status with no page to prerender.
   */
  ok: boolean;
  /** Absolute path of the file written, when the visit produced one. */
  file?: string;
}

/** The visits of a crawl, bucketed by outcome. */
export interface CrawlResults {
  /** Paths crawled without error, including those with nothing to prerender. */
  success: VisitResult[];
  /** Paths that answered with a redirect. */
  redirect: VisitResult[];
  /** Paths that answered `404`, other than the crawled 404 page itself. */
  notFound: VisitResult[];
  /** Paths a page was expected at that failed to render. */
  failure: VisitResult[];
  /**
   * Paths listed under the logged summary — every path in `notFound`, plus
   * every path whose status `visit` has no handling for. Overlaps the other
   * buckets.
   */
  records: VisitResult[];
}

export interface Crawler {
  crawl(paths: string[]): Promise<CrawlResults>;
}

export default function createCrawler(
  makeRequest: (request: Request) => Promise<Response>,
  opts: Options = {},
): Crawler {
  const origin = new URL(opts.origin || `http://localhost`);
  const out = nodePath.resolve(opts.out || "dist");
  const notFoundPath =
    opts.notFoundPath && resolvePath(opts.notFoundPath, origin)!;
  let seen: Set<string>;
  // In a patch build, each file a patch or a host's answer for a page's path
  // takes: by its page, and whether it is the page's patch.
  let files: Map<string, [page: string, patch: boolean]>;
  let queue: Promise<VisitResult>[];
  let pending: Promise<any> | undefined;

  async function visit(path: string): Promise<VisitResult> {
    // Concatenated, so a path such as `//evil.com` stays a path.
    const url = new URL(origin.origin + path);
    const parser = new Parser({
      onopentag(name, attrs) {
        const href = getTagHref(name, attrs);
        // Relative to the page it was found on, not the origin: `./sibling` on
        // /docs/reference/language is /docs/reference/sibling, not /sibling.
        const found = href && resolvePath(href, url, opts.trailingSlash);

        if (found !== undefined && !seen.has(found)) {
          seen.add(found);
          queue.push(visit(found));
        }
      },
    });

    const abortController = new AbortController();
    let pageWriter: fs.WriteStream | undefined;
    try {
      const req = new Request(url, {
        method: "GET",
        signal: abortController.signal as any,
        headers: { accept: "text/html", "sec-fetch-dest": "document" },
      });

      const res = await makeRequest(req);
      const status = res.status;
      const htmlContentType = !!res.headers
        .get("content-type")
        ?.includes("text/html");

      let redirect: string | undefined;

      let filePath = nodePath.join(
        out,
        path.endsWith("/") ? path + "index.html" : path + ".html",
      );
      switch (res.status) {
        case 200:
          if (!htmlContentType) {
            if (/\.\w+$/.test(path)) {
              filePath = nodePath.join(out, path);
            } else {
              abortController.abort();
              return { path, status, ok: true };
            }
          }
          break;
        case 404:
          if (!notFoundPath || !htmlContentType) {
            abortController.abort();
            return { path, status, ok: true };
          }
          break;
        case 301:
        case 302:
        case 307:
        case 308: {
          const location = res.headers.get("location")?.trim();
          if (!location) {
            abortController.abort();
            return { path, status, ok: true };
          }

          redirect = resolveRedirect(location, url);
          if (redirect === undefined) {
            console.warn(
              `${kleur.yellow("Skipped")} ${path}: redirects to ${location}, which is not an http(s) URL`,
            );
            abortController.abort();
            return { path, status, ok: true };
          }

          const redirectPath = resolvePath(location, url, opts.trailingSlash);
          if (redirectPath && !seen.has(redirectPath)) {
            seen.add(redirectPath);
            queue.push(visit(redirectPath));
          }
          break;
        }
        default: {
          abortController.abort();
          // Only an error status means a page was expected here and failed; a
          // non-200 success (a handler-only route's 204) has nothing to prerender.
          return { path, status, ok: status < 400 };
        }
      }

      // A host answers a path with an extension from its file first.
      if (opts.patches && /\.\w+$/.test(url.pathname)) {
        claim(url.pathname, url.pathname, false);
      }
      fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
      pageWriter = fs.createWriteStream(filePath);

      if (redirect) {
        if (path !== notFoundPath) {
          pageWriter.write(
            `<!DOCTYPE html><meta http-equiv=Refresh content="0;url=${escapeAttr(redirect)}">`,
          );
        }
      } else if (res.body) {
        await res.body.pipeTo(
          new WritableStream({
            write(data) {
              pageWriter!.write(data);
              parser.write(data);
            },
          }),
        );
      }

      if (opts.patches && status === 200 && htmlContentType) {
        await writePatch(url, opts.patches);
      }
      return { path, status, ok: true, file: filePath };
    } finally {
      parser.end();
      if (pageWriter) {
        pageWriter.end();
        await finished(pageWriter);
      }
    }
  }

  // A page's patch holding nothing, as the server answers its patch URL without the
  // router's header; a route answering anything else has none.
  async function writePatch(
    { pathname }: URL,
    { filePagePath, patchFilePath, patchPathname }: PatchUrls,
  ) {
    const res = await makeRequest(
      new Request(new URL(patchPathname(pathname), origin)),
    );
    if (
      res.status !== 200 ||
      !res.headers.get("content-type")?.includes("javascript")
    ) {
      await res.body?.cancel();
      return;
    }
    const file = patchFilePath(pathname);
    // The router reads a file's page off its name, which `/blog/index` shares with `/blog/`.
    if (filePagePath(file) !== pathname) {
      throw new Error(
        `Static build failed: the patch of ${pathname} would be ${file.slice(1)}, the patch file of ${filePagePath(file)}. Rename the page, or turn off \`patches\`.`,
      );
    }
    if (opts.publicDir && fs.existsSync(nodePath.join(opts.publicDir, file))) {
      throw new Error(
        `Static build failed: the patch of ${pathname} would replace the public file ${file.slice(1)}. Rename one, or turn off \`patches\`.`,
      );
    }
    claim(file, pathname, true);
    const filePath = nodePath.join(out, file);
    fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
    // Streamed to its file as a page's HTML is.
    const patchWriter = fs.createWriteStream(filePath);
    try {
      await res.body?.pipeTo(
        new WritableStream({
          write(data) {
            patchWriter.write(data);
          },
        }),
      );
    } finally {
      patchWriter.end();
      await finished(patchWriter);
    }
  }

  // Takes `file` for `page`, failing where a patch and another page would share it.
  function claim(file: string, page: string, patch: boolean) {
    const owner = files.get(file);
    if (owner && (patch || owner[1])) {
      throw new Error(
        `Static build failed: ${owner[1] ? "the patch of " : ""}${owner[0]} and ${patch ? "the patch of " : ""}${page} would both be ${file.slice(1)}. Rename one, or turn off \`patches\`.`,
      );
    }
    files.set(file, [page, patch]);
  }

  return {
    async crawl(paths: string[] = ["/"]) {
      if (pending) {
        await pending;
      }

      const startPaths = paths
        .map((path) => resolvePath(path, origin, opts.trailingSlash))
        .concat(notFoundPath)
        .filter(Boolean) as string[];

      seen = new Set(startPaths);
      files = new Map();

      const results: CrawlResults = {
        success: [],
        redirect: [],
        notFound: [],
        failure: [],
        records: [],
      };
      try {
        queue = [...seen].map(visit);

        while (queue.length) {
          pending = Promise.all(queue);
          queue = [];
          // Bucketed one at a time: spreading a wave into `push` would cap a
          // wave's paths at the engine's argument limit.
          for (const result of await pending) {
            const { ok, status, path } = result;
            // The 404 page is seeded by the crawl and answers 404 by design, so
            // it prerendered like any other page rather than pointing nowhere.
            const seeded404 =
              status === 404 &&
              !!notFoundPath &&
              withoutTrailingSlash(path) === withoutTrailingSlash(notFoundPath);

            if (!ok) {
              results.failure.push(result);
            } else if (status >= 300 && status < 400) {
              results.redirect.push(result);
            } else if (status === 404 && !seeded404) {
              results.notFound.push(result);
            } else {
              results.success.push(result);
            }

            switch (status) {
              case 200:
              case 301:
              case 302:
              case 307:
              case 308:
                break;
              default:
                // Worth eyes even when nothing failed: a 404 is nearly always a
                // link to a page that is gone, and other statuses wrote no file.
                if (!seeded404) {
                  results.records.push(result);
                }
            }
          }
        }
      } finally {
        pending = undefined;
      }

      const { success, redirect, notFound, failure, records } = results;
      const visited =
        success.length + redirect.length + notFound.length + failure.length;

      console.log(
        `Crawled ${kleur.cyan(visited)}, success ${kleur.green(success.length)}, ` +
          `failed ${kleur.red(failure.length)}, redirect ${kleur.magenta(redirect.length)}, ` +
          `not found ${kleur.yellow(notFound.length)}` +
          (records.length
            ? "\n" +
              records
                .map(({ path, status }) => `${kleur.gray(path)} ${status}`)
                .join("\n")
            : ""),
      );

      // A failed path writes no file, so green here would ship the site missing
      // that page. Reported together so one broken route cannot hide the rest.
      if (failure.length) {
        throw new Error(
          `Static build failed: ${failure.length} ${
            failure.length === 1 ? "route" : "routes"
          } did not render and ${
            failure.length === 1 ? "was" : "were"
          } left out of the build output.\n` +
            failure.map(({ status, path }) => `  ${status} ${path}`).join("\n"),
        );
      }

      return results;
    },
  };
}

function getTagHref(tagName: string, attrs: Record<string, string>) {
  switch (tagName) {
    case "a":
      // `download` on its own parses to an empty string, so presence is what
      // decides here: a truthiness check only ever skipped `download="name"`.
      if (attrs.href && attrs.download == null && !hasIgnoredRel(attrs.rel)) {
        return attrs.href;
      }
      break;
    case "link":
      if (attrs.href) {
        // `rel` is a token list, so each token is matched on its own: a switch
        // on the whole attribute misses `rel="alternate stylesheet"`.
        for (const rel of relTokens(attrs.rel)) {
          switch (rel) {
            case "alternate":
            case "author":
            case "canonical":
            case "help":
            case "license":
            case "next":
            case "prefetch":
            case "prerender":
            case "prev":
            case "search":
            case "tag":
              return attrs.href;
            case "preload":
              if (attrs.as === "document") {
                return attrs.href;
              }
              break;
          }
        }
      }
      break;
    case "iframe":
      return attrs.src;
  }
}

function hasIgnoredRel(rel: string | undefined) {
  for (const value of relTokens(rel)) {
    if (ignoredRels.has(value)) {
      return true;
    }
  }

  return false;
}

function relTokens(rel: string | undefined) {
  return rel ? rel.split(/\s+/) : [];
}

/**
 * `base` is the page a link was found on, so that a relative href resolves the
 * way a browser would. Links off-origin are skipped.
 */
function resolveUrl(href: string, base: URL) {
  try {
    const url = new URL(href, base);
    if (url.origin === base.origin) {
      return url;
    }
  } catch {
    return undefined;
  }
}

/**
 * Files keep their path; `/` is the same with and without a trailing slash.
 * Repeated slashes collapse, as static hosts serve `//x/` as `/x/`, and a query
 * is dropped, as they serve a path's one file whatever the query.
 */
function resolvePath(href: string, base: URL, trailingSlash?: TrailingSlash) {
  const url = resolveUrl(href, base);
  if (!url) return;
  const pathname = url.pathname.replace(/\/\/+/g, "/");
  return !trailingSlash || pathname === "/" || /\.\w+$/.test(pathname)
    ? pathname
    : trailingSlash === "remove"
      ? withoutTrailingSlash(pathname)
      : pathname.endsWith("/")
        ? pathname
        : pathname + "/";
}

/**
 * What a redirect page points at, or `undefined` when no page should be
 * written. Same-origin targets stay paths; the `/.` keeps `//x` from reading as
 * another host. Off-origin targets must be http(s).
 */
function resolveRedirect(location: string, base: URL) {
  const url = resolveUrl(location, base);
  if (url) {
    const path = url.pathname + url.search + url.hash;
    return path.startsWith("//") ? "/." + path : path;
  }
  const protocol = URL.parse(location, base)?.protocol;
  return protocol === "http:" || protocol === "https:" ? location : undefined;
}

function escapeAttr(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * `/404/` and `/404` reach the same route, so the slash comes off before two
 * paths are compared. The root keeps its slash — trimmed to `""` it would stop
 * looking like a path at all.
 */
function withoutTrailingSlash(path: string) {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}
