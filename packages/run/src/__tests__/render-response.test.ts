import assert from "assert";

import { createContext, patchResponse } from "../runtime/internal";

const kRender = Symbol.for("@marko/run.render");

function render(rendered: () => unknown) {
  const context = createContext(null, new Request("http://test/"), {});
  return context.render({ render: rendered } as any, {});
}

describe("Context Render", () => {
  it("should create the render's iterator eagerly and stash it with the body", () => {
    // Marko attaches its error handling when the iterator is created; the
    // body is lazy, so without the eager iterator a render that fails before
    // anything reads it (eg. a HEAD request) would throw uncaught.
    let iterators = 0;
    const response = render(() => ({
      [Symbol.asyncIterator]() {
        iterators++;
        return (async function* () {})();
      },
    }));

    assert.equal(iterators, 1);
    const direct = (response as any)[kRender];
    assert.ok(direct.render);
    assert.equal(direct.body, response.body);
    assert.equal(
      response.headers.get("content-type"),
      "text/html;charset=UTF-8",
    );
  });

  it("should not read from the render until the body is read", async () => {
    let pulled = false;
    const response = render(() => ({
      async *[Symbol.asyncIterator]() {
        pulled = true;
        yield "hi";
      },
    }));

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pulled, false);
    assert.equal(await response.text(), "hi");
    assert.equal(pulled, true);
  });

  it("should not leak an unhandled rejection when cancelling a render whose cleanup fails", async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const response = render(() => ({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<never>(() => {}),
          return: () => Promise.reject(new Error("cleanup failed")),
        }),
      }));

      await response.body!.cancel("client disconnected");
      // Unhandled rejections are reported after the current task's microtasks.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(rejections, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  describe("in a patch build", () => {
    // The app template, and marko's `patchResponseHeaders` as it answers.
    const app = { patch: async function* () {} };
    const markoHeaders = (
      _kind: "patch" | "stale",
      headers: Headers,
      response: Headers,
    ) => {
      const added: Record<string, string> = {
        "content-type": "text/javascript;charset=UTF-8",
      };
      if (!response.get("cache-control")) {
        added["cache-control"] = "private, no-store";
      } else if (headers.get("x-marko-patch")?.slice(3)) {
        const vary = response.get("vary");
        added.vary = vary ? vary + ", x-marko-patch" : "x-marko-patch";
      }
      return added;
    };
    const patchResponseFor = (
      response: Response | undefined,
      request: Request,
    ) => patchResponse(response, request, "patch", markoHeaders);
    const patchRequest = (token = "", init?: RequestInit) =>
      new Request("http://test/", {
        ...init,
        headers: { "x-marko-patch": "b1;" + token },
      });
    const patchContext = (kind: "patch" | undefined, token = "") =>
      createContext(null, patchRequest(token), {}, undefined, {
        kind,
        app: app as any,
      });

    it("should answer a patch request with the app's patch, typed once its middleware ran", async () => {
      const response = patchContext("patch").render(app as any, {} as any, {
        status: 404,
      });
      assert.equal(response.status, 404);
      assert.equal(
        patchResponseFor(response, patchRequest())!.headers.get("content-type"),
        "text/javascript;charset=UTF-8",
      );
      assert.equal(await response.text(), "");
    });

    it("should type a HEAD request's patch as its GET's", () => {
      const request = patchRequest("", { method: "HEAD" });
      const response = createContext(null, request, {}, undefined, {
        kind: "patch",
        app: app as any,
      }).render(app as any, {} as any);
      assert.equal(
        patchResponseFor(response, request)!.headers.get("content-type"),
        "text/javascript;charset=UTF-8",
      );
    });

    // The type a route's init names is its document's; the rest holds.
    it("should keep a route's headers on its patch, but its type", () => {
      const response = patchContext("patch", "CxU").render(
        app as any,
        {} as any,
        {
          headers: {
            "content-type": "text/html;charset=UTF-8",
            vary: "accept-language",
          },
        },
      );
      patchResponseFor(response, patchRequest("CxU"));
      assert.equal(
        response.headers.get("content-type"),
        "text/javascript;charset=UTF-8",
      );
      assert.equal(response.headers.get("vary"), "accept-language");
    });

    // A patch has its own URL, which caches key apart from the document's.
    it("should leave a document's own headers as they are", () => {
      const response = patchContext(undefined).render(
        { render: async function* () {} } as any,
        {} as any,
        { headers: { vary: "accept-language" } },
      );
      assert.equal(response.headers.get("vary"), "accept-language");
    });

    it("should answer a patch request for another template with a document", () => {
      const response = patchContext("patch").render(
        { render: async function* () {} } as any,
        {} as any,
      );
      patchResponseFor(response, patchRequest());
      assert.equal(
        response.headers.get("content-type"),
        "text/html;charset=UTF-8",
      );
      assert.equal(response.headers.get("cache-control"), "private, no-store");
    });

    // The router's fetch is same-origin, so one elsewhere would fail after
    // the handler ran.
    it("should answer a redirect elsewhere in-band, never stored", () => {
      const post = new Request("http://test/logout", { method: "POST" });
      const redirect = new Response(null, {
        status: 303,
        headers: {
          location: "https://sso.example/logout",
          "set-cookie": "session=; Max-Age=0",
        },
      });
      const response = patchResponseFor(redirect, post)!;
      assert.equal(response.status, 202);
      assert.equal(
        response.headers.get("location"),
        "https://sso.example/logout",
      );
      // A sign-out's cookie still clears.
      assert.equal(response.headers.get("set-cookie"), "session=; Max-Age=0");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("vary"), null);
      assert.equal(response.headers.get("content-type"), null);
      // Middleware that caches every page, for a request holding shells.
      redirect.headers.set("cache-control", "public, max-age=60");
      const held = patchResponseFor(
        redirect,
        patchRequest("CxU", { method: "POST" }),
      )!;
      assert.equal(held.status, 202);
      assert.equal(held.headers.get("cache-control"), "no-store");
      assert.equal(held.headers.get("vary"), null);
    });

    // The router patches the target as the same navigation. The request is the page's,
    // as its handlers read it.
    it("should answer a redirect within the origin in-band, but a 307 or 308 a fetch follows", async () => {
      const request = new Request("http://test/blog/cart", { method: "POST" });
      for (const [redirect, landing] of [
        [Response.redirect("http://test/done", 303), "http://test/done"],
        [
          new Response(null, {
            status: 302,
            headers: { location: "/search?q=a%20b" },
          }),
          "http://test/search?q=a%20b",
        ],
        // Relative to the page, as a document's redirect is, its fragment kept.
        [
          new Response(null, {
            status: 303,
            headers: { location: "list/#top" },
          }),
          "http://test/blog/list/#top",
        ],
      ] as const) {
        const response = patchResponseFor(redirect, request)!;
        assert.equal(response.status, 202);
        assert.equal(response.headers.get("location"), landing);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(await response.text(), "");
      }
      // A fetch follows a 307 or 308 within the origin itself, sending the method and body
      // again, at the target's patch URL (losing the fragment).
      for (const status of [307, 308]) {
        const kept = patchResponseFor(
          new Response(null, {
            status,
            headers: { location: "/cart#added", "set-cookie": "a=1" },
          }),
          request,
        )!;
        assert.equal(kept.status, status);
        assert.equal(kept.headers.get("location"), "http://test/cart!#added");
        assert.equal(kept.headers.get("set-cookie"), "a=1");
      }
    });

    // A 202 is stored only with explicit freshness, which a permanent redirect's keeps.
    it("should keep a permanent redirect's caching in-band, and store no other", () => {
      const request = new Request("http://test/old");
      for (const [status, cache, stored] of [
        [301, "public, max-age=3600", "public, max-age=3600"],
        [301, null, "no-store"],
        [302, "public, max-age=3600", "no-store"],
        [303, "max-age=60", "no-store"],
      ] as const) {
        const headers: Record<string, string> = { location: "/new" };
        if (cache) headers["cache-control"] = cache;
        const response = patchResponseFor(
          new Response(null, { status, headers }),
          request,
        )!;
        assert.equal(
          response.headers.get("cache-control"),
          stored,
          `${status}`,
        );
      }
    });

    // The router's fetch refuses to follow it, as a browser refuses the document's.
    it("should leave a redirect to a scheme other than http(s) as it is", () => {
      const request = new Request("http://test/login", { method: "POST" });
      for (const location of [
        "javascript:alert(1)",
        " JavaScript:alert(1)",
        "data:text/html,<p>",
      ]) {
        const redirect = new Response(null, {
          status: 303,
          headers: { location },
        });
        assert.equal(patchResponseFor(redirect, request), redirect);
      }
    });

    // The answer has no body, so a length a proxied redirect named would leave
    // the connection waiting.
    it("should drop the redirect's body length from its answer", () => {
      const request = new Request("http://test/cart");
      for (const [location, status] of [
        ["https://pay.example/checkout", 202],
        ["/done", 202],
      ] as const) {
        const response = patchResponseFor(
          new Response("moved", {
            status: 302,
            headers: { location, "content-length": "5" },
          }),
          request,
        )!;
        assert.equal(response.status, status);
        assert.equal(response.headers.get("content-length"), null);
      }
    });

    it("should leave a response the router's fetch does not follow as it is", () => {
      const request = new Request("http://test/cart");
      const choices = new Response(null, {
        status: 300,
        headers: { location: "/a" },
      });
      assert.equal(patchResponseFor(choices, request), choices);
      assert.equal(patchResponseFor(undefined, request), undefined);
    });

    it("should cache a patch as middleware caches its page", () => {
      const response = patchContext("patch").render(app as any, {} as any);
      // Middleware that caches every page.
      response.headers.set("cache-control", "public, max-age=60");
      response.headers.set("vary", "cookie");
      assert.equal(patchResponseFor(response, patchRequest()), response);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60");
      assert.equal(response.headers.get("vary"), "cookie");
    });

    // Its body is for the shells one page held.
    it("should vary a cached patch on its header once the request holds shells", () => {
      for (const [route, vary] of [
        [null, "x-marko-patch"],
        ["cookie", "cookie, x-marko-patch"],
      ] as const) {
        const response = patchContext("patch", "CxU").render(
          app as any,
          {} as any,
        );
        // Middleware that caches every page, and names what it varies on.
        response.headers.set("cache-control", "public, max-age=60");
        if (route) response.headers.set("vary", route);
        assert.equal(patchResponseFor(response, patchRequest("CxU")), response);
        assert.equal(response.headers.get("vary"), vary);
      }
    });

    // A cache may keep a patch URL where it keeps no document.
    it("should keep a patch out of every cache where its route names no caching", () => {
      const held = patchContext("patch", "CxU").render(app as any, {} as any);
      const varied = patchContext("patch", "CxU").render(app as any, {} as any);
      varied.headers.set("vary", "cookie");
      for (const [response, vary] of [
        [patchContext("patch").render(app as any, {} as any), null],
        [held, null],
        [varied, "cookie"],
        [new Response(null, { status: 404 }), null],
      ] as const) {
        const patch = patchResponseFor(
          response,
          patchRequest(response === held || response === varied ? "CxU" : ""),
        )!;
        assert.equal(patch.headers.get("cache-control"), "private, no-store");
        assert.equal(patch.headers.get("vary"), vary);
      }
    });

    it("should set a proxied response's headers on a copy, its headers being fixed", async () => {
      const proxied = await fetch("data:text/javascript,b");
      assert.throws(() => proxied.headers.set("cache-control", "private"));
      const response = patchResponseFor(proxied, patchRequest())!;
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("content-type"), "text/javascript");
      assert.equal(await response.text(), "b");
    });

    it("should leave a document a patch request reached as it is", () => {
      const response = new Response("{}", {
        headers: { "cache-control": "public, max-age=60" },
      });
      patchResponseFor(response, patchRequest());
      assert.equal(response.headers.get("cache-control"), "public, max-age=60");
      assert.equal(
        response.headers.get("content-type"),
        "text/plain;charset=UTF-8",
      );
    });
  });

  it("should give the render a signal that aborts with its request", () => {
    // Marko 6 stops a render when `$global.signal` aborts, which is how a
    // client disconnect stops a page that is still rendering.
    const controller = new AbortController();
    const context = createContext(
      null,
      new Request("http://test/", { signal: controller.signal }),
      {},
    );
    let signal: AbortSignal | undefined;
    context.render(
      {
        render(input: { $global: { signal: AbortSignal } }) {
          signal = input.$global.signal;
          return (async function* () {})();
        },
      } as any,
      {},
    );

    assert.equal(signal, context.request.signal);
    controller.abort();
    assert.equal(signal!.aborted, true);
  });

  it("should fall back to `toReadable` for renders that cannot be iterated directly", async () => {
    const response = render(() => ({
      toReadable: () => new Response("legacy").body,
    }));

    assert.equal((response as any)[kRender], undefined);
    assert.equal(await response.text(), "legacy");
  });
});

describe("Context Render init", () => {
  function renderWith(init?: ResponseInit) {
    const context = createContext(null, new Request("http://test/"), {});
    return context.render(
      {
        render: () => ({
          async *[Symbol.asyncIterator]() {
            yield "hi";
          },
        }),
      } as any,
      {},
      init,
    );
  }

  it("should keep the HTML defaults when an init only sets a status", () => {
    const response = renderWith({ status: 400 });
    assert.equal(response.status, 400);
    assert.equal(
      response.headers.get("content-type"),
      "text/html;charset=UTF-8",
    );
  });

  it("should keep the content-type when an init sets other headers", () => {
    const response = renderWith({
      headers: { "cache-control": "no-store" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(
      response.headers.get("content-type"),
      "text/html;charset=UTF-8",
    );
  });

  it("should let an init override the content-type, including via Headers", () => {
    const response = renderWith({
      headers: new Headers({ "content-type": "text/plain" }),
    });
    assert.equal(response.headers.get("content-type"), "text/plain");
  });

  it("should keep the default content-type when a Headers instance omits it", () => {
    const response = renderWith({
      headers: new Headers({ "cache-control": "no-store" }),
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(
      response.headers.get("content-type"),
      "text/html;charset=UTF-8",
    );
  });
});
