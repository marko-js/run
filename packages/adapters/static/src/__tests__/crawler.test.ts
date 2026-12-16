import type { PatchUrls } from "@marko/run/vite";
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

import createCrawler from "../crawler";
import staticAdapter from "../index";

describe("Static crawler", () => {
  it("should keep the origin for a linked path that starts with //", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-"));
    const requested: string[] = [];
    const crawler = createCrawler(
      async (request) => {
        requested.push(request.url);
        return new Response('<a href="/.//evil.example/x">link</a>', {
          headers: { "content-type": "text/html" },
        });
      },
      { out },
    );

    try {
      await crawler.crawl(["/"]);
      assert.deepEqual(requested, [
        "http://localhost/",
        "http://localhost/evil.example/x",
      ]);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
  describe("redirect pages", () => {
    const cases: [string, string, string | undefined][] = [
      ["same-origin path", "/docs/", "/docs/"],
      [
        "same-origin path with query and hash",
        "/a?b=1&c=2#d",
        "/a?b=1&amp;c=2#d",
      ],
      [
        "same-origin path that starts with //",
        "http://localhost//evil.example",
        "/.//evil.example",
      ],
      [
        "off-origin https",
        "https://example.com/a?b=1&c=2",
        "https://example.com/a?b=1&amp;c=2",
      ],
      ["off-origin protocol-relative", "//example.com/a", "//example.com/a"],
      [
        "quote in the target",
        'https://example.com/"x',
        "https://example.com/&quot;x",
      ],
      ["javascript scheme", "javascript:alert(1)", undefined],
      ["javascript scheme with a tab", "java\tscript:alert(1)", undefined],
      ["backslashes", "\\\\example.com/a", "\\\\example.com/a"],
      ["https with one slash", "https:/example.com/a", "https:/example.com/a"],
      [
        "http with one slash, which is relative to the site",
        "http:/example.com/a",
        "/example.com/a",
      ],
      ["data scheme", "data:text/html,hi", undefined],
    ];

    for (const [name, location, expected] of cases) {
      it(`should write ${expected === undefined ? "no page" : "a refresh"} for ${name}`, async () => {
        const out = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-"));
        const crawler = createCrawler(
          async (request) =>
            new URL(request.url).pathname === "/r"
              ? new Response(null, { status: 302, headers: { location } })
              : new Response(null, { status: 204 }),
          { out },
        );

        try {
          const { redirect } = await crawler.crawl(["/r"]);
          const file = path.join(out, "r.html");
          assert.equal(redirect[0].ok, true);
          if (expected === undefined) {
            assert.equal(fs.existsSync(file), false);
          } else {
            assert.equal(
              fs.readFileSync(file, "utf8"),
              `<!DOCTYPE html><meta http-equiv=Refresh content="0;url=${expected}">`,
            );
          }
        } finally {
          fs.rmSync(out, { recursive: true, force: true });
        }
      });
    }
  });

  it("should crawl a path with an empty segment as the path without it", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-"));
    const requested: string[] = [];
    const crawler = createCrawler(
      async (request) => {
        const { pathname } = new URL(request.url);
        requested.push(pathname);
        if (pathname === "/") {
          return new Response('<a href="/x/">a</a><a href="/.//x/">b</a>', {
            headers: { "content-type": "text/html" },
          });
        }

        if (pathname === "/x/") {
          return new Response("real page", {
            headers: { "content-type": "text/html" },
          });
        }

        // Answers last, so an overwrite would be the final write.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.com/" },
        });
      },
      { out },
    );

    try {
      await crawler.crawl(["/"]);
      assert.deepEqual(requested.sort(), ["/", "/x/"]);
      assert.equal(
        fs.readFileSync(path.join(out, "x", "index.html"), "utf8"),
        "real page",
      );
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

// The patch URLs run's `buildEnd` passes a patch build's adapter.
const patches: PatchUrls = {
  patchPathname: (pathname) => pathname + "!",
  patchFilePath: (pathname) =>
    pathname.endsWith("/") ? pathname + "index.js" : pathname + ".js",
  filePagePath: (pathname) =>
    pathname.replace(/\/index\.js$/, "/").replace(/\.js$/, ""),
};

describe("Static crawler, in a patch build", () => {
  it("should write each page's patch beside its HTML", async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-"));
    const pages: Record<string, string> = {
      "/": '<a href="/about">a</a><a href="/blog/">b</a><a href="/account">c</a><a href="/data">d</a><a href="/search?q=x">e</a>',
      "/about": "about",
      "/blog/": "blog",
      "/search": "search",
    };
    const requested: string[] = [];
    const crawler = createCrawler(
      async (request) => {
        const { pathname, search } = new URL(request.url);
        requested.push(pathname + search);
        if (pathname === "/account" || pathname === "/account!") {
          return new Response(null, {
            status: 302,
            headers: { location: pathname.replace("account", "about") },
          });
        }
        if (pathname === "/data" || pathname === "/data!") {
          return Response.json([1]);
        }
        const patch = pathname.endsWith("!");
        return new Response(
          patch ? `b\n${pathname}\n` : pages[pathname] || "",
          {
            headers: {
              "content-type": patch ? "text/javascript" : "text/html",
            },
          },
        );
      },
      { out, patches },
    );

    try {
      await crawler.crawl(["/"]);
      const read = (file: string) =>
        fs.existsSync(path.join(out, file))
          ? fs.readFileSync(path.join(out, file), "utf8")
          : undefined;
      assert.equal(read("index.js"), "b\n/!\n");
      assert.equal(read("about.js"), "b\n/about!\n");
      assert.equal(read("blog/index.js"), "b\n/blog/!\n");
      // A redirect, an answer other than a patch and a query have no file.
      assert.equal(read("account.js"), undefined);
      assert.equal(read("data.js"), undefined);
      assert.equal(requested.includes("/search!"), false);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("Static crawler, in a patch build, where a patch would take another page's file", () => {
  // A page answers HTML linking its paths, a file its text, and a page's patch at `!`. A `wait`
  // holds a path's answer until the one it names is read, once the crawler took that one's file.
  const crawl = async (
    pages: Record<string, string[] | string>,
    seeds: string[],
    wait: Record<string, string> = {},
  ) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-"));
    const read: Record<string, () => void> = {};
    const readAt: Record<string, Promise<void>> = {};
    for (const at of Object.values(wait)) {
      readAt[at] = new Promise((resolve) => (read[at] = resolve));
    }
    const crawler = createCrawler(
      async (request) => {
        const { pathname } = new URL(request.url);
        await readAt[wait[pathname]];
        const patch = pathname.endsWith("!");
        const page = pages[patch ? pathname.slice(0, -1) : pathname];
        const html = !patch && Array.isArray(page);
        const text = patch
          ? `b\n${pathname}\n`
          : Array.isArray(page)
            ? page.map((href) => `<a href="${href}">a</a>`).join("")
            : page!;
        const body = new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
            read[pathname]?.();
          },
        });
        return new Response(body, {
          headers: { "content-type": html ? "text/html" : "text/javascript" },
        });
      },
      { out, patches },
    );
    try {
      await crawler.crawl(seeds);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  };
  const indexError =
    /the patch of \/blog\/index would be blog\/index\.js, the patch file of \/blog\//;

  it("should fail where a `$slug` of `index` would take `/blog/`'s patch file", async () => {
    await assert.rejects(
      crawl({ "/blog/": ["/blog/index"], "/blog/index": [] }, ["/blog/"]),
      indexError,
    );
    await assert.rejects(
      crawl({ "/blog/index": ["/blog/"], "/blog/": [] }, ["/blog/index"]),
      indexError,
    );
  });

  it("should fail where a `$slug` of `index` names `/blog/`'s patch file with no `/blog/` crawled", async () => {
    await assert.rejects(
      crawl({ "/blog/index": [] }, ["/blog/index"]),
      indexError,
    );
  });

  it("should fail where a page served at `blog/node.js` and `/blog/node`'s patch would share the file", async () => {
    const pages = {
      "/": ["/blog/node", "/blog/node.js"],
      "/blog/node": [],
      "/blog/node.js": "self.node = 1;",
    };
    await assert.rejects(
      crawl(pages, ["/"], { "/blog/node.js": "/blog/node!" }),
      /the patch of \/blog\/node and \/blog\/node\.js would both be blog\/node\.js/,
    );
    await assert.rejects(
      crawl(pages, ["/"], { "/blog/node!": "/blog/node.js" }),
      /\/blog\/node\.js and the patch of \/blog\/node would both be blog\/node\.js/,
    );
  });
});

describe("Static adapter, in a patch build", () => {
  it("should define the router's patch URLs as its crawler's files", () => {
    for (const [trailingSlashes, files] of [
      [undefined, '"remove"'],
      ["RedirectWithout", '"remove"'],
      ["RewriteWithout", '"remove"'],
      ["RedirectWith", '"add"'],
      ["RewriteWith", '"add"'],
      ["Ignore", "true"],
    ] as const) {
      const adapter = staticAdapter();
      adapter.configure!({ root: "/", isBuild: true });
      adapter.pluginOptions!({ patches: true, trailingSlashes });
      assert.deepEqual(adapter.viteConfig!({}), {
        define: { MARKO_RUN_PATCH_FILES: files },
      });
    }
  });

  it("should leave the router's patch URLs to run's server in dev", () => {
    const adapter = staticAdapter();
    adapter.configure!({ root: "/", isBuild: false });
    adapter.pluginOptions!({ patches: true });
    assert.equal(adapter.viteConfig!({}), undefined);
  });
});
